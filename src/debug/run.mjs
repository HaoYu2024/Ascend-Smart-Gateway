/**
 * 一次调测运行的上下文（DebugRun）。
 *
 * 场景只拿到这个对象，不直接碰 store / fetch：
 *   ctx.chat({...})        发一次真实对话，返回结果 + 性能
 *   ctx.stage(name, data)  记录阶段耗时（页面时间线）
 *   ctx.emit(type, data)   推给前端（SSE 流式）
 *
 * 这样"新增一个调测场景"不需要理解上游协议、超时与取消，
 * 场景代码只描述"想验证什么"。
 */
import { performance } from 'node:perf_hooks';
import { GatewayError } from '../util.mjs';
import { buildSessionId, buildUpstreamHeaders } from '../upstream.mjs';
import {
  buildChatRequestBody,
  executeChat,
  maskHeaders,
  toUpstreamPayload,
  UPSTREAM_PATHS,
} from './executor.mjs';

const round1 = (value) => Math.round(Number(value) * 10) / 10;

export class DebugRun {
  constructor({
    id, scenario, params, identity, model = null, endpointId = null,
    actor = null, stream = false, emit = null, store, config, registry, signal = null,
  }) {
    this.id = id;
    this.scenario = scenario;
    this.params = params;
    this.identity = identity;
    this.model = model;
    this.endpoint = null;
    this.endpointId = endpointId || null;
    this.actor = actor;
    this.stream = Boolean(stream);
    this.store = store;
    this.config = config;
    this.registry = registry;
    this.signal = signal;
    this.startedAt = performance.now();
    this.trace = [];
    this.calls = [];
    this.perf = null;
    this.output = null;
    this.raw = null;
    this._emit = emit;
    this.stage('run.start', {
      scenario: scenario.id,
      identity: identity.label,
      model: model ? model.id : null,
    });
  }

  /** 记录一个阶段（相对开始的毫秒数），同时推给前端 */
  stage(name, detail = undefined) {
    const entry = { at: round1(performance.now() - this.startedAt), name, detail: detail ?? null };
    this.trace.push(entry);
    this.emit('stage', entry);
    return entry;
  }

  note(message) {
    const entry = { at: round1(performance.now() - this.startedAt), name: 'note', detail: { message } };
    this.trace.push(entry);
    this.emit('note', { at: entry.at, message });
    return entry;
  }

  emit(type, payload) {
    if (typeof this._emit !== 'function') return;
    try {
      this._emit(type, payload);
    } catch {
      // 前端断开不应该影响调测本身
    }
  }

  /** 选择端点（真实路径：会写 last_used_at 并推进平滑加权轮询） */
  useEndpoint({ endpointId = null } = {}) {
    if (this.endpoint) return this.endpoint;
    if (!this.model) throw new GatewayError('model_required', '当前场景需要先选择模型', 400);
    const endpoint = this.store.pickEndpoint(this.model.id, {
      endpointId: endpointId || this.endpointId || null,
    });
    if (!endpoint) {
      throw new GatewayError(
        'no_endpoint_available',
        `模型 ${this.model.id} 没有可用的后端端点`,
        503,
        { hint: '检查端点是否启用、健康状态是否为 down' },
      );
    }
    this.endpoint = endpoint;
    this.stage('endpoint.selected', {
      endpointId: endpoint.id,
      protocol: endpoint.protocol,
      weight: endpoint.weight,
      health: endpoint.health,
      baseUrl: endpoint.baseUrl,
    });
    return endpoint;
  }

  /** 预演选择端点（不写库、不推进轮询状态） */
  previewEndpoint({ endpointId = null } = {}) {
    const endpoint = this.store.pickEndpoint(this.model.id, {
      dryRun: true,
      endpointId: endpointId || this.endpointId || null,
    });
    const candidates = this.store.listEndpoints({ modelId: this.model.id }).map((item) => ({
      id: item.id,
      protocol: item.protocol,
      weight: item.weight,
      health: item.health,
      enabled: item.enabled,
      serverId: item.serverId,
      baseUrl: item.baseUrl,
      lastError: item.lastError || null,
      selected: Boolean(endpoint && endpoint.id === item.id),
    }));
    if (endpoint) this.endpoint = endpoint;
    return { endpoint, candidates };
  }

