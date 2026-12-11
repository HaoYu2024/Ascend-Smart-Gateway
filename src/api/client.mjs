/**
 * 客户端 API：统一入口、三级身份鉴权、协议转换、流式透传与请求级计量。
 *
 * 路径清单（V0.1）：
 *   P0  POST /v1/chat/completions     OpenAI Chat
 *   P0  GET  /v1/models               OpenAI Models（同时兼容 Anthropic 列表形状）
 *   P0  POST /v1/messages             Anthropic Messages
 *   P0  ANY  /proxy/{service}/{path}  受控通用 HTTP 转发
 *   P1  POST /v1/embeddings
 *   P1  POST /v1/responses
 *   P1  POST /v1/messages/count_tokens
 */
import {
  GatewayError,
  asGatewayError,
  clientIp,
  isoNow,
  uuid,
} from '../util.mjs';
import { log } from '../log.mjs';
import {
  acquireConcurrency,
  enforceIpRateLimit,
  enforceRateLimit,
  readBody,
  readJson,
  requireClientAuth,
  sendError,
  sendJson,
} from './common.mjs';
import {
  buildSessionId,
  buildUpstreamHeaders,
  isEndpointFailure,
  openUpstream,
  readUpstreamError,
} from '../upstream.mjs';
import { buildLogEntry } from '../metering.mjs';
import {
  SSE_HEADERS,
  formatSse,
  readSse,
  writeSse,
  writeSseAsync,
} from '../protocol/sse.mjs';
import {
  createAnthropicObserver,
  createOpenAIObserver,
  usageFromJson,
} from '../protocol/observe.mjs';
import {
  anthropicJsonToSseChunks,
  createTranscoder,
  openaiJsonToSseChunks,
} from '../protocol/transcode.mjs';
import {
  anthropicRequestToOpenAI,
  anthropicResponseToOpenAI,
  openaiRequestToAnthropic,
  openaiResponseToAnthropic,
  textOfContent,
} from '../protocol/convert.mjs';
import { estimatePromptTokens, estimateTokens } from '../protocol/tokens.mjs';
import { parseClientTimings } from '../observability/timings.mjs';

const UPSTREAM_PATHS = {
  openai: {
    chat: '/chat/completions',
    embeddings: '/embeddings',
    responses: '/responses',
  },
  anthropic: {
    messages: '/messages',
  },
};

/* ------------------------------------------------------------------ *
 * 请求级计量器：保证一条请求只落一条流水
 * ------------------------------------------------------------------ */

