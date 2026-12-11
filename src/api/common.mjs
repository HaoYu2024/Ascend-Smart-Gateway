/**
 * HTTP 公共层：请求体读取、响应输出、鉴权、错误体格式。
 */
import { GatewayError, asGatewayError, clientIp, extractClientToken, isoNow, safeEqualHex, sha256Hex } from '../util.mjs';
import { log } from '../log.mjs';

export async function readBody(req, limitBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) {
      throw new GatewayError('payload_too_large', `请求体超过上限 ${limitBytes} 字节`, 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req, limitBytes) {
  const buf = await readBody(req, limitBytes);
  if (buf.length === 0) throw new GatewayError('invalid_request', '请求体为空', 400);
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new GatewayError('invalid_request', '请求体必须是 JSON 对象', 400);
    }
    return parsed;
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    throw new GatewayError('invalid_json', `请求体不是合法 JSON: ${e.message}`, 400);
  }
}

/** 允许空请求体：用于暂停原因这类可选字段的动作接口 */
export async function readOptionalJson(req, limitBytes) {
  const buf = await readBody(req, limitBytes);
  if (buf.length === 0) return {};
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new GatewayError('invalid_request', '请求体必须是 JSON 对象', 400);
    }
    return parsed;
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    throw new GatewayError('invalid_json', `请求体不是合法 JSON: ${e.message}`, 400);
  }
}

export function jsonHeaders(extra = {}) {
  return { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra };
}

export function sendJson(res, status, body, headers = {}) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, jsonHeaders({ 'content-length': Buffer.byteLength(payload), ...headers }));
  res.end(payload);
}

export function sendText(res, status, text, headers = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
  res.end(text);
}

/* ----------------------------- 错误体 ----------------------------- */

function errorTypeFor(status, protocol) {
  if (protocol === 'anthropic') {
    switch (status) {
      case 400: return 'invalid_request_error';
      case 401: return 'authentication_error';
      case 403: return 'permission_error';
      case 404: return 'not_found_error';
      case 413: return 'request_too_large';
      case 429: return 'rate_limit_error';
      case 504: return 'timeout_error';
      case 529: return 'overloaded_error';
      default: return status >= 500 ? 'api_error' : 'invalid_request_error';
    }
  }
  switch (status) {
    case 400: return 'invalid_request_error';
    case 401: return 'authentication_error';
    case 403: return 'permission_error';
    case 404: return 'not_found_error';
    case 413: return 'invalid_request_error';
    case 429: return 'rate_limit_error';
    case 504: return 'timeout_error';
    default: return status >= 500 ? 'api_error' : 'invalid_request_error';
  }
}

export function errorBody(err, protocol) {
  const status = err.status || 500;
  const type = errorTypeFor(status, protocol);
  if (protocol === 'anthropic') {
    return { type: 'error', error: { type, message: err.message }, code: err.code };
  }
  return {
    error: {
      message: err.message,
      type,
      param: err.extra?.param ?? null,
      code: err.code,
    },
  };
}

export function sendError(res, rawError, protocol, extraHeaders = {}) {
  const err = asGatewayError(rawError);
  if (err.status >= 500) {
    log.error('请求处理失败', { code: err.code, message: err.message, stack: err.stack?.split('\n').slice(0, 4).join(' | ') });
  }
  // 429 必须带 retry-after，客户端才能正确退避
  if (err.extra?.retryAfter) extraHeaders['retry-after'] = String(err.extra.retryAfter);
  // 413/400 之后请求体可能还没传完，必须关闭连接，避免客户端继续灌数据把连接挂死
  if (err.status === 413) {
    extraHeaders.connection = 'close';
    res.shouldKeepAlive = false;
  }
  if (!res.headersSent) {
    sendJson(res, err.status || 500, errorBody(err, protocol), extraHeaders);
  } else if (!res.writableEnded) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
  }
}

/* ----------------------------- 鉴权 ----------------------------- */

export function requireClientAuth(store, req) {
  const { token } = extractClientToken(req.headers || {});
  const result = store.authenticateKey(token, { targetBusiness: req.headers['x-smart-gate-business'] });
  if (!result.ok) {
    const status = result.code === 'scope_denied' ? 403 : 401;
    throw new GatewayError(result.code, result.message, status);
  }
  return result;
}

/**
 * 解析管理端令牌，返回操作者身份：
 *   { role: 'admin', scope: 'platform', tenantId: null }      平台管理员
 *   { role: 'tenant_admin', scope: 'tenant', tenantId: 't001' } 租户管理者（仅本租户密钥）
 * 平台令牌与租户令牌完全独立，租户令牌不能访问平台级接口（由调用方按 scope 拦截）。
 */
