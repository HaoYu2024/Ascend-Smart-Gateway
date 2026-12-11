/**
 * 场景：对话补全（最核心的一个）。
 *
 * 以模拟身份向指定模型发起真实对话，返回正文、用量、性能与逐阶段耗时。
 * 支持流式（页面逐字渲染）、重复采样（同一请求跑 N 次看抖动）。
 */
import { summarizeSamples, throughput } from '../stats.mjs';

const PROTOCOL_OPTIONS = [
  { value: 'auto', label: '跟随模型声明' },
  { value: 'openai', label: 'OpenAI 协议' },
  { value: 'anthropic', label: 'Anthropic 协议' },
];

export default {
  id: 'chat',
  group: '模型调测',
  title: '对话补全',
  description: '模拟任意租户/用户/业务，向选定的逻辑模型发一次真实请求，观察回答内容、Token 与首字时延。',
  icon: 'chat',
  resultKind: 'chat',
  supportsStream: true,
  requiresModel: true,
  params: [
    {
      name: 'prompt', label: '用户消息', type: 'textarea', required: true, rows: 4, full: true,
      default: '你好，请用一句话介绍你自己。',
      placeholder: '输入要发给模型的内容',
    },
    {
      name: 'system', label: 'System 提示（可选）', type: 'text', full: true, default: '',
      placeholder: '例如：你是一个严谨的金融风控助手',
    },
    { name: 'stream', label: '流式输出', type: 'boolean', default: true, hint: '流式才能测到真实的首字时延（TTFT）' },
    { name: 'maxTokens', label: 'max_tokens', type: 'number', default: 256, min: 1, max: 32768, step: 1 },
    { name: 'temperature', label: 'temperature（留空用默认）', type: 'number', default: null, min: 0, max: 2, step: 0.1 },
    { name: 'topP', label: 'top_p（留空用默认）', type: 'number', default: null, min: 0, max: 1, step: 0.05 },
    { name: 'repeat', label: '重复次数', type: 'number', default: 1, min: 1, max: 10, step: 1, hint: '>1 时串行执行，给出均值与分位' },
    { name: 'protocol', label: '调测协议', type: 'select', options: PROTOCOL_OPTIONS, default: 'auto' },
  ],
  notes: [
    '请求与业务流量走同一套上游能力（端点选择、协议转换、超时与取消），但不会写入请求流水与聚合表。',
    '端点健康度默认会随调测结果更新（debug.affect_endpoint_health），因此失败一次可能让端点进入 degraded。',
  ],
  async run(ctx) {
    const p = ctx.params;
    const protocol = p.protocol === 'auto' ? (ctx.model.protocol || 'openai') : p.protocol;
    const repeat = Math.max(1, Math.min(10, Number(p.repeat) || 1));
    const samples = [];
    for (let index = 0; index < repeat; index += 1) {
      if (repeat > 1) ctx.stage('repeat.start', { index: index + 1, total: repeat });
      const result = await ctx.chat({
        message: p.prompt,
        system: p.system || '',
        stream: p.stream === true,
        maxTokens: p.maxTokens,
        temperature: p.temperature ?? null,
        topP: p.topP ?? null,
        protocol,
      });
      samples.push({
        index: index + 1,
        ok: true,
        content: result.content,
        finishReason: result.finishReason,
        usage: result.usage,
        perf: result.perf,
        protocol: result.protocol,
      });
    }
    const last = samples[samples.length - 1];
    const aggregated = repeat > 1
      ? {
        ...summarizeSamples(samples.map((sample) => ({ ok: sample.ok, perf: sample.perf }))),
        ...throughput({
          wallMs: samples.reduce((sum, sample) => sum + (sample.perf.latencyMs || 0), 0),
          requests: repeat,
          outputTokens: samples.reduce((sum, sample) => sum + (sample.perf.outputTokens || 0), 0),
        }),
      }
      : null;
    return {
      output: {
        content: last.content,
        reasoning: last.reasoning,
        finishReason: last.finishReason,
        usage: last.usage,
        protocol: last.protocol,
        samples: repeat > 1
          ? samples.map((sample) => ({
            index: sample.index,
            perf: sample.perf,
            usage: sample.usage,
            finishReason: sample.finishReason,
            content: typeof sample.content === 'string' && sample.content.length > 2000
              ? `${sample.content.slice(0, 2000)}…`
              : sample.content,
          }))
          : null,
        aggregated,
      },
      perf: last.perf,
      protocol: last.protocol,
    };
  },
};
