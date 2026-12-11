/**
 * 调测执行器：真正把一次请求打到上游，并把"结果 + 性能 + 过程"结构化返回。
 *
 * 与业务路径共用同一套底层能力（upstream / observe / convert / sse），
 * 但刻意**不写业务流水**：调测流量进 request_logs 会污染成功率与分位时延。
 *
 * 这一层同时是「代码调测」的入口：
 *   import { executeChat } from './src/debug/executor.mjs';
 * 智能体 / 脚本可以在进程内直接调用，不需要起 HTTP 服务。
 */
import { performance } from 'node:perf_hooks';
import { GatewayError } from '../util.mjs';
import {
  buildUpstreamHeaders,
  isEndpointFailure,
  openUpstream,
  readUpstreamError,
} from '../upstream.mjs';
import { readSse } from '../protocol/sse.mjs';
import { createAnthropicObserver, createOpenAIObserver, usageFromJson } from '../protocol/observe.mjs';
import {
  anthropicRequestToOpenAI,
  anthropicResponseToOpenAI,
  openaiRequestToAnthropic,
  openaiResponseToAnthropic,
} from '../protocol/convert.mjs';
import { estimatePromptTokens, estimateTokens } from '../protocol/tokens.mjs';

const MAX_TRACED_EVENTS = 40;

const UPSTREAM_PATHS = {
  openai: '/chat/completions',
  anthropic: '/messages',
};

/** 两个协议之间的消息体转换（调测侧协议 → 上游协议） */
export function toUpstreamPayload(clientBody, { clientProtocol, upstreamProtocol, backendModel }) {
  if (clientProtocol === upstreamProtocol) return { ...clientBody, model: backendModel };
  if (clientProtocol === 'anthropic') return anthropicRequestToOpenAI(clientBody, { backendModel });
  return openaiRequestToAnthropic(clientBody, { backendModel });
}

/** 把上游响应转回调测侧协议，便于前端统一展示 */
export function toClientResponse(json, { clientProtocol, upstreamProtocol, modelId }) {
  if (clientProtocol === upstreamProtocol) return { ...json, model: modelId };
  if (upstreamProtocol === 'openai') return openaiResponseToAnthropic(json, { model: modelId });
  return anthropicResponseToOpenAI(json, { model: modelId });
}

/** 从完整响应里取回答正文（两种协议） */
export function assistantTextOf(json, protocol) {
  if (!json || typeof json !== 'object') return '';
  if (protocol === 'anthropic') {
    const blocks = Array.isArray(json.content) ? json.content : [];
    return blocks
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('');
  }
  const choice = Array.isArray(json.choices) ? json.choices[0] : null;
  const content = choice?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && (part.type === 'text' || part.type === 'output_text'))
      .map((part) => part.text || '')
      .join('');
  }
  return '';
}

/** 从单个流式事件里取增量文本（两种协议） */
export function deltaTextOf(event, protocol) {
  if (!event || !event.data || event.data === '[DONE]') return null;
  let json;
  try {
    json = JSON.parse(event.data);
  } catch {
    return null;
  }
  if (json.error) return null;
  if (protocol === 'anthropic') {
    const type = json.type || event.event;
    if (type === 'content_block_delta' && json.delta?.type === 'text_delta' && json.delta.text) return json.delta.text;
    if (type === 'content_block_delta' && json.delta?.type === 'thinking_delta' && json.delta.thinking) {
      return null; // 思考内容单列在 reasoning 里，不混进回答
    }
    return null;
  }
  const delta = json.choices?.[0]?.delta;
  if (!delta) return null;
  if (typeof delta.content === 'string' && delta.content.length > 0) return delta.content;
  return null;
}

