/**
 * HTTP 入口：路由分发、静态看板、健康检查、自身指标暴露。
 */
import http from 'node:http';
import path from 'node:path';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { GatewayError, isoNow } from './util.mjs';
import { log } from './log.mjs';
import { applyCors, readJson, sendError, sendJson, sendText } from './api/common.mjs';
import { handleClientRoutes } from './api/client.mjs';
import { handleAdminRoutes } from './api/admin.mjs';
import { handleTestRoutes } from './api/test.mjs';
import { metrics } from './metrics.mjs';
import { createDataSourceRegistry } from './data/source.mjs';

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'geolocation=(), microphone=(), camera=()',
  'cross-origin-resource-policy': 'same-origin',
};

const HTML_CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export function createGatewayServer(ctx) {
  const { config } = ctx;
  // 嵌入式调用（测试、脚本）可能没有构造数据源注册表，这里补齐，避免 /admin/api 500
  if (!ctx.sources && ctx.store) ctx.sources = createDataSourceRegistry({ config, store: ctx.store });
  const webRoot = path.join(import.meta.dirname, 'web');
  const adminPath = config.server.adminPath;

  const server = http.createServer(async (req, res) => {
    const startedAt = process.hrtime.bigint();
    ctx.inflight = (ctx.inflight || 0) + 1;
    res.once('close', () => {
      ctx.inflight = Math.max(0, (ctx.inflight || 1) - 1);
    });
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      sendJson(res, 400, { error: { message: '非法请求 URL', type: 'invalid_request_error' } });
      return;
    }

    applyCors(config, req, res);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    res.setHeader('x-powered-by', 'ascend-smart-gateway');

    try {
      if (url.pathname === '/healthz') {
        sendJson(res, 200, {
          status: 'ok',
          profile: config.profile,
          version: ctx.version || null,
          dataSources: (ctx.sources?.list() || []).map((item) => `${item.id}:${item.type}`),
          time: isoNow(),
        });
        return;
      }
      if (url.pathname === '/readyz') {
        if (ctx.draining) {
          sendJson(res, 503, { status: 'draining', inflight: ctx.inflight || 0, time: isoNow() });
          return;
        }
        try {
          const counts = ctx.store.entityCounts();
          sendJson(res, 200, {
            status: 'ready', models: counts.models, endpoints: counts.endpoints,
            inflight: ctx.inflight || 0, time: isoNow(),
          });
        } catch (e) {
          sendJson(res, 503, { status: 'not_ready', error: e.message });
        }
        return;
      }
      if (url.pathname === '/metrics') {
        const counts = ctx.store.entityCounts();
        metrics.set('smart_gate_up', null, 1);
        metrics.set('smart_gate_models_configured', null, counts.models);
        metrics.set('smart_gate_requests_logged', null, counts.logs);
        // 出站补投：pending 大、最后成功时间老，就说明主库或客户 sink 出了问题
        const sink = ctx.sink?.stats;
        if (sink) {
          metrics.set('smart_gate_sink_enabled', null, sink.enabled ? 1 : 0);
          metrics.set('smart_gate_sink_pending', null, sink.pending);
          metrics.set('smart_gate_sink_delivered_total', null, sink.delivered);
          metrics.set('smart_gate_sink_ignored_total', null, sink.ignored);
          metrics.set('smart_gate_sink_dropped_total', null, sink.dropped);
          metrics.set('smart_gate_sink_rejected_total', null, sink.rejected);
          metrics.set('smart_gate_sink_failed_batches_total', null, sink.failedBatches);
          metrics.set('smart_gate_sink_cursor', null, sink.deliveredCursor);
        }
        sendText(res, 200, metrics.render(), { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
        return;
      }

      // 项目自助申请页（公开，不需要管理员令牌）
      if (url.pathname === '/apply') {
        res.writeHead(302, { location: '/apply/' });
        res.end();
        return;
      }
      if (url.pathname === '/apply/' || url.pathname.startsWith('/apply/')) {
        const rel = url.pathname === '/apply/' ? 'index.html' : decodeURIComponent(url.pathname.slice('/apply/'.length));
        const base = path.resolve(webRoot, 'apply');
        const target = path.resolve(base, rel);
        if (target.startsWith(`${base}${path.sep}`) && existsSync(target) && statSync(target).isFile()) {
          await serveStatic(res, target, { cache: rel !== 'index.html' });
          return;
        }
        sendError(res, new GatewayError('not_found', '页面不存在', 404), 'openai');
        return;
      }
      if (url.pathname === adminPath) {
        res.writeHead(302, { location: `${adminPath}/${url.search}` });
        res.end();
        return;
      }
      if (url.pathname === `${adminPath}/`) {
        await serveStatic(res, path.join(webRoot, 'index.html'), { cache: false });
        return;
      }
      if (url.pathname.startsWith(`${adminPath}/`)) {
        if (url.pathname.startsWith(`${adminPath}/api`)) {
          const handled = await handleAdminRoutes(ctx, req, res, url);
          if (handled) return;
        }
        const relative = url.pathname.slice(adminPath.length + 1) || 'index.html';
        if (!relative.includes('..')) {
          const file = path.join(webRoot, relative);
          if (existsSync(file) && statSync(file).isFile()) {
            await serveStatic(res, file, { cache: true });
            return;
          }
        }
        await serveStatic(res, path.join(webRoot, 'index.html'), { cache: false });
        return;
      }

      if (url.pathname === '/') {
        res.writeHead(302, { location: `${adminPath}/` });
        res.end();
        return;
      }

      // 压测/联调测试端口（默认关闭）
      if (await handleTestRoutes(ctx, req, res, url)) {
        if (url.pathname.startsWith('/__test/')) {
          metrics.inc('smart_gate_requests_total', { path: url.pathname, status: res.statusCode });
        }
        return;
      }

      // 客户端 API
      const handled = await handleClientRoutes(ctx, req, res, url);
      if (handled) {
        if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/proxy/')) {
          metrics.inc('smart_gate_requests_total', { path: url.pathname, status: res.statusCode });
        }
        return;
      }

      if (res.headersSent) return;
      sendError(res, new GatewayError('not_found', `未找到路由: ${req.method} ${url.pathname}`, 404), 'openai');
    } catch (e) {
      const status = e?.status ?? 500;
      if (status >= 500) {
        log.error('未捕获的请求异常', { path: url.pathname, error: e.message, stack: e.stack?.split('\n').slice(0, 3).join(' | ') });
      } else {
        log.debug('请求被拒绝', { path: url.pathname, status, code: e.code });
      }
      if (!res.headersSent) {
        sendError(res, e, url.pathname.startsWith('/v1/messages') ? 'anthropic' : 'openai');
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      if (durationMs > 5) {
        log.debug('慢请求', { method: req.method, path: url.pathname, status: res.statusCode, durationMs: Math.round(durationMs) });
      }
    }
  });

  server.requestTimeout = 0; // 流式响应可能持续数分钟，交由上游超时控制
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  server.timeout = 0;
  return server;
}

async function serveStatic(res, file, { cache = true } = {}) {
  if (!existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('dashboard asset not found');
    return;
  }
  const stat = statSync(file);
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': cache ? 'public, max-age=60' : 'no-cache',
    ...(ext === '.html' ? { 'content-security-policy': HTML_CSP } : {}),
  });
  createReadStream(file).pipe(res);
}
