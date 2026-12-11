/**
 * 调测沙盒的管理端接口（/admin/api/debug/*）。
 *
 * 与其它管理接口的区别：鉴权不完全依赖管理令牌。
 * 平台管理员、租户管理者、被授权调测的 API Key 都可以进来，
 * 但能力范围由 actor.scope 收窄（见 src/debug/auth.mjs）。
 *
 * 接口清单：
 *   GET    /catalog          场景目录 + 可模拟身份 + 模型/端点/服务 + 限额
 *   POST   /run              执行一次调测（JSON）
 *   POST   /run/stream       执行一次调测（SSE：stage / delta / result / done）
 *   GET    /runs             历史（分页）
 *   GET    /runs/:id         历史详情（含入参、结果、轨迹、性能）
 *   DELETE /runs/:id         删除单条
 *   DELETE /runs             清空（仅平台管理员）
 *   GET    /stats            近 7 天统计
 *   GET    /authorizations   调测授权清单
 *   POST   /authorizations   授权 / 取消授权（{ keyId, enabled }）
 */
import { GatewayError, asGatewayError, isoNow } from '../util.mjs';
import { readJson, sendError, sendJson } from './common.mjs';
import { normalizeLimit, normalizeOffset } from '../guard.mjs';
import { formatSse, SSE_HEADERS, writeSse, writeSseAsync } from '../protocol/sse.mjs';
import { resolveDebugActor } from '../debug/auth.mjs';
import { createSandbox } from '../debug/index.mjs';
import { log } from '../log.mjs';

function sandboxOf(ctx) {
  if (!ctx.sandbox) {
    ctx.sandbox = createSandbox({
      store: ctx.store,
      config: ctx.config,
      registry: ctx.registry,
      metering: ctx.metering || null,
      version: ctx.version || null,
    });
  }
  return ctx.sandbox;
}

/** 审计：授权、清空历史这类"治理动作"必须留痕；单次运行本身就是一条 debug_runs */
function writeAudit(ctx, actor, action, targetType, targetId, detail) {
  try {
    ctx.store.appendAudit({
      actor: actor?.name || 'debug',
      action,
      targetType,
      targetId: targetId ?? null,
      detail: detail ?? null,
      clientIp: null,
    });
  } catch (e) {
    log.warn('调测审计写入失败', { error: e.message });
  }
}

