/**
 * 测试端口（仅压测 / 联调环境开启）。
 *
 * 目的：在不调用任何模型的情况下完成「鉴权 → 传输 → 数据校验 → 计量落库」全链路交换，
 * 用于测容量上限、验证数据完整性、定位瓶颈究竟在网关还是上游。
 *
 * 生产环境必须保持 server.test_endpoints: false（默认）。
 */
import { createHash } from 'node:crypto';
import { GatewayError, asGatewayError, clientIp, isoNow, uuid } from '../util.mjs';
import { readBody, requireAdmin, requireClientAuth, sendError, sendJson } from './common.mjs';
import { buildLogEntry } from '../metering.mjs';

export async function handleTestRoutes(ctx, req, res, url) {
  if (!ctx.config.server.testEndpoints) return false;
  if (!url.pathname.startsWith('/__test/')) return false;

  const { store, metering, config } = ctx;

  if (url.pathname === '/__test/health') {
    sendJson(res, 200, { status: 'ok', testEndpoints: true, profile: config.profile, time: isoNow() });
    return true;
  }

  if (url.pathname === '/__test/stats') {
    requireAdmin(config, req);
    const memory = process.memoryUsage();
    sendJson(res, 200, {
      uptimeSeconds: Math.round(process.uptime()),
      rssMb: Math.round((memory.rss / 1024 / 1024) * 10) / 10,
      heapUsedMb: Math.round((memory.heapUsed / 1024 / 1024) * 10) / 10,
      counts: store.entityCounts(),
      metering: ctx.metering?.stats || null,
      time: isoNow(),
    });
    return true;
  }

  if (url.pathname === '/__test/echo') {
    const requestId = uuid();
    const createdAt = isoNow();
    const startedAt = performance.now();
    let auth = null;
    try {
      auth = requireClientAuth(store, req);
      const body = await readBody(req, config.server.bodyLimitBytes);
      const digest = createHash('sha256').update(body).digest('hex');
      const latencyMs = performance.now() - startedAt;
      if (ctx.config.aggregation.incremental) {
        try {
          metering.record(buildLogEntry({
            requestId,
            auth,
            model: null,
            endpoint: null,
            protocol: 'test',
            upstreamProtocol: null,
            stream: false,
            usage: null,
            ttftMs: null,
            latencyMs,
            status: 'success',
            errorCode: null,
            httpStatus: 200,
            req,
            clientIp: clientIp(req, config.server.trustProxy),
            dataSource: 'live',
            storeContent: false,
            requestBody: null,
            createdAt,
          }));
        } catch {
          /* 计量失败不影响数据交换本身 */
        }
      }
      sendJson(res, 200, {
        ok: true,
        requestId,
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        receivedBytes: body.length,
        sha256: digest,
        identity: {
          tenantId: auth.tenantId,
          userId: auth.userId,
          businessId: auth.businessId,
          keyId: auth.keyId,
        },
        contentType: req.headers['content-type'] || null,
        receivedAt: isoNow(),
      });
    } catch (e) {
      const err = asGatewayError(e);
      if (!auth && err.code === 'missing_credentials') {
        throw new GatewayError('missing_credentials', '缺少 API Key', 401);
      }
      sendError(res, err, 'openai');
    }
    return true;
  }

  sendError(res, new GatewayError('not_found', `未知测试端点: ${url.pathname}`, 404), 'openai');
  return true;
}
