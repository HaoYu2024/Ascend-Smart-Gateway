/**
 * 场景：分流预演（dry-run）。
 *
 * 回答三个问题，且**不发任何上游请求**：
 *   1. 以这个身份请求这个模型，网关会命中哪个端点？为什么是它？
 *   2. 会话标识（session id）会算成什么？未来做会话亲和 / 前缀缓存要靠它。
 *   3. 真正发出去的上游请求长什么样（路径、头、body）？
 *
 * 这是"业务分流"类功能的预演骨架：等分流策略上线后，只会多出"策略判定"这一段，
 * 页面与接口不需要改。
 */
const PROTOCOL_OPTIONS = [
  { value: 'auto', label: '跟随模型声明' },
  { value: 'openai', label: 'OpenAI 协议' },
  { value: 'anthropic', label: 'Anthropic 协议' },
];

export default {
  id: 'route-preview',
  group: '路由与聚合',
  title: '分流预演',
  description: '不调用模型，只做一次路由判定：命中哪个端点、会话 ID、上游请求体与请求头。',
  icon: 'link',
  resultKind: 'route',
  supportsStream: false,
  requiresModel: true,
  params: [
    {
      name: 'prompt', label: '模拟的请求内容', type: 'textarea', required: true, rows: 3, full: true,
      default: '帮我判断这笔交易是否存在异常。',
      hint: '只用于推导 session id 与请求体，不会真的发出去',
    },
    { name: 'stream', label: '按流式请求预演', type: 'boolean', default: false },
    { name: 'maxTokens', label: 'max_tokens', type: 'number', default: 256, min: 1, max: 32768, step: 1 },
    { name: 'protocol', label: '模拟的客户端协议', type: 'select', options: PROTOCOL_OPTIONS, default: 'auto' },
  ],
  notes: [
    '预演不会推进平滑加权轮询状态，也不会更新 last_used_at；连续预演结果保持稳定。',
    '端点顺序、权重、健康状态都是真实值：health=down 的端点不会被选中。',
  ],
  async run(ctx) {
    const p = ctx.params;
    const protocol = p.protocol === 'auto' ? (ctx.model.protocol || 'openai') : p.protocol;
    const preview = ctx.previewRequest({
      message: p.prompt,
      protocol,
      stream: p.stream === true,
      maxTokens: p.maxTokens,
    });
    ctx.stage('route.decided', {
      endpointId: preview.endpoint.id,
      candidates: preview.candidates.length,
      protocol: preview.protocol,
    });
    const visibleModels = ctx.store.listModels({ enabledOnly: true })
      .filter((model) => ctx.store.canAccessModel(ctx.identity.auth, model))
      .map((model) => model.id);
    const enabledCandidates = preview.candidates.filter((item) => item.enabled && item.health !== 'down');
    const output = {
      decision: {
        modelId: ctx.model.id,
        backendModel: ctx.model.backendModel,
        endpointId: preview.endpoint.id,
        endpointBaseUrl: preview.endpoint.baseUrl,
        upstreamProtocol: preview.protocol.upstream,
        clientProtocol: preview.protocol.client,
        reason: enabledCandidates.length <= 1
          ? '该模型只有 1 个可用端点，直接命中'
          : `平滑加权轮询：候选 ${enabledCandidates.length} 个，本次命中权重最高的下一个端点`,
        sessionId: preview.sessionId,
        hasUpstreamKey: preview.hasUpstreamKey,
      },
      candidates: preview.candidates,
      request: {
        method: 'POST',
        url: `${preview.endpoint.baseUrl}${preview.path}`,
        headers: preview.headers,
        body: preview.payload,
      },
      visibility: {
        modelsVisibleToIdentity: visibleModels,
        modelCount: visibleModels.length,
        note: visibleModels.includes(ctx.model.id)
          ? '当前身份对此模型有调用权限'
          : '注意：当前身份无权调用该模型（真实请求会被 403 拒绝）',
      },
    };
    const perf = {
      ttfbMs: null,
      ttftMs: null,
      latencyMs: ctx.elapsedMs(),
      generationMs: null,
      inputTokens: null,
      outputTokens: null,
      tokensPerSecond: null,
      usageSource: 'not_applicable',
      stream: false,
      note: '预演未发起上游请求，时延仅表示路由判定耗时',
    };
    return {
      output,
      perf,
      protocol: preview.protocol,
      summary: {
        endpointId: preview.endpoint.id,
        sessionId: preview.sessionId,
        candidates: preview.candidates.length,
      },
    };
  },
};
