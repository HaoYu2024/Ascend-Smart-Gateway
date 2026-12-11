/**
 * 场景：端点连通性探测。
 *
 * 先用 /models 探活（与「模型与服务」页的测试按钮同一套逻辑），
 * 可选地再真的发一次最小对话，拿到"从网关到首个 token"的端到端首字时延。
 *
 * 调测时最常见的两个问题——"端点地址对不对"和"为什么首字这么慢"——在这里分开回答。
 */
export default {
  id: 'endpoint-probe',
  group: '连通性',
  title: '端点探测',
  description: '探测模型端点的连通性与延迟，可选发一次最小对话测真实首字时延。',
  icon: 'status',
  resultKind: 'probe',
  supportsStream: false,
  requiresModel: true,
  params: [
    { name: 'endpointId', label: '指定端点（留空=全部）', type: 'endpoint', default: '' },
    { name: 'chatPing', label: '发一次最小对话', type: 'boolean', default: false },
    {
      name: 'prompt', label: '探测用消息', type: 'text', full: true, default: 'ping',
      hint: '只在「发一次最小对话」开启时使用',
    },
    { name: 'timeoutMs', label: '超时（毫秒）', type: 'number', default: 15000, min: 500, max: 120000, step: 500 },
    { name: 'maxTokens', label: 'max_tokens', type: 'number', default: 16, min: 1, max: 1024, step: 1 },
  ],
  notes: [
    '探活用的是上游 /models 接口，与「模型与服务」页的「测试」按钮完全一致。',
    '探活失败会把端点健康度记为 degraded / down；如需只观察不改状态，请关闭 debug.affect_endpoint_health。',
  ],
  async run(ctx) {
    const p = ctx.params;
    const model = ctx.model;
    const endpoints = model.endpoints.filter((endpoint) => !p.endpointId || endpoint.id === p.endpointId);
    if (endpoints.length === 0) {
      throw new Error(`模型 ${model.id} 下没有端点${p.endpointId ? `：${p.endpointId}` : ''}`);
    }
    const probes = [];
    for (const endpoint of endpoints) {
      ctx.stage('probe.start', { endpointId: endpoint.id, baseUrl: endpoint.baseUrl });
      const startedAt = performance.now();
      let result;
      try {
        result = await ctx.registry.probeEndpoint(endpoint.id, {
          timeoutMs: p.timeoutMs,
          // 调测可以选择"只看不断言"：不写端点健康度
          recordResult: ctx.config.debug?.affectEndpointHealth !== false,
        });
      } catch (e) {
        result = {
          endpointId: endpoint.id, ok: false, status: 0,
          latencyMs: Math.round(performance.now() - startedAt), error: e.message,
        };
      }
      probes.push({
        endpointId: endpoint.id,
        baseUrl: endpoint.baseUrl,
        protocol: endpoint.protocol,
        weight: endpoint.weight,
        healthBefore: endpoint.health,
        enabled: endpoint.enabled,
        ok: result.ok === true,
        status: result.status ?? 0,
        latencyMs: result.latencyMs ?? Math.round(performance.now() - startedAt),
        error: result.error || null,
      });
      ctx.stage('probe.done', { endpointId: endpoint.id, ok: result.ok === true, latencyMs: result.latencyMs });
    }

    let ping = null;
    if (p.chatPing === true) {
      const target = p.endpointId || probes.find((probe) => probe.ok)?.endpointId || probes[0].endpointId;
      try {
        const result = await ctx.chat({
          message: p.prompt || 'ping',
          stream: false,
          maxTokens: p.maxTokens,
          endpointId: target,
        });
        ping = {
          endpointId: target,
          ok: true,
          content: result.content,
          ttfbMs: result.perf.ttfbMs,
          ttftMs: null,
          latencyMs: result.perf.latencyMs,
          outputTokens: result.perf.outputTokens,
        };
      } catch (e) {
        ping = { endpointId: target, ok: false, error: { code: e.code || 'debug_failed', message: e.message } };
      }
    }

    const okCount = probes.filter((probe) => probe.ok).length;
    const latencies = probes.filter((probe) => probe.ok).map((probe) => probe.latencyMs);
    return {
      output: {
        content: ping?.content || null,
        probes,
        ping,
        aggregate: {
          endpoints: probes.length,
          reachable: okCount,
          unreachable: probes.length - okCount,
          avgLatencyMs: latencies.length
            ? Math.round((latencies.reduce((sum, value) => sum + value, 0) / latencies.length) * 10) / 10
            : null,
          maxLatencyMs: latencies.length ? Math.max(...latencies) : null,
        },
      },
      perf: {
        ttfbMs: ping?.ttfbMs ?? null,
        ttftMs: null,
        latencyMs: ping?.latencyMs ?? ctx.elapsedMs(),
        generationMs: null,
        inputTokens: null,
        outputTokens: ping?.outputTokens ?? null,
        tokensPerSecond: null,
        usageSource: 'not_applicable',
        stream: false,
      },
      summary: {
        endpoints: probes.length,
        reachable: okCount,
        pinged: Boolean(ping),
      },
    };
  },
};