export function requireAdminActor(config, req) {
  const expected = config.security.adminToken;
  const tenantAdmins = Array.isArray(config.security.tenantAdmins) ? config.security.tenantAdmins : [];
  if (!expected && tenantAdmins.length === 0) {
    throw new GatewayError('admin_token_missing', '服务未配置管理令牌', 503);
  }
  const headerToken = req.headers['x-admin-token'];
  const { token } = extractClientToken(req.headers || {});
  const candidate = (typeof headerToken === 'string' && headerToken.trim()) || token || '';
  if (!candidate) throw new GatewayError('missing_admin_token', '缺少管理令牌', 401);
  const candidateHash = sha256Hex(candidate);
  if (expected && safeEqualHex(candidateHash, sha256Hex(expected))) {
    return { role: 'admin', scope: 'platform', tenantId: null, name: '平台管理员' };
  }
  for (const admin of tenantAdmins) {
    if (admin.token && safeEqualHex(candidateHash, sha256Hex(admin.token))) {
      return { role: 'tenant_admin', scope: 'tenant', tenantId: admin.tenantId, name: admin.name };
    }
  }
  throw new GatewayError('invalid_admin_token', '管理令牌无效', 401);
}

/** 仅平台管理员可用（供 /__test 等平台级接口使用） */
export function requireAdmin(config, req) {
  const actor = requireAdminActor(config, req);
  if (actor.scope !== 'platform') {
    throw new GatewayError('admin_scope_denied', '该接口仅平台管理员可用', 403);
  }
  return actor;
}

export function requestMeta(req) {
  return {
    ip: clientIp(req),
    userAgent: req.headers['user-agent'] || null,
    requestId: req.headers['x-request-id'] || null,
  };
}

/* ----------------------------- CORS ----------------------------- */

export function applyCors(config, req, res) {
  const origins = config.server.corsOrigins || [];
  const origin = req.headers.origin;
  if (!origin || origins.length === 0) return false;
  const allowAll = origins.includes('*');
  if (!allowAll && !origins.includes(origin)) return false;
  res.setHeader('access-control-allow-origin', allowAll ? '*' : origin);
  res.setHeader('access-control-allow-credentials', 'true');
  res.setHeader('access-control-allow-headers', 'authorization, x-api-key, x-admin-token, content-type, anthropic-version, anthropic-beta, x-request-id, x-opencode-session, x-smart-gate-business');
  res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('access-control-expose-headers', 'x-request-id, x-smart-gate-model, x-smart-gate-endpoint, x-smart-gate-usage-source');
  res.setHeader('access-control-max-age', '86400');
  return true;
}

/* ----------------------------- 简单限流 ----------------------------- */

const buckets = new Map();

export function enforceRateLimit(config, keyId) {
  const limit = config.security.rateLimitPerMinute;
  if (!limit || limit <= 0) return;
  const now = Date.now();
  const windowStart = now - 60_000;
  const list = (buckets.get(keyId) || []).filter((t) => t > windowStart);
  if (list.length >= limit) {
    const retryAfter = Math.max(1, Math.ceil((list[0] + 60_000 - now) / 1000));
    throw new GatewayError('rate_limit_exceeded', `请求过于频繁，请 ${retryAfter}s 后重试`, 429, { retryAfter });
  }
  list.push(now);
  buckets.set(keyId, list);
  if (buckets.size > 10_000) {
    for (const [k, v] of buckets) {
      if (v.every((t) => t <= windowStart)) buckets.delete(k);
    }
  }
}

/* ----------------------------- 单 Key 并发上限 ----------------------------- */
const inflightByKey = new Map();

/**
 * 限制单个 API Key 的并发请求数，防止单一业务突发流量占满上游。
 * 返回 release 函数（幂等），调用方在响应关闭时释放。
 */
export function acquireConcurrency(config, keyId) {
  const limit = config.security.maxInflightPerKey;
  if (!limit || limit <= 0) return () => {};
  const current = inflightByKey.get(keyId) || 0;
  if (current >= limit) {
    throw new GatewayError(
      'too_many_concurrent_requests',
      `该 API Key 并发请求超过上限（${limit}），请降低并发或稍后重试`,
      429,
      { limit },
    );
  }
  inflightByKey.set(keyId, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (inflightByKey.get(keyId) || 1) - 1;
    if (next <= 0) inflightByKey.delete(keyId);
    else inflightByKey.set(keyId, next);
  };
}

/* ----------------------------- 按 IP 限流（自助申请用） ----------------------------- */

const ipBuckets = new Map();

/**
 * 自助申请入口没有 API Key，只能按来源 IP 限流，防止邀请码被暴力枚举。
 */
export function enforceIpRateLimit(ip, { limit = 10, windowMs = 60_000 } = {}) {
  const key = String(ip || 'unknown');
  const now = Date.now();
  const list = (ipBuckets.get(key) || []).filter((t) => t > now - windowMs);
  if (list.length >= limit) {
    throw new GatewayError('rate_limit_exceeded', '申请过于频繁，请稍后重试', 429, {
      retryAfter: Math.max(1, Math.ceil((list[0] + windowMs - now) / 1000)),
    });
  }
  list.push(now);
  ipBuckets.set(key, list);
  if (ipBuckets.size > 5000) {
    for (const [k, v] of ipBuckets) {
      if (v.every((t) => t <= now - windowMs)) ipBuckets.delete(k);
    }
  }
}

export { isoNow };
