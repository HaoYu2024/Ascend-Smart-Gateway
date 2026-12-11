/**
 * 场景：协议转换调测。
 *
 * 网关最容易出问题的不是转发，而是**双向协议转换**：
 * OpenAI 客户端打 Anthropic 上游、Anthropic 客户端打 OpenAI 上游，
 * 流式与非流式各一套。这个场景把转换结果原样摊开，并且可以选择真的打一次上游验证。
 */
const DIRECTIONS = [
  { value: 'openai->anthropic', label: 'OpenAI 请求 → Anthropic 上游' },
  { value: 'anthropic->openai', label: 'Anthropic 请求 → OpenAI 上游' },
];

export default {
  id: 'protocol-convert',
  group: '模型调测',
  title: '协议转换',
  description: '查看双向协议的请求转换结果；开启"真实调用"后还会验证响应转换与流式事件。',
  icon: 'layers',
  resultKind: 'convert',
  supportsStream: true,
  requiresModel: true,
  params: [
    { name: 'direction', label: '转换方向', type: 'select', options: DIRECTIONS, default: 'openai->anthropic' },
    {
      name: 'prompt', label: '用户消息', type: 'textarea', required: true, rows: 3, full: true,
      default: '用一句话说明什么是请求级计量。',
    },
    { name: 'system', label: 'System 提示（可选）', type: 'text', full: true, default: '' },
    { name: 'send', label: '真实调用上游', type: 'boolean', default: false, hint: '关闭时只做纯函数转换，不产生任何上游流量' },
    { name: 'stream', label: '流式（真实调用时生效）', type: 'boolean', default: true },
    { name: 'maxTokens', label: 'max_tokens', type: 'number', default: 256, min: 1, max: 32768, step: 1 },
  ],
  notes: [
    '转换函数是网关业务路径上的同一份代码（src/protocol/convert.mjs），不是复制品。',
    '关闭「真实调用上游」时不会检查端点可用性，适合在没有推理服务时验证协议细节。',
  ],
  async run(ctx) {
    const p = ctx.params;
    const [from, to] = String(p.direction).split('->');
    // 延迟引入，避免与 executor 形成循环依赖
    const { anthropicRequestToOpenAI, openaiRequestToAnthropic } = await import('../../protocol/convert.mjs');
    const base = from === 'anthropic'
      ? {
        model: ctx.model.backendModel,
        max_tokens: p.maxTokens,
        messages: [{ role: 'user', content: p.prompt }],
        ...(p.system ? { system: p.system } : {}),
        ...(p.stream ? { stream: true } : {}),
      }
      : {
        model: ctx.model.backendModel,
        max_tokens: p.maxTokens,
        messages: [
          ...(p.system ? [{ role: 'system', content: p.system }] : []),
          { role: 'user', content: p.prompt },
        ],
        ...(p.stream ? { stream: true } : {}),
      };
    const converted = from === 'anthropic'
      ? anthropicRequestToOpenAI(base, { backendModel: ctx.model.backendModel })
      : openaiRequestToAnthropic(base, { backendModel: ctx.model.backendModel });
    ctx.stage('convert.request', { from, to });
    const output = {
      direction: { from, to },
      request: { source: base, converted },
      response: null,
      content: null,
      usage: null,
    };
    let perf = {
      ttfbMs: null,
      ttftMs: null,
      latencyMs: ctx.elapsedMs(),
      generationMs: null,
      inputTokens: null,
      outputTokens: null,
      tokensPerSecond: null,
      usageSource: 'not_applicable',
      stream: false,
      note: '纯转换，未发起上游请求',
    };
    let protocol = { client: from, upstream: to };
    if (p.send === true) {
      // 以目标协议作为"调测侧协议"发起：执行器会把它转成端点实际协议（此处通常相同）
      const result = await ctx.chat({
        message: p.prompt,
        system: p.system || '',
        protocol: to,
        stream: p.stream === true,
        maxTokens: p.maxTokens,
      });
      output.content = result.content;
      output.usage = result.usage;
      output.response = {
        protocol: result.protocol,
        finishReason: result.finishReason,
        rawShape: result.response.body || null,
      };
      perf = result.perf;
      protocol = result.protocol;
      ctx.stage('convert.response', { usageSource: result.perf.usageSource });
    }
    return {
      output,
      perf,
      protocol,
      summary: {
        direction: `${from} → ${to}`,
        sent: p.send === true,
        stream: p.stream === true && p.send === true,
      },
    };
  },
};