function createRequestMeter({ ctx, req, auth, model, endpoint, service = null, protocol, upstreamProtocol, stream, requestBody, clientTiming = null, startedAt, createdAt, requestId }) {
  let done = false;
  const finish = ({ status, usage = null, ttftMs = null, ttfbMs = null, itl = null, chunkCount = null, errorCode = null, httpStatus = null, latencyMs = null, costUsd = null, dataSource = 'live' }) => {
    if (done) return;
    done = true;
    try {
      ctx.metering.record(buildLogEntry({
        requestId,
        auth,
        model,
        endpoint,
        service,
        protocol,
        upstreamProtocol,
        stream,
        usage,
        ttftMs,
        ttfbMs,
        itl,
        chunkCount,
        clientTiming,
        latencyMs: latencyMs ?? (performance.now() - startedAt),
        status,
        errorCode,
        httpStatus,
        req,
        clientIp: clientIp(req, ctx.config.server.trustProxy),
        dataSource,
        storeContent: ctx.config.storage.storeContent,
        requestBody: ctx.config.storage.storeContent ? JSON.stringify(requestBody).slice(0, 200_000) : null,
        costUsd,
        createdAt,
      }));
    } catch (e) {
      log.error('计量入队失败', { requestId, error: e.message });
    }
  };
  return { finish, isDone: () => done };
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

export async function handleClientRoutes(ctx, req, res, url) {
  const { pathname } = url;
  const method = req.method || 'GET';

  if (pathname === '/v1/models' && method === 'GET') {
    await handleModels(ctx, req, res);
    return true;
  }
  if (pathname === '/v1/chat/completions' && method === 'POST') {
    await proxyCompletion(ctx, req, res, { clientProtocol: 'openai' });
    return true;
  }
  if (pathname === '/v1/messages' && method === 'POST') {
    await proxyCompletion(ctx, req, res, { clientProtocol: 'anthropic' });
    return true;
  }
  if (pathname === '/v1/messages/count_tokens' && method === 'POST') {
    await handleCountTokens(ctx, req, res);
    return true;
  }
  // 项目自助申请：凭邀请码换取项目密钥，不需要管理员登录
  if (pathname === '/v1/keys/apply' && method === 'POST') {
    await handleKeyApply(ctx, req, res);
    return true;
  }
  if (pathname === '/v1/embeddings' && method === 'POST') {
    await handleEmbeddings(ctx, req, res);
    return true;
  }
  if (pathname === '/v1/responses' && method === 'POST') {
    await handleResponses(ctx, req, res);
    return true;
  }
  if (pathname.startsWith('/v1/batches')) {
    sendError(res, new GatewayError('not_implemented', 'Batch API 规划在后续版本，V0.1 未启用', 501), 'openai');
    return true;
  }
  if (pathname.startsWith('/proxy/')) {
    await handleProxy(ctx, req, res, url);
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * /v1/models
 * ------------------------------------------------------------------ */

async function handleModels(ctx, req, res) {
  const auth = requireClientAuth(ctx.store, req);
  enforceRateLimit(ctx.config, auth.keyId);
  res.once('close', acquireConcurrency(ctx.config, auth.keyId));
  // 使用 x-api-key 且没有 Authorization 的客户端按 Anthropic 形状返回
  const isAnthropicStyle = Boolean(req.headers['x-api-key']) && !req.headers.authorization;
  const payload = isAnthropicStyle
    ? ctx.registry.publicModelsAnthropic(auth)
    : ctx.registry.publicModelsOpenAI(auth);
  sendJson(res, 200, payload, { 'x-smart-gate-profile': ctx.config.profile });
}

/* ------------------------------------------------------------------ *
 * 通用补全代理（chat / messages）
 * ------------------------------------------------------------------ */

async function proxyCompletion(ctx, req, res, { clientProtocol }) {
  const { config, registry } = ctx;
  const requestId = uuid();
  const createdAt = isoNow();
  const startedAt = performance.now();
  let auth = null;
  let model = null;
  let endpoint = null;
  let meter = null;
  let body = null;
  let stream = false;

  // 客户端断开信号：必须在建连、等待响应头、等待重试、读流全链路生效，
  // 否则客户端已经走了，上游推理还会继续占用算力。
  const clientAbort = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.on('close', onClientClose);
  const clientTiming = parseClientTimings(req.headers || {});

  try {
    auth = requireClientAuth(ctx.store, req);
    enforceRateLimit(config, auth.keyId);
    res.once('close', acquireConcurrency(config, auth.keyId));
    body = await readJson(req, config.server.bodyLimitBytes);

    model = registry.resolveModelOrThrow(body.model);
    ctx.store.assertModelAccess(auth, model);
    endpoint = registry.pickEndpointOrThrow(model);

    const upstreamProtocol = endpoint.protocol;
    stream = body.stream === true;
    meter = createRequestMeter({
      ctx, req, auth, model, endpoint,
      protocol: clientProtocol, upstreamProtocol, stream,
      requestBody: body, clientTiming, startedAt, createdAt, requestId,
    });

    const apiKey = ctx.store.endpointApiKey(endpoint);
    const sessionId = buildSessionId({
      headerValue: req.headers[config.upstream.sessionHeader],
      tenantId: auth.tenantId,
      userId: auth.userId,
      businessId: auth.businessId,
      modelId: model.id,
      messages: body.messages,
    });

    let payload;
    if (clientProtocol === upstreamProtocol) {
      payload = { ...body, model: model.backendModel };
    } else if (clientProtocol === 'anthropic') {
      payload = anthropicRequestToOpenAI(body, { backendModel: model.backendModel });
    } else {
      payload = openaiRequestToAnthropic(body, { backendModel: model.backendModel });
    }

    const clientIncludeUsage = clientProtocol === 'openai' && body.stream_options?.include_usage === true;
    if (stream) {
      payload.stream = true;
      if (upstreamProtocol === 'openai' && config.metering.injectStreamUsage) {
        // 为了拿到权威 usage，向 OpenAI 端点强制请求 include_usage；
        // 如果客户端没要求，转发时会剥掉 usage-only chunk。
        payload.stream_options = { ...(body.stream_options || {}), include_usage: true };
      }
    }

    const upstreamPath = upstreamProtocol === 'openai' ? UPSTREAM_PATHS.openai.chat : UPSTREAM_PATHS.anthropic.messages;
    const headers = buildUpstreamHeaders({
      endpoint, apiKey, protocol: upstreamProtocol, clientHeaders: req.headers,
      sessionId, userAgent: config.upstream.userAgent, sessionHeader: config.upstream.sessionHeader,
    });

    const upstream = await openUpstreamWithRetry({
      ctx, requestId, endpoint, path: upstreamPath, payload, headers,
      timeoutMs: config.upstream.timeoutMs, clientSignal: clientAbort.signal,
    });
    const { response, dispose } = upstream;
    const upstreamTtfbMs = Math.round(performance.now() - startedAt);

    try {
      if (!response.ok) {
        const upstreamError = await readUpstreamError(response);
        if (isEndpointFailure(response.status)) {
          ctx.store.recordEndpointResult(endpoint.id, { ok: false, error: `${response.status} ${upstreamError.message}` });
        } else {
          ctx.store.recordEndpointResult(endpoint.id, { ok: true });
        }
        const status = response.status === 429 ? 429 : response.status >= 500 ? 502 : response.status;
        const err = new GatewayError(
          'upstream_error',
          `上游 ${endpoint.id} 返回 ${response.status}: ${upstreamError.message}`,
          status,
          { upstreamStatus: response.status },
        );
        meter.finish({ status: 'error', errorCode: err.code, httpStatus: response.status });
        throw err;
      }

      const isStreamResponse = /text\/event-stream/i.test(response.headers.get('content-type') || '');

      if (stream && isStreamResponse) {
        const includeUsageForClient = clientIncludeUsage || clientProtocol === 'anthropic';
        const observer = upstreamProtocol === 'anthropic'
          ? createAnthropicObserver({ startMs: startedAt, estimate: config.metering.estimateTokens })
          : createOpenAIObserver({ startMs: startedAt, estimate: config.metering.estimateTokens });
        const transcoder = createTranscoder({
          from: upstreamProtocol,
          to: clientProtocol,
          model: model.id,
          includeUsage: includeUsageForClient,
          emitReasoning: false,
          estimatedInputTokens: estimatePromptTokens(body.messages, body.tools),
        });

        res.writeHead(200, {
          ...SSE_HEADERS,
          'x-request-id': requestId,
          'x-smart-gate-model': model.id,
          'x-smart-gate-endpoint': endpoint.id,
          'x-smart-gate-profile': config.profile,
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        let clientGone = false;
        const onClose = () => { clientGone = true; };
        res.on('close', onClose);
        let streamFailure = null;

        try {
          for await (const event of readSse(response.body)) {
            const atMs = performance.now();
            observer.observe(event, atMs);
            if (upstreamProtocol === 'openai' && !clientIncludeUsage && isUsageOnlyChunk(event)) {
              continue; // 网关自用的 usage chunk，不转发给客户端
            }
            for (const chunk of transcoder.push(event)) {
              if (!(await writeSseAsync(res, chunk))) {
                clientGone = true;
                break;
              }
            }
            if (clientGone) break;
          }
          if (!clientGone) {
            for (const chunk of transcoder.end(observer)) {
              if (!(await writeSseAsync(res, chunk))) break;
            }
          }
        } catch (e) {
          streamFailure = e;
          // 流已经开始，无法再返回 JSON 错误体：按客户端协议写一个错误事件后收尾
          if (!clientGone && !clientAbort.signal.aborted) {
            const message = e?.message || '上游流式响应中断';
            if (clientProtocol === 'anthropic') {
              writeSse(res, formatSse({ event: 'error', data: { type: 'error', error: { type: 'api_error', message } } }));
            } else {
              writeSse(res, formatSse({ data: { error: { message, type: 'api_error', code: 'upstream_stream_error' } } }));
            }
          }
        } finally {
          res.off('close', onClose);
          if (!res.writableEnded) res.end();
        }

        const observed = observer.result();
        const latencyMs = performance.now() - startedAt;
        const clientAborted = clientAbort.signal.aborted || clientGone;
        // 客户端断开优先判定：断开会让上游读取抛 AbortError，
        // 但语义是"取消"而不是"上游故障"，不能算进失败率。
        if (clientAborted && !observed.completed) {
          meter.finish({
            status: 'cancelled', usage: observed, ttftMs: observed.ttftMs,
            ttfbMs: upstreamTtfbMs, itl: observed.itl, chunkCount: observed.chunkCount,
            errorCode: 'client_cancelled', httpStatus: 499, latencyMs,
          });
          log.info('客户端中断流式请求', { requestId, model: model.id, latencyMs: Math.round(latencyMs) });
          return;
        }
        if (streamFailure || !observed.completed) {
          const failureMessage = streamFailure?.message || '上游流在终止标记前结束';
          meter.finish({
            status: 'error', usage: observed, ttftMs: observed.ttftMs,
            ttfbMs: upstreamTtfbMs, itl: observed.itl, chunkCount: observed.chunkCount,
            errorCode: 'upstream_stream_error', httpStatus: 502, latencyMs,
          });
          ctx.store.recordEndpointResult(endpoint.id, { ok: false, error: failureMessage });
          log.warn('上游流式响应中断', { requestId, model: model.id, error: failureMessage });
          return;
        }
        if (observed.error) {
          meter.finish({
            status: 'error', usage: observed, ttftMs: observed.ttftMs,
            ttfbMs: upstreamTtfbMs, itl: observed.itl, chunkCount: observed.chunkCount,
            errorCode: 'upstream_stream_error', httpStatus: 502, latencyMs,
          });
          ctx.store.recordEndpointResult(endpoint.id, { ok: false, error: observed.error.message });
          return;
        }
        meter.finish({
          status: 'success', usage: observed, ttftMs: observed.ttftMs,
          ttfbMs: upstreamTtfbMs, itl: observed.itl, chunkCount: observed.chunkCount,
          httpStatus: 200, latencyMs,
        });
        ctx.store.recordEndpointResult(endpoint.id, { ok: true });
        log.debug('流式请求完成', {
          requestId, model: model.id,
          ttftMs: observed.ttftMs == null ? null : Math.round(observed.ttftMs),
          outputTokens: observed.outputTokens, usageSource: observed.usageSource,
        });
        return;
      }

      // 非流式
      const text = await response.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new GatewayError('upstream_protocol_error', `上游返回了非 JSON 响应（${response.headers.get('content-type')}）`, 502);
      }
      if (json?.error) {
        const message = json.error.message || '上游返回错误';
        meter.finish({ status: 'error', errorCode: 'upstream_error', httpStatus: 502 });
        throw new GatewayError('upstream_error', message, 502);
      }

      const usage = normalizeUsageWithFallback({ json, protocol: upstreamProtocol, body, config });

      let outBody;
      if (clientProtocol !== upstreamProtocol) {
        outBody = upstreamProtocol === 'openai'
          ? openaiResponseToAnthropic(json, { model: model.id })
          : anthropicResponseToOpenAI(json, { model: model.id });
      } else {
        outBody = { ...json, model: model.id };
      }

      const latencyMs = performance.now() - startedAt;

      // 客户端要求流式、但上游忽略了 stream 参数：把完整响应拆成事件序列，
      // 否则严格按 SSE 解析的客户端会直接报错。
      if (stream) {
        const chunks = clientProtocol === 'openai'
          ? openaiJsonToSseChunks(outBody, { model: model.id, includeUsage: clientIncludeUsage })
          : anthropicJsonToSseChunks(outBody, { model: model.id });
        res.writeHead(200, {
          ...SSE_HEADERS,
          'x-request-id': requestId,
          'x-smart-gate-model': model.id,
          'x-smart-gate-endpoint': endpoint.id,
          'x-smart-gate-degraded': 'upstream-ignored-stream',
        });
        res.end(chunks.join(''));
        meter.finish({ status: 'success', usage, ttftMs: null, ttfbMs: upstreamTtfbMs, httpStatus: 200, latencyMs });
        ctx.store.recordEndpointResult(endpoint.id, { ok: true });
        log.warn('上游未按流式返回，已降级为合成 SSE', { requestId, model: model.id, endpoint: endpoint.id });
        return;
      }

      meter.finish({ status: 'success', usage, ttftMs: null, ttfbMs: upstreamTtfbMs, httpStatus: 200, latencyMs });
      ctx.store.recordEndpointResult(endpoint.id, { ok: true });
      sendJson(res, 200, outBody, {
        'x-request-id': requestId,
        'x-smart-gate-model': model.id,
        'x-smart-gate-endpoint': endpoint.id,
        'x-smart-gate-usage-source': usage?.usageSource || 'unknown',
      });
    } finally {
      dispose();
    }
  } catch (e) {
    const err = asGatewayError(e);
    if (meter && !meter.isDone()) {
      const status = err.code === 'client_closed' || clientAbort.signal.aborted
        ? 'cancelled'
        : err.code === 'upstream_timeout' ? 'timeout' : 'error';
      meter.finish({
        status,
        errorCode: status === 'cancelled' ? 'client_cancelled' : err.code,
        httpStatus: status === 'cancelled' ? 499 : err.status,
      });
    } else if (!meter && auth && !clientAbort.signal.aborted) {
      // 鉴权后、计量器建立前的失败（如模型不存在），也要留下可审计的流水
      recordRejected(ctx, { req, requestId, createdAt, startedAt, auth, error: err, requestBody: body });
    } else if (!meter && !clientAbort.signal.aborted) {
      recordUnauthorized(ctx, { req, requestId, createdAt, startedAt, error: err });
    }
    sendError(res, err, clientProtocol);
  } finally {
    res.off('close', onClientClose);
  }
}

/** 连接类错误自动重试（默认一次），并在每次尝试前检查客户端是否已断开 */
async function openUpstreamWithRetry({ ctx, requestId, endpoint, path: upstreamPath, payload, headers, timeoutMs, clientSignal = null }) {
  const maxRetries = Math.max(0, ctx.config.upstream.maxRetries ?? 1);
  let attempt = 0;
  for (;;) {
    if (clientSignal?.aborted) {
      throw new GatewayError('client_closed', '客户端已断开', 499);
    }
    try {
      return await openUpstream({ endpoint, path: upstreamPath, payload, headers, timeoutMs, clientSignal });
    } catch (e) {
      const retryable = e?.code === 'upstream_unreachable' && attempt < maxRetries && !clientSignal?.aborted;
      if (!retryable) throw e;
      attempt += 1;
      log.warn('上游连接失败，重试中', {
        requestId, endpointId: endpoint.id, attempt, error: e.message,
      });
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    }
  }
}

function isUsageOnlyChunk(event) {
  if (!event.data || event.data === '[DONE]') return false;
  try {
    const json = JSON.parse(event.data);
    return Boolean(json.usage) && Array.isArray(json.choices) && json.choices.length === 0;
  } catch {
    return false;
  }
}

function normalizeUsageWithFallback({ json, protocol, body, config }) {
  const usage = usageFromJson(json, protocol);
  if (usage) return usage;
  if (!config.metering.estimateTokens) {
    return { inputTokens: null, outputTokens: null, cachedTokens: null, reasoningTokens: null, usageSource: 'unknown' };
  }
  const text = protocol === 'anthropic'
    ? (Array.isArray(json?.content) ? json.content.filter((b) => b.type === 'text').map((b) => b.text).join('') : '')
    : textOfContent(json?.choices?.[0]?.message?.content);
  return {
    inputTokens: estimatePromptTokens(body.messages, body.tools),
    outputTokens: estimateTokens(text),
    cachedTokens: null,
    reasoningTokens: null,
    usageSource: 'estimated',
  };
}

function recordRejected(ctx, { req, requestId, createdAt, startedAt, auth, error, requestBody }) {
  try {
    const err = asGatewayError(error);
    ctx.metering.record(buildLogEntry({
      requestId,
      auth,
      model: null,
      endpoint: null,
      protocol: 'openai',
      upstreamProtocol: null,
      stream: false,
      usage: null,
      ttftMs: null,
      latencyMs: performance.now() - startedAt,
      status: 'error',
      errorCode: err.code,
      httpStatus: err.status,
      req,
      clientIp: clientIp(req, ctx.config.server.trustProxy),
      dataSource: 'live',
      storeContent: false,
      requestBody: null,
      createdAt,
    }));
    log.warn('请求在路由前失败', { requestId, code: err.code, message: err.message });
  } catch (e) {
    log.error('记录失败请求流水时出错', { error: e.message });
  }
}

function recordUnauthorized(ctx, { req, requestId, createdAt, startedAt, error }) {
  try {
    const err = asGatewayError(error);
    ctx.metering.record(buildLogEntry({
      requestId, auth: null, model: null, endpoint: null,
      protocol: 'openai', upstreamProtocol: null, stream: false,
      usage: null, ttftMs: null, latencyMs: performance.now() - startedAt,
      status: 'unauthorized', errorCode: err.code, httpStatus: err.status,
      req, clientIp: clientIp(req, ctx.config.server.trustProxy),
      dataSource: 'live', storeContent: false, requestBody: null, createdAt,
    }));
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ *
 * /v1/embeddings
 * ------------------------------------------------------------------ */

async function handleEmbeddings(ctx, req, res) {
  const { config, registry } = ctx;
  const requestId = uuid();
  const createdAt = isoNow();
  const startedAt = performance.now();
  let meter = null;
  let auth = null;
  let model = null;
  let endpoint = null;
  const clientAbort = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.on('close', onClientClose);
  const clientTiming = parseClientTimings(req.headers || {});
  try {
    auth = requireClientAuth(ctx.store, req);
    enforceRateLimit(config, auth.keyId);
    res.once('close', acquireConcurrency(config, auth.keyId));
    const body = await readJson(req, config.server.bodyLimitBytes);
    model = registry.resolveModelOrThrow(body.model);
    ctx.store.assertModelAccess(auth, model);
    endpoint = registry.pickEndpointOrThrow(model);
    if (endpoint.protocol !== 'openai') {
      throw new GatewayError('unsupported_feature', 'Embeddings 只支持 OpenAI 协议端点', 400);
    }
    meter = createRequestMeter({
      ctx, req, auth, model, endpoint, protocol: 'openai', upstreamProtocol: 'openai',
      stream: false, requestBody: body, clientTiming, startedAt, createdAt, requestId,
    });
    const apiKey = ctx.store.endpointApiKey(endpoint);
    const headers = buildUpstreamHeaders({
      endpoint, apiKey, protocol: 'openai', clientHeaders: req.headers,
      sessionId: buildSessionId({
        tenantId: auth.tenantId, userId: auth.userId, businessId: auth.businessId, modelId: model.id, messages: [],
      }),
      userAgent: config.upstream.userAgent, sessionHeader: config.upstream.sessionHeader,
    });
    const { response, dispose } = await openUpstreamWithRetry({
      ctx, requestId, endpoint, path: UPSTREAM_PATHS.openai.embeddings,
      payload: { ...body, model: model.backendModel }, headers,
      timeoutMs: config.upstream.timeoutMs, clientSignal: clientAbort.signal,
    });
    try {
      if (!response.ok) {
        const upstreamError = await readUpstreamError(response);
        ctx.store.recordEndpointResult(endpoint.id, { ok: false, error: `${response.status} ${upstreamError.message}` });
        meter.finish({ status: 'error', errorCode: 'upstream_error', httpStatus: response.status });
        throw new GatewayError('upstream_error', upstreamError.message, response.status >= 500 ? 502 : response.status);
      }
      const json = await response.json();
      const usage = {
        inputTokens: json?.usage?.prompt_tokens ?? null,
        outputTokens: 0,
        cachedTokens: json?.usage?.prompt_tokens_details?.cached_tokens ?? null,
        reasoningTokens: null,
        usageSource: json?.usage ? 'observed' : 'unknown',
      };
      meter.finish({ status: 'success', usage, httpStatus: 200 });
      ctx.store.recordEndpointResult(endpoint.id, { ok: true });
      sendJson(res, 200, { ...json, model: model.id }, {
        'x-request-id': requestId,
        'x-smart-gate-model': model.id,
      });
    } finally {
      dispose();
    }
  } catch (e) {
    const err = asGatewayError(e);
    if (meter && !meter.isDone()) {
      const status = err.code === 'client_closed' || clientAbort.signal.aborted ? 'cancelled' : 'error';
      meter.finish({
        status,
        errorCode: status === 'cancelled' ? 'client_cancelled' : err.code,
        httpStatus: status === 'cancelled' ? 499 : err.status,
      });
    } else if (!meter && auth && !clientAbort.signal.aborted) {
      recordRejected(ctx, { req, requestId, createdAt, startedAt, auth, error: err, requestBody: null });
    } else if (!meter && !clientAbort.signal.aborted) {
      recordUnauthorized(ctx, { req, requestId, createdAt, startedAt, error: err });
    }
    sendError(res, err, 'openai');
  } finally {
    res.off('close', onClientClose);
  }
}

/* ------------------------------------------------------------------ *
 * /v1/messages/count_tokens
 * ------------------------------------------------------------------ */

async function handleCountTokens(ctx, req, res) {
  const auth = requireClientAuth(ctx.store, req);
  enforceRateLimit(ctx.config, auth.keyId);
  res.once('close', acquireConcurrency(ctx.config, auth.keyId));
  const body = await readJson(req, ctx.config.server.bodyLimitBytes);
  const tokens = estimatePromptTokens(body.messages, body.tools);
  sendJson(res, 200, { input_tokens: tokens }, {
    'x-smart-gate-estimate': 'true',
    'x-smart-gate-note': 'local-estimate',
  });
}

/* ------------------------------------------------------------------ *
 * /v1/keys/apply —— 项目自助申请（凭邀请码换取项目密钥）
 * ------------------------------------------------------------------ */

async function handleKeyApply(ctx, req, res) {
  const { config, store } = ctx;
  const ip = clientIp(req, config.server.trustProxy);
  try {
    enforceIpRateLimit(ip, { limit: 10, windowMs: 60_000 });
    const body = await readJson(req, config.server.bodyLimitBytes);
    const code = String(body.invitation || body.code || body.token || '').trim();
    if (!code) throw new GatewayError('invalid_invitation', '请填写邀请码', 400);

    const issued = store.redeemInvitation(code);
    store.appendAudit({
      actor: issued.userId,
      action: 'key.apply',
      targetType: 'api_key',
      targetId: issued.id,
      detail: { businessId: issued.businessId, ip },
      clientIp: ip,
    });
    sendJson(res, 201, {
      ok: true,
      apiKey: issued.plaintext,
      maskedKey: issued.maskedKey,
      scope: issued.scope,
      tenantId: issued.tenantId,
      businessId: issued.businessId,
      expiresAt: issued.expiresAt,
      warning: '明文密钥仅显示一次，请立即保存；邀请码已作废。',
    });
  } catch (e) {
    const err = asGatewayError(e);
    try {
      store.appendAudit({
        actor: 'anonymous',
        action: 'key.apply.failed',
        targetType: 'invitation',
        targetId: null,
        detail: { code: err.code, ip },
        clientIp: ip,
      });
    } catch {
      /* 审计失败不影响响应 */
    }
    sendError(res, err, 'openai');
  }
}

/* ------------------------------------------------------------------ *
 * /v1/responses（P1：直通，仅在 OpenAI 协议端点可用）
 * ------------------------------------------------------------------ */

async function handleResponses(ctx, req, res) {
  const { config, registry } = ctx;
  const clientTiming = parseClientTimings(req.headers || {});
  const requestId = uuid();
  const createdAt = isoNow();
  const startedAt = performance.now();
  let meter = null;
  let auth = null;
  let model = null;
  let endpoint = null;
  const clientAbort = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.on('close', onClientClose);
  try {
    auth = requireClientAuth(ctx.store, req);
    enforceRateLimit(config, auth.keyId);
    res.once('close', acquireConcurrency(config, auth.keyId));
    const body = await readJson(req, config.server.bodyLimitBytes);
    model = registry.resolveModelOrThrow(body.model);
    ctx.store.assertModelAccess(auth, model);
    endpoint = registry.pickEndpointOrThrow(model);
    if (endpoint.protocol !== 'openai') {
      throw new GatewayError('unsupported_feature', 'Responses API 只支持 OpenAI 协议端点，跨协议转换尚未实现', 400);
    }
    const stream = body.stream === true;
    meter = createRequestMeter({
      ctx, req, auth, model, endpoint, protocol: 'openai', upstreamProtocol: 'openai',
      stream, requestBody: body, clientTiming, startedAt, createdAt, requestId,
    });
    const apiKey = ctx.store.endpointApiKey(endpoint);
    const sessionId = buildSessionId({
      headerValue: req.headers[config.upstream.sessionHeader],
      tenantId: auth.tenantId, userId: auth.userId, businessId: auth.businessId,
      modelId: model.id, messages: body.input,
    });
    const headers = buildUpstreamHeaders({
      endpoint, apiKey, protocol: 'openai', clientHeaders: req.headers,
      sessionId, userAgent: config.upstream.userAgent, sessionHeader: config.upstream.sessionHeader,
    });
    const { response, dispose } = await openUpstreamWithRetry({
      ctx, requestId, endpoint, path: UPSTREAM_PATHS.openai.responses,
      payload: { ...body, model: model.backendModel }, headers,
      timeoutMs: config.upstream.timeoutMs, clientSignal: clientAbort.signal,
    });
    const upstreamTtfbMs = Math.round(performance.now() - startedAt);
    try {
      if (!response.ok) {
        const upstreamError = await readUpstreamError(response);
        meter.finish({ status: 'error', errorCode: 'upstream_error', httpStatus: response.status });
        ctx.store.recordEndpointResult(endpoint.id, { ok: false, error: upstreamError.message });
        throw new GatewayError('upstream_error', upstreamError.message, response.status >= 500 ? 502 : response.status);
      }
      const contentType = response.headers.get('content-type') || '';
      if (stream && /text\/event-stream/i.test(contentType)) {
        res.writeHead(200, { ...SSE_HEADERS, 'x-request-id': requestId, 'x-smart-gate-model': model.id });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        let firstContentMs = null;
        let usage = null;
        let clientGone = false;
        // Responses 的终态必须由事件决定，不能"流正常结束就算成功"
        let terminal = null; // 'completed' | 'failed' | 'incomplete'
        let failure = null;
        const onClose = () => { clientGone = true; };
        res.on('close', onClose);
        try {
          for await (const event of readSse(response.body)) {
            if (event.data && event.data !== '[DONE]') {
              try {
                const json = JSON.parse(event.data);
                const type = json.type || event.event;
                if (firstContentMs === null && type === 'response.output_text.delta') firstContentMs = performance.now();
                if (json.response?.usage) usage = json.response.usage;
                if (type === 'response.completed') {
                  terminal = 'completed';
                } else if (type === 'response.failed') {
                  terminal = 'failed';
                  failure = json.response?.error || json.error || { message: '上游返回 response.failed' };
                } else if (type === 'response.incomplete') {
                  terminal = 'incomplete';
                  failure = json.response?.incomplete_details || { message: '上游返回 response.incomplete' };
                } else if (type === 'error') {
                  terminal = 'failed';
                  failure = json.error || { message: '上游返回 error 事件' };
                }
              } catch {
                /* ignore */
              }
            }
            if (!(await writeSseAsync(res, `${event.raw || ''}\n\n`))) {
              clientGone = true;
              break;
            }
          }
        } finally {
          res.off('close', onClose);
          if (!res.writableEnded) res.end();
        }
        const observedUsage = usage
          ? {
              inputTokens: usage.input_tokens ?? null,
              outputTokens: usage.output_tokens ?? null,
              cachedTokens: usage.input_tokens_details?.cached_tokens ?? null,
              reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? null,
              usageSource: 'observed',
            }
          : null;
        const latencyMs = performance.now() - startedAt;
        const ttftMs = firstContentMs == null ? null : firstContentMs - startedAt;
        if (clientGone && !terminal) {
          meter.finish({
            status: 'cancelled', usage: observedUsage, ttftMs,
            errorCode: 'client_cancelled', httpStatus: 499, latencyMs,
          });
          return;
        }
        if (terminal === 'completed') {
          meter.finish({ status: 'success', usage: observedUsage, ttftMs, ttfbMs: upstreamTtfbMs, httpStatus: 200, latencyMs });
          ctx.store.recordEndpointResult(endpoint.id, { ok: true });
          return;
        }
        const errorCode = terminal === 'incomplete'
          ? 'response_incomplete'
          : terminal === 'failed' ? 'response_failed' : 'upstream_stream_error';
        const message = typeof failure === 'string' ? failure : failure?.message || 'Responses 未正常完成';
        meter.finish({
          status: 'error', usage: observedUsage, ttftMs,
          errorCode, httpStatus: 502, latencyMs,
        });
        ctx.store.recordEndpointResult(endpoint.id, { ok: false, error: message });
        log.warn('Responses 流未正常完成', { requestId, model: model.id, terminal: terminal || 'premature_eof', message });
        return;
      }
      const json = await response.json();
      const usage = json?.usage
        ? {
            inputTokens: json.usage.input_tokens ?? null,
            outputTokens: json.usage.output_tokens ?? null,
            cachedTokens: json.usage.input_tokens_details?.cached_tokens ?? null,
            reasoningTokens: json.usage.output_tokens_details?.reasoning_tokens ?? null,
            usageSource: 'observed',
          }
        : null;
      // 非流式同样按 status 字段判定，HTTP 200 + status=failed 不是成功
      const failed = json?.status === 'failed' || json?.status === 'incomplete' || json?.error;
      if (failed) {
        const errorCode = json?.status === 'incomplete' ? 'response_incomplete' : 'response_failed';
        const message = json?.error?.message || json?.incomplete_details?.reason || 'Responses 返回失败状态';
        meter.finish({ status: 'error', usage, errorCode, httpStatus: 502 });
        ctx.store.recordEndpointResult(endpoint.id, { ok: false, error: message });
        log.warn('Responses 返回失败状态', { requestId, model: model.id, errorCode, message });
      } else {
        meter.finish({ status: 'success', usage, ttfbMs: upstreamTtfbMs, httpStatus: 200 });
        ctx.store.recordEndpointResult(endpoint.id, { ok: true });
      }
      sendJson(res, 200, { ...json, model: model.id }, { 'x-request-id': requestId, 'x-smart-gate-model': model.id });
    } finally {
      dispose();
    }
  } catch (e) {
    const err = asGatewayError(e);
    if (meter && !meter.isDone()) {
      const status = err.code === 'client_closed' || clientAbort.signal.aborted ? 'cancelled' : 'error';
      meter.finish({
        status,
        errorCode: status === 'cancelled' ? 'client_cancelled' : err.code,
        httpStatus: status === 'cancelled' ? 499 : err.status,
      });
    } else if (!meter && auth && !clientAbort.signal.aborted) {
      recordRejected(ctx, { req, requestId, createdAt, startedAt, auth, error: err, requestBody: null });
    } else if (!meter && !clientAbort.signal.aborted) {
      recordUnauthorized(ctx, { req, requestId, createdAt, startedAt, error: err });
    }
    sendError(res, err, 'openai');
  } finally {
    res.off('close', onClientClose);
  }
}

/* ------------------------------------------------------------------ *
 * /proxy/{service}/{path}
 * ------------------------------------------------------------------ */

async function handleProxy(ctx, req, res, url) {
  const { config } = ctx;
  const requestId = uuid();
  const createdAt = isoNow();
  const startedAt = performance.now();
  let meter = null;
  let auth = null;
  let service = null;
  const clientAbort = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.on('close', onClientClose);
  try {
    auth = requireClientAuth(ctx.store, req);
    enforceRateLimit(config, auth.keyId);
    res.once('close', acquireConcurrency(config, auth.keyId));
    const parts = url.pathname.split('/').filter(Boolean); // ['proxy', serviceId, ...rest]
    const serviceId = parts[1];
    if (!serviceId) throw new GatewayError('invalid_proxy_path', '缺少服务 ID：/proxy/{service}/{path}', 400);
    service = ctx.store.getService(serviceId);
    if (!service || !service.enabled) {
      throw new GatewayError('service_not_found', `未注册或已停用的服务: ${serviceId}`, 404);
    }
    ctx.store.assertServiceAccess(auth, service);
    const restPath = `/${parts.slice(2).join('/')}`;
    const targetPath = restPath === '/' ? '' : restPath;
    const allowed = service.allowPaths.some((pattern) => matchPath(pattern, targetPath));
    if (!allowed) {
      throw new GatewayError('path_not_allowed', `服务 ${serviceId} 不允许访问路径 ${targetPath}`, 403);
    }
    meter = createRequestMeter({
      ctx, req, auth, model: null, endpoint: null, service,
      protocol: 'http', upstreamProtocol: 'http',
      stream: false, requestBody: null, startedAt, createdAt, requestId,
    });

    const bodyBuf = ['GET', 'HEAD'].includes(req.method)
      ? Buffer.alloc(0)
      : await readBody(req, config.server.bodyLimitBytes);
    const headers = { 'user-agent': config.upstream.userAgent, accept: req.headers.accept || 'application/json' };
    const apiKey = ctx.store.serviceApiKey(serviceId);
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.upstream.timeoutMs);
    const forwardAbort = () => controller.abort();
    if (clientAbort.signal.aborted) controller.abort();
    else clientAbort.signal.addEventListener('abort', forwardAbort, { once: true });
    let upstreamResponse;
    try {
      upstreamResponse = await fetch(`${service.baseUrl}${targetPath}${url.search || ''}`, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : bodyBuf,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      clientAbort.signal.removeEventListener('abort', forwardAbort);
    }
    const arrayBuf = Buffer.from(await upstreamResponse.arrayBuffer());
    const contentType = upstreamResponse.headers.get('content-type') || 'application/octet-stream';
    const latencyMs = performance.now() - startedAt;
    meter.finish({
      status: upstreamResponse.ok ? 'success' : 'error',
      usage: null,
      httpStatus: upstreamResponse.status,
      latencyMs,
      errorCode: upstreamResponse.ok ? null : `upstream_http_${upstreamResponse.status}`,
    });
    res.writeHead(upstreamResponse.status, {
      'content-type': contentType,
      'content-length': arrayBuf.length,
      'x-request-id': requestId,
      'x-smart-gate-service': service.id,
    });
    res.end(arrayBuf);
  } catch (e) {
    const err = asGatewayError(e);
    if (meter && !meter.isDone()) {
      const status = err.code === 'client_closed' || clientAbort.signal.aborted ? 'cancelled' : 'error';
      meter.finish({
        status,
        errorCode: status === 'cancelled' ? 'client_cancelled' : err.code,
        httpStatus: status === 'cancelled' ? 499 : err.status,
      });
    } else if (!meter && auth && !clientAbort.signal.aborted) {
      recordRejected(ctx, { req, requestId, createdAt, startedAt, auth, error: err, requestBody: null });
    } else if (!meter && !clientAbort.signal.aborted) {
      recordUnauthorized(ctx, { req, requestId, createdAt, startedAt, error: err });
    }
    sendError(res, err, 'openai');
  } finally {
    res.off('close', onClientClose);
  }
}

function matchPath(pattern, targetPath) {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return targetPath.startsWith(pattern.slice(0, -1));
  return pattern === targetPath;
}