export async function handleDebugRoutes(ctx, req, res, url, sub, audit = null) {
  const method = req.method || 'GET';
  const actor = resolveDebugActor({ store: ctx.store, config: ctx.config, req });
  const sandbox = sandboxOf(ctx);
  const path = sub.replace(/^\/debug/, '') || '/';
  const auditWrite = (action, targetType, targetId, detail) => {
    if (typeof audit === 'function') audit(action, targetType, targetId, detail);
    else writeAudit(ctx, actor, action, targetType, targetId, detail);
  };

  if (path === '/catalog' && method === 'GET') {
    sendJson(res, 200, sandbox.catalog(actor));
    return;
  }
  if (path === '/stats' && method === 'GET') {
    sendJson(res, 200, { stats: sandbox.stats(actor), generatedAt: isoNow() });
    return;
  }
  if (path === '/run' && method === 'POST') {
    const body = await readJson(req, ctx.config.server.bodyLimitBytes);
    const result = await sandbox.run({
      actor,
      scenarioId: body.scenarioId,
      params: body.params,
      identity: body.identity,
      modelId: body.modelId,
      endpointId: body.endpointId,
      stream: body.stream === true,
    });
    sendJson(res, 200, result);
    return;
  }
  if (path === '/run/stream' && method === 'POST') {
    const body = await readJson(req, ctx.config.server.bodyLimitBytes);
    await runStream({ ctx, req, res, sandbox, actor, body });
    return;
  }
  if (path === '/runs' && method === 'GET') {
    const query = url.searchParams;
    sendJson(res, 200, sandbox.listRuns(actor, {
      scenarioId: query.get('scenario') || undefined,
      status: query.get('status') || undefined,
      limit: normalizeLimit(query.get('limit'), { fallback: 20, max: 100 }),
      offset: normalizeOffset(query.get('offset')),
    }));
    return;
  }
  if (path === '/runs' && method === 'DELETE') {
    const removed = sandbox.clearRuns(actor, { scenarioId: url.searchParams.get('scenario') || null });
    auditWrite('debug.history.clear', 'debug_run', url.searchParams.get('scenario') || '*', removed);
    sendJson(res, 200, removed);
    return;
  }
  const runRoute = /^\/runs\/([^/]+)$/.exec(path);
  if (runRoute && method === 'GET') {
    sendJson(res, 200, sandbox.getRun(actor, decodeURIComponent(runRoute[1])));
    return;
  }
  if (runRoute && method === 'DELETE') {
    const removed = sandbox.deleteRun(actor, decodeURIComponent(runRoute[1]));
    auditWrite('debug.history.delete', 'debug_run', removed.id, null);
    sendJson(res, 200, removed);
    return;
  }
  if (path === '/authorizations' && method === 'GET') {
    sendJson(res, 200, sandbox.authorizedKeys(actor));
    return;
  }
  if (path === '/authorizations' && method === 'POST') {
    const body = await readJson(req, ctx.config.server.bodyLimitBytes);
    if (!body.keyId) throw new GatewayError('invalid_request', '缺少 keyId', 400, { param: 'keyId' });
    const result = sandbox.grantKey(actor, String(body.keyId), body.enabled !== false);
    auditWrite(result.key.debugEnabled ? 'debug.auth.grant' : 'debug.auth.revoke', 'api_key', result.key.id, {
      tenantId: result.key.tenantId,
    });
    sendJson(res, 200, result);
    return;
  }

  throw new GatewayError('not_found', `未知的调测接口: ${sub}`, 404);
}

/**
 * SSE 流式执行。
 * 事件契约（前端与 SDK 都按这个解析）：
 *   start    { scenarioId, at }
 *   stage    { at, name, detail }
 *   note     { at, message }
 *   delta    { text, atMs }
 *   first-token { ttftMs }
 *   result   { ok, run, result, meta }
 *   error    { code, message, status }
 *   done     { ok, runId, status }
 */
async function runStream({ ctx, req, res, sandbox, actor, body }) {
  if (res.headersSent) return;
  res.writeHead(200, {
    ...SSE_HEADERS,
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
    'x-smart-gate-debug': '1',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.on('close', onClose);

  // 背压：事件按顺序串行写出，慢客户端不会把内存堆高
  let chain = Promise.resolve(true);
  let closed = false;
  const send = (event, data) => {
    if (closed) return;
    chain = chain.then(() => writeSseAsync(res, formatSse({ event, data })));
    chain.catch(() => { closed = true; });
  };

  send('start', { scenarioId: body.scenarioId || null, at: isoNow() });
  try {
    const result = await sandbox.run({
      actor,
      scenarioId: body.scenarioId,
      params: body.params,
      identity: body.identity,
      modelId: body.modelId,
      endpointId: body.endpointId,
      stream: body.stream !== false,
      emit: (type, payload) => send(type, payload),
      signal: abort.signal,
    });
    await chain;
    send('result', {
      ok: result.ok,
      run: result.run,
      result: result.result,
      meta: result.meta,
    });
    send('done', {
      ok: result.ok,
      runId: result.run.id,
      status: result.run.status,
      error: result.run.error,
    });
  } catch (e) {
    const err = asGatewayError(e);
    if (err.status >= 500) {
      log.error('调测执行失败', { error: err.message, code: err.code });
    }
    send('error', { code: err.code, message: err.message, status: err.status });
    send('done', { ok: false, runId: null, status: 'error', error: { code: err.code, message: err.message } });
  } finally {
    await chain;
    res.off('close', onClose);
    if (!res.writableEnded) {
      // 显式写一个结束标记，避免某些代理把连接当作"还在等"
      writeSse(res, ': end\n\n');
      res.end();
    }
  }
}
