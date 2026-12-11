/**
 * 上游调用：请求构造、鉴权头、超时与中断传播、错误归一。
 *
 * 关键约束：
 *  * 客户端断开时必须中断上游请求，避免推理资源空转
 *  * 超时是可配置的整体预算，流式响应期间持续有效
 *  * 上游地址只能来自注册表（models/endpoints），不允许请求里携带 URL
 */
import { GatewayError, sha256Hex, truncate } from './util.mjs';

const ANTHROPIC_VERSION = '2023-06-01';

/** 由业务身份 + 会话首条消息推导稳定的上游 session id（用于路由与前缀缓存） */
export function buildSessionId({ headerValue, tenantId, userId, businessId, modelId, messages }) {
  if (headerValue && String(headerValue).trim()) return truncate(String(headerValue).trim(), 128);
  const seed = JSON.stringify([tenantId, userId, businessId, modelId, firstUserText(messages)]);
  return `sg-${sha256Hex(seed).slice(0, 24)}`;
}

function firstUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content.slice(0, 2000);
    if (Array.isArray(message.content)) {
      const text = message.content
        .filter((block) => block && (block.type === 'text' || block.type === 'input_text'))
        .map((block) => block.text || '')
        .join(' ')
        .slice(0, 2000);
      if (text) return text;
    }
  }
  return '';
}

export function buildUpstreamHeaders({ endpoint, apiKey, protocol, clientHeaders, sessionId, userAgent, sessionHeader }) {
  const headers = {
    'content-type': 'application/json',
    accept: protocol === 'anthropic' ? 'application/json' : 'application/json',
    'user-agent': userAgent,
  };
  if (protocol === 'anthropic') {
    if (apiKey) headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = clientHeaders?.['anthropic-version'] || ANTHROPIC_VERSION;
    if (clientHeaders?.['anthropic-beta']) headers['anthropic-beta'] = clientHeaders['anthropic-beta'];
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  if (sessionId && sessionHeader) headers[sessionHeader] = sessionId;
  return headers;
}

/**
 * 发起上游请求。
 * @returns {Promise<{response: Response, dispose: () => void}>}
 */
export async function openUpstream({
  endpoint,
  path,
  payload,
  headers,
  timeoutMs,
  clientSignal,
}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onClientAbort = () => controller.abort();
  if (clientSignal) {
    if (clientSignal.aborted) controller.abort();
    else clientSignal.addEventListener('abort', onClientAbort, { once: true });
  }

  const dispose = () => {
    clearTimeout(timer);
    if (clientSignal) clientSignal.removeEventListener('abort', onClientAbort);
  };

  const url = `${endpoint.baseUrl}${path}`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: 'manual',
    });
    return { response, dispose, url };
  } catch (e) {
    dispose();
    if (timedOut) {
      throw new GatewayError('upstream_timeout', `上游 ${endpoint.id} 超时（${timeoutMs}ms）`, 504, { endpointId: endpoint.id });
    }
    if (e?.name === 'AbortError') {
      throw new GatewayError('client_closed', '客户端已断开', 499);
    }
    // fetch 的原始错误通常藏在 cause 里（ECONNRESET / UND_ERR_CONNECT_TIMEOUT 等），
    // 必须记录下来，否则排障时只能看到 "fetch failed"。
    const cause = e?.cause?.code || e?.cause?.errno || e?.cause?.message || '';
    const detail = cause ? `${e?.message || 'fetch failed'} (${cause})` : (e?.message || 'fetch failed');
    throw new GatewayError(
      'upstream_unreachable',
      `无法连接上游 ${endpoint.id}: ${detail}`,
      502,
      { endpointId: endpoint.id, cause: cause || null },
    );
  }
}

/** 读取上游错误体并归一为结构化信息 */
export async function readUpstreamError(response) {
  let text = '';
  try {
    text = await response.text();
  } catch {
    /* ignore */
  }
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 错误体 */
  }
  const message = json?.error?.message || json?.message || json?.error || text.slice(0, 500) || `HTTP ${response.status}`;
  return {
    status: response.status,
    code: json?.error?.code || json?.code || `upstream_http_${response.status}`,
    message: typeof message === 'string' ? message : JSON.stringify(message),
    body: json,
    raw: truncate(text, 2000),
  };
}

/** 判断上游状态码是否应计入端点健康度（4xx 多为请求问题，不摘除端点） */
export function isEndpointFailure(status) {
  return status === 408 || status === 429 || status >= 500;
}

export { ANTHROPIC_VERSION };
