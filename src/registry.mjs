/**
 * 模型注册表与服务发现。
 *
 * V0.1 只做静态路由：业务请求逻辑模型 ID，网关按注册表选择后端端点。
 * 后续 V0.3 由 MindIE Motor 负责实例级调度，网关只决定"用哪个模型"。
 */
import { GatewayError, isoNow } from './util.mjs';
import { buildUpstreamHeaders } from './upstream.mjs';

export class Registry {
  constructor({ store, config }) {
    this.store = store;
    this.config = config;
  }

  resolveModelOrThrow(requested) {
    if (requested === undefined || requested === null || String(requested).trim() === '') {
      throw new GatewayError('model_required', '请求缺少 model 字段', 400);
    }
    const model = this.store.resolveModel(String(requested));
    if (!model) {
      throw new GatewayError('model_not_found', `模型未注册: ${requested}`, 404, {
        hint: '请先在「模型与服务」中注册逻辑模型，或使用 /v1/models 查看可用列表',
      });
    }
    if (!model.enabled) {
      throw new GatewayError('model_disabled', `模型已停用: ${model.id}`, 403);
    }
    return model;
  }

  pickEndpointOrThrow(model) {
    const endpoint = this.store.pickEndpoint(model.id);
    if (!endpoint) {
      throw new GatewayError('no_endpoint_available', `模型 ${model.id} 没有可用的后端端点`, 503, {
        hint: '检查端点是否启用，或端点健康状态是否为 down',
      });
    }
    return endpoint;
  }

  /** OpenAI 风格模型列表（按密钥权限过滤） */
  publicModelsOpenAI(auth = null) {
    return {
      object: 'list',
      data: this.visibleModels(auth).map((model) => ({
        id: model.id,
        object: 'model',
        created: Math.floor(Date.parse(model.createdAt || isoNow()) / 1000) || 0,
        owned_by: model.engine || 'smart-gate',
        permission: [],
        root: model.id,
        parent: null,
      })),
    };
  }

  /** Anthropic 风格模型列表（按密钥权限过滤） */
  publicModelsAnthropic(auth = null) {
    const data = this.visibleModels(auth).map((model) => ({
      type: 'model',
      id: model.id,
      display_name: model.description || model.id,
      created_at: model.createdAt || isoNow(),
    }));
    return {
      data,
      has_more: false,
      first_id: data[0]?.id ?? null,
      last_id: data[data.length - 1]?.id ?? null,
    };
  }

  visibleModels(auth) {
    const models = this.store.listModels({ enabledOnly: true });
    if (!auth) return models;
    return models.filter((model) => this.store.canAccessModel(auth, model));
  }

  /** 主动探测端点连通性（管理端"测试"按钮 / 定时任务） */
  async probeEndpoint(endpointId, { timeoutMs = 12_000 } = {}) {
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint) throw new GatewayError('endpoint_not_found', `端点不存在: ${endpointId}`, 404);
    const apiKey = this.store.endpointApiKey(endpoint);
    const headers = buildUpstreamHeaders({
      endpoint,
      apiKey,
      protocol: endpoint.protocol,
      clientHeaders: {},
      sessionId: null,
      userAgent: this.config.upstream.userAgent,
      sessionHeader: null,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    try {
      const response = await fetch(`${endpoint.baseUrl}/models`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      const latencyMs = Date.now() - startedAt;
      const ok = response.ok;
      if (ok) {
        this.store.recordEndpointResult(endpoint.id, { ok: true });
      } else {
        this.store.recordEndpointResult(endpoint.id, { ok: false, error: `HTTP ${response.status}` });
      }
      return { endpointId: endpoint.id, ok, status: response.status, latencyMs };
    } catch (e) {
      this.store.recordEndpointResult(endpoint.id, { ok: false, error: e.message });
      return { endpointId: endpoint.id, ok: false, status: 0, latencyMs: Date.now() - startedAt, error: e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async probeAll() {
    const results = [];
    for (const endpoint of this.store.listEndpoints()) {
      if (!endpoint.enabled) continue;
      results.push(await this.probeEndpoint(endpoint.id));
    }
    return results;
  }
}