function buildClientBody({
  model,
  protocol,
  message,
  system,
  stream,
  maxTokens,
  temperature,
  topP,
  stop,
  extraBody,
}) {
  const messages = [];
  if (system && protocol === 'openai') messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: message });
  const body = { model: model.backendModel, messages };
  if (protocol === 'anthropic') {
    if (system) body.system = system;
    body.max_tokens = maxTokens;
    if (temperature !== null) body.temperature = temperature;
    if (topP !== null) body.top_p = topP;
    if (stop) body.stop_sequences = stop;
  } else {
    body.max_tokens = maxTokens;
    if (temperature !== null) body.temperature = temperature;
    if (topP !== null) body.top_p = topP;
    if (stop) body.stop = stop;
  }
  if (stream) body.stream = true;
  if (extraBody && typeof extraBody === 'object') {
    Object.assign(body, extraBody);
    // 后端模型名以注册表为准，禁止通过 extraBody 改写（否则调测结果与线上路径不一致）
    body.model = model.backendModel;
  }
  return body;
}

/** 头部脱敏：只保留形状，不泄露任何凭据 */
export function maskHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    if (lower === 'authorization' || lower === 'x-api-key' || lower.includes('token') || lower.includes('secret')) {
      const text = String(value || '');
      out[name] = text ? `${text.slice(0, 6)}…${text.slice(-2)}` : '';
    } else {
      out[name] = String(value);
    }
  }
  return out;
}

/**
 * 发起一次对话请求并采集性能。
 *
 * @returns {Promise<{
 *   content: string, reasoning: string|null, finishReason: string|null,
 *   usage: object|null, perf: object, request: object, response: object,
 *   protocol: object, events: object
 * }>}
 */