  /**
   * 构造"如果现在发请求，会发到哪、发什么、带什么头"，但不真正发出去。
   * 用于分流预演：所有选择逻辑与真实路径同一套代码，只是不写库、不推进轮询。
   */
  previewRequest({ message, system = '', protocol = null, stream = false, maxTokens = 256 } = {}) {
    if (!this.model) throw new GatewayError('model_required', '当前场景需要先选择模型', 400);
    const { endpoint, candidates } = this.previewEndpoint();
    if (!endpoint) {
      throw new GatewayError('no_endpoint_available', `模型 ${this.model.id} 没有可用的后端端点`, 503);
    }
    const clientProtocol = protocol === 'anthropic' ? 'anthropic' : 'openai';
    const upstreamProtocol = endpoint.protocol === 'anthropic' ? 'anthropic' : 'openai';
    const clientBody = buildChatRequestBody({
      model: this.model,
      protocol: clientProtocol,
      message: message || '',
      system,
      stream,
      maxTokens,
      temperature: null,
      topP: null,
      stop: null,
      extraBody: null,
    });
    const payload = toUpstreamPayload(clientBody, {
      clientProtocol,
      upstreamProtocol,
      backendModel: this.model.backendModel,
    });
    if (stream) payload.stream = true;
    const sessionId = buildSessionId({
      headerValue: null,
      tenantId: this.identity.tenantId,
      userId: this.identity.userId,
      businessId: this.identity.businessId,
      modelId: this.model.id,
      messages: [{ role: 'user', content: message || '' }],
    });
    const headers = buildUpstreamHeaders({
      endpoint,
      apiKey: this.store.endpointApiKey(endpoint),
      protocol: upstreamProtocol,
      clientHeaders: {},
      sessionId,
      userAgent: this.config.upstream?.userAgent || 'ascend-smart-gateway/debug',
      sessionHeader: this.config.upstream?.sessionHeader || null,
    });
    return {
      endpoint,
      candidates,
      sessionId,
      protocol: { client: clientProtocol, upstream: upstreamProtocol },
      path: UPSTREAM_PATHS[upstreamProtocol],
      payload,
      headers: maskHeaders(headers),
      hasUpstreamKey: Boolean(this.store.endpointApiKey(endpoint)),
    };
  }

  /**
   * 发一次对话请求。
   * @param {object} options executeChat 的参数（message/stream/maxTokens/...）
   */
  async chat(options = {}) {
    if (!this.model) throw new GatewayError('model_required', '当前场景需要先选择模型', 400);
    const endpoint = this.useEndpoint({ endpointId: options.endpointId || null });
    const stream = options.stream === true;
    this.stage('upstream.request', {
      endpointId: endpoint.id,
      protocol: endpoint.protocol,
      stream,
      maxTokens: options.maxTokens ?? null,
    });
    const result = await executeChat({
      store: this.store,
      config: this.config,
      model: this.model,
      endpoint,
      sessionId: options.sessionId || null,
      protocol: options.protocol || this.model.protocol || endpoint.protocol,
      message: options.message,
      system: options.system || '',
      stream,
      maxTokens: options.maxTokens ?? 256,
      temperature: options.temperature ?? null,
      topP: options.topP ?? null,
      stop: options.stop ?? null,
      extraBody: options.extraBody ?? null,
      emit: (type, payload) => this.emit(type, payload),
      signal: this.signal,
      timeoutMs: this.config.debug?.timeoutMs ?? null,
      recordHealth: this.config.debug?.affectEndpointHealth !== false,
    });
    this.calls.push(result);
    this.perf = result.perf;
    this.output = {
      content: result.content,
      reasoning: result.reasoning,
      finishReason: result.finishReason,
      usage: result.usage,
      protocol: result.protocol,
    };
    this.raw = {
      request: result.request,
      response: result.response,
      events: result.events,
    };
    this.stage('upstream.response', {
      status: result.response.status,
      ttfbMs: result.perf.ttfbMs,
      ttftMs: result.perf.ttftMs,
      latencyMs: result.perf.latencyMs,
      outputTokens: result.perf.outputTokens,
    });
    return result;
  }

  /** 当前累计耗时 */
  elapsedMs() {
    return round1(performance.now() - this.startedAt);
  }
}