export async function executeChat({
  store = null,
  config = null,
  model,
  endpoint,
  sessionId = null,
  protocol = 'openai',
  message,
  system = '',
  stream = false,
  maxTokens = 256,
  temperature = null,
  topP = null,
  stop = null,
  extraBody = null,
  emit = null,
  signal = null,
  timeoutMs = null,
  recordHealth = true,
}) {
  if (!model) throw new GatewayError('model_required', '调测需要一个逻辑模型', 400);
  if (!endpoint) throw new GatewayError('no_endpoint_available', `模型 ${model.id} 没有可用的后端端点`, 503);
  if (typeof message !== 'string' || message.length === 0) {
    throw new GatewayError('invalid_param', '消息不能为空', 400);
  }
  const clientProtocol = protocol === 'anthropic' ? 'anthropic' : 'openai';
  const upstreamProtocol = endpoint.protocol === 'anthropic' ? 'anthropic' : 'openai';
  const budgetMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 120_000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('debug_timeout')), budgetMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const clientBody = buildClientBody({
    model, protocol: clientProtocol, message, system, stream, maxTokens, temperature, topP, stop, extraBody,
  });
  const payload = toUpstreamPayload(clientBody, {
    clientProtocol, upstreamProtocol, backendModel: model.backendModel,
  });
  if (stream) payload.stream = true;
  if (stream && upstreamProtocol === 'openai' && config?.metering?.injectStreamUsage !== false) {
    // 与生产路径一致：向上游索取权威 usage，调测才能给出真实的输出 token 与 TPOT
    payload.stream_options = { ...(payload.stream_options || {}), include_usage: true };
  }

  const apiKey = store ? store.endpointApiKey(endpoint) : '';
  const headers = buildUpstreamHeaders({
    endpoint,
    apiKey,
    protocol: upstreamProtocol,
    clientHeaders: {},
    sessionId,
    userAgent: config?.upstream?.userAgent || 'ascend-smart-gateway/debug',
    sessionHeader: config?.upstream?.sessionHeader || null,
  });

  const requestMeta = {
    endpointId: endpoint.id,
    url: `${endpoint.baseUrl}${UPSTREAM_PATHS[upstreamProtocol]}`,
    protocol: { client: clientProtocol, upstream: upstreamProtocol },
    headers: maskHeaders(headers),
    body: payload,
  };

  const startedAt = performance.now();
  let ttfbMs = null;
  let ttftMs = null;
  let firstContentAt = null;
  let content = '';
  let reasoning = '';
  let finishReason = null;
  let usage = null;
  let itl = null;
  let healthRecorded = false;
  let responseMeta = { status: 0, id: null, model: null, headers: {} };
  const eventSamples = [];
  let eventCount = 0;

  const pushEvent = (event, extra = {}) => {
    eventCount += 1;
    if (eventSamples.length < MAX_TRACED_EVENTS) {
      eventSamples.push({
        at: Math.round((extra.at ?? performance.now()) - startedAt),
        event: event?.event || null,
        data: typeof event?.data === 'string' ? event.data.slice(0, 800) : null,
      });
    }
  };

  try {
    const upstream = await openUpstream({
      endpoint,
      path: UPSTREAM_PATHS[upstreamProtocol],
      payload,
      headers,
      timeoutMs: budgetMs,
      clientSignal: controller.signal,
    });
    const { response, dispose } = upstream;
    ttfbMs = Math.round(performance.now() - startedAt);
    responseMeta = {
      status: response.status,
      id: response.headers.get('x-request-id') || null,
      contentType: response.headers.get('content-type') || null,
      headers: Object.fromEntries(
        ['x-request-id', 'x-ratelimit-remaining', 'x-ratelimit-limit', 'retry-after']
          .map((name) => [name, response.headers.get(name)])
          .filter(([, value]) => value !== null),
      ),
    };
    try {
      if (!response.ok) {
        const upstreamError = await readUpstreamError(response);
        if (recordHealth && store && isEndpointFailure(response.status)) {
          store.recordEndpointResult(endpoint.id, { ok: false, error: `${response.status} ${upstreamError.message}` });
        }
        // 4xx 是请求问题：与业务路径一致，不计入端点健康度
        healthRecorded = true;
        throw new GatewayError(
          'upstream_error',
          `上游 ${endpoint.id} 返回 ${response.status}: ${upstreamError.message}`,
          502,
          { upstreamStatus: response.status },
        );
      }

      const isSse = /text\/event-stream/i.test(response.headers.get('content-type') || '');
      if (stream && isSse) {
        const observer = upstreamProtocol === 'anthropic'
          ? createAnthropicObserver({ startMs: startedAt, estimate: config?.metering?.estimateTokens !== false })
          : createOpenAIObserver({ startMs: startedAt, estimate: config?.metering?.estimateTokens !== false });
        let sawFirst = false;
        let streamError = null;
        for await (const event of readSse(response.body)) {
          const atMs = performance.now();
          observer.observe(event, atMs);
          pushEvent(event, { at: atMs });
          if (event.data === '[DONE]') continue;
          let parsed = null;
          try {
            parsed = JSON.parse(event.data);
          } catch {
            /* 非 JSON 事件（心跳等）直接跳过 */
          }
          if (parsed?.error) streamError = parsed.error;
          const delta = deltaTextOf(event, upstreamProtocol);
          if (delta) {
            if (!sawFirst) {
              sawFirst = true;
              firstContentAt = atMs;
              ttftMs = Math.round(atMs - startedAt);
              if (emit) emit('first-token', { ttftMs });
            }
            content += delta;
            if (emit) emit('delta', { text: delta, atMs: Math.round(atMs - startedAt) });
          }
          if (upstreamProtocol === 'anthropic') {
            if (parsed?.type === 'content_block_delta' && parsed.delta?.type === 'thinking_delta') {
              reasoning += parsed.delta.thinking || '';
            }
          } else {
            const deltaObj = parsed?.choices?.[0]?.delta;
            if (typeof deltaObj?.reasoning_content === 'string') reasoning += deltaObj.reasoning_content;
            const reason = parsed?.choices?.[0]?.finish_reason;
            if (reason) finishReason = reason;
          }
        }
        const observed = observer.result();
        itl = observed.itl;
        usage = {
          inputTokens: observed.inputTokens,
          outputTokens: observed.outputTokens ?? (content ? estimateTokensSafe(content) : null),
          cachedTokens: observed.cachedTokens,
          reasoningTokens: observed.reasoningTokens,
          usageSource: observed.usageSource,
          costUsd: observed.costUsd ?? null,
        };
        finishReason = finishReason || observed.finishReason || null;
        if (streamError) {
          throw new GatewayError('upstream_stream_error', streamError.message || '上游流式返回错误事件', 502);
        }
      } else {
        // 客户端要求流式、但上游返回了 JSON：按非流式处理，并在结果里标注降级
        const text = await response.text();
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw new GatewayError(
            'upstream_protocol_error',
            `上游返回了非 JSON 响应（${response.headers.get('content-type')}）`,
            502,
          );
        }
        if (json?.error) {
          throw new GatewayError('upstream_error', json.error.message || '上游返回错误', 502);
        }
        const clientResponse = toClientResponse(json, {
          clientProtocol, upstreamProtocol, modelId: model.id,
        });
        content = assistantTextOf(clientResponse, clientProtocol);
        if (clientProtocol === 'openai') {
          finishReason = clientResponse.choices?.[0]?.finish_reason ?? null;
          reasoning = clientResponse.choices?.[0]?.message?.reasoning_content || '';
        } else {
          finishReason = clientResponse.stop_reason ?? null;
        }
        usage = usageFromJson(clientResponse, clientProtocol)
          || (content ? { outputTokens: estimateTokensSafe(content), usageSource: 'estimated' } : null);
        responseMeta.id = clientResponse.id || null;
        responseMeta.model = clientResponse.model || null;
        responseMeta.body = truncateJson(clientResponse, 8000);
        responseMeta.streamFallback = stream === true && !isSse;
      }
    } finally {
      dispose();
    }
  } catch (e) {
    const err = e instanceof GatewayError
      ? e
      : new GatewayError(
        controller.signal.aborted && !signal?.aborted ? 'debug_timeout' : 'debug_failed',
        controller.signal.aborted && !signal?.aborted
          ? `调测超时（${budgetMs}ms）`
          : (e?.message || '调测执行失败'),
        504,
      );
    if (recordHealth && store && !healthRecorded && err.code !== 'client_closed') {
      try {
        store.recordEndpointResult(endpoint.id, { ok: false, error: err.message });
      } catch {
        /* 健康度写入失败不影响调测结果 */
      }
    }
    err.debugTrace = { request: requestMeta, events: eventSamples };
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }

  const latencyMs = performance.now() - startedAt;
  const generationMs = ttftMs == null ? null : Math.max(0, latencyMs - ttftMs);
  const outputTokens = usage?.outputTokens ?? null;
  const perf = {
    ttfbMs,
    ttftMs,
    latencyMs: Math.round(latencyMs * 10) / 10,
    generationMs: generationMs == null ? null : Math.round(generationMs * 10) / 10,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens,
    cachedTokens: usage?.cachedTokens ?? null,
    usageSource: usage?.usageSource || 'unknown',
    tokensPerSecond: outputTokens && generationMs && generationMs > 0
      ? Math.round((outputTokens / (generationMs / 1000)) * 100) / 100
      : null,
    chunks: eventCount,
    itl,
    stream: Boolean(stream),
    estimatedPromptTokens: estimatePromptTokens([{ role: 'user', content: message }], null),
    responseBytes: responseMeta.body ? Buffer.byteLength(JSON.stringify(responseMeta.body)) : null,
  };

  if (recordHealth && store) {
    try {
      store.recordEndpointResult(endpoint.id, { ok: true });
    } catch {
      /* ignore */
    }
  }

  return {
    content,
    reasoning: reasoning || null,
    finishReason,
    usage,
    perf,
    request: requestMeta,
    response: responseMeta,
    protocol: { client: clientProtocol, upstream: upstreamProtocol },
    events: { count: eventCount, samples: eventSamples },
    startedAt: new Date(Date.now() - latencyMs).toISOString(),
  };
}

function estimateTokensSafe(text) {
  // 与网关计量口径一致：没有 usage 时按字符估算，并明确标记 estimated
  return estimateTokens(String(text));
}

function truncateJson(value, maxChars) {
  const text = JSON.stringify(value);
  if (!text) return null;
  return text.length <= maxChars ? value : `${text.slice(0, maxChars)}…`;
}

export { buildClientBody as buildChatRequestBody, UPSTREAM_PATHS };
