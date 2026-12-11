/**
 * 场景：Batch 聚合预演。
 *
 * 未来网关要做"业务自动 Batch 聚合"（把同一业务窗口内的请求合并成一批送给推理引擎）。
 * 在真正实现之前，先用这个场景把"批"的形态、收益与代价量出来：
 *   * 一批 N 条并发发出去，墙钟总耗时是多少？吞吐（req/s、token/s）比单发高多少？
 *   * 每条的 TTFT / 端到端时延分布如何？批越大尾部时延是否越差？
 *   * 窗口 windowMs 内到达的请求能被聚成多大的批？
 *
 * 因此它同时是可用的压测工具与未来 Batch 调度的验证床。
 */
import { summarizeSamples, throughput } from '../stats.mjs';
import { GatewayError } from '../../util.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export default {
  id: 'batch',
  group: '路由与聚合',
  title: 'Batch 聚合预演',
  description: '按批大小与聚合窗口并发发送 N 条请求，统计吞吐与分位时延，用于验证自动 Batch 聚合的收益。',
  icon: 'layers',
  resultKind: 'batch',
  supportsStream: false,
  requiresModel: true,
  params: [
    {
      name: 'prompt', label: '请求内容', type: 'textarea', required: true, rows: 2, full: true,
      default: '用一句话回答：今天适合做压测吗？',
    },
    { name: 'count', label: '请求总数', type: 'number', default: 4, min: 2, max: 32, step: 1 },
    { name: 'batchSize', label: '每批并发数', type: 'number', default: 4, min: 1, max: 16, step: 1 },
    { name: 'windowMs', label: '聚合窗口（毫秒）', type: 'number', default: 50, min: 0, max: 5000, step: 10, hint: '批与批之间的等待，用来模拟聚合窗口' },
    { name: 'maxTokens', label: 'max_tokens', type: 'number', default: 64, min: 1, max: 4096, step: 1 },
    { name: 'stream', label: '流式', type: 'boolean', default: false, hint: '流式时并发会共享同一个输出通道，建议关闭' },
  ],
  notes: [
    '所有请求共用当前选定的模型与端点：这是"同模型批聚合"的场景，不是跨模型负载均衡。',
    '请求总数受 debug.max_batch_size 限制（默认 8）；并发数受 debug.max_concurrency 限制。',
  ],
  async run(ctx) {
    const p = ctx.params;
    const count = Math.max(2, Math.min(64, Number(p.count) || 2));
    const batchSize = Math.max(1, Math.min(32, Number(p.batchSize) || 1));
    const windowMs = Math.max(0, Number(p.windowMs) || 0);
    const maxCount = ctx.config.debug?.maxBatchSize ?? 8;
    const maxConcurrency = ctx.config.debug?.maxConcurrency ?? 4;
    if (count > maxCount) {
      throw new GatewayError(
        'batch_too_large',
        `请求总数 ${count} 超过配置上限 debug.max_batch_size=${maxCount}`,
        400,
        { limit: maxCount },
      );
    }
    if (batchSize > maxConcurrency) {
      ctx.note(`每批并发 ${batchSize} 超过 debug.max_concurrency=${maxConcurrency}，实际由上游与网关共同决定`);
    }

    const batches = chunk(Array.from({ length: count }, (_, index) => index), batchSize);
    const startedAt = performance.now();
    const samples = [];
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      if (batchIndex > 0 && windowMs > 0) await sleep(windowMs);
      const batch = batches[batchIndex];
      ctx.stage('batch.start', { index: batchIndex + 1, size: batch.length, at: Math.round(performance.now() - startedAt) });
      const results = await Promise.all(batch.map(async (slot) => {
        try {
          const result = await ctx.chat({
            message: `${p.prompt}`,
            stream: p.stream === true,
            maxTokens: p.maxTokens,
          });
          return {
            slot,
            ok: true,
            content: result.content,
            usage: result.usage,
            perf: result.perf,
          };
        } catch (e) {
          return {
            slot,
            ok: false,
            error: { code: e.code || 'debug_failed', message: e.message },
            perf: null,
          };
        }
      }));
      samples.push(...results);
      ctx.stage('batch.done', {
        index: batchIndex + 1,
        ok: results.filter((item) => item.ok).length,
        failed: results.filter((item) => !item.ok).length,
      });
    }
    const wallMs = performance.now() - startedAt;
    const aggregate = {
      ...summarizeSamples(samples.map((sample) => ({ ok: sample.ok, perf: sample.perf }))),
      ...throughput({
        wallMs,
        requests: samples.length,
        outputTokens: samples.reduce((sum, sample) => sum + (sample.perf?.outputTokens || 0), 0),
      }),
      batches: batches.length,
      batchSize,
      windowMs,
      effectiveBatchSize: batches.length > 0 ? Math.round((samples.length / batches.length) * 100) / 100 : 0,
      inputMode: 'gateway-fanout',
      note: '这是"网关并发扇出"的实测值；真正实现批调度后，应以引擎侧 batch 指标为准。',
    };
    const okPerf = samples.filter((sample) => sample.ok && sample.perf).map((sample) => sample.perf);
    return {
      output: {
        content: samples.find((sample) => sample.ok)?.content || null,
        aggregate,
        samples: samples.slice(0, 24).map((sample) => ({
          slot: sample.slot,
          ok: sample.ok,
          error: sample.error || null,
          ttftMs: sample.perf?.ttftMs ?? null,
          latencyMs: sample.perf?.latencyMs ?? null,
          outputTokens: sample.perf?.outputTokens ?? null,
          tokensPerSecond: sample.perf?.tokensPerSecond ?? null,
        })),
        failures: samples.filter((sample) => !sample.ok).map((sample) => sample.error),
      },
      perf: okPerf[0] || {
        ttfbMs: null, ttftMs: null, latencyMs: Math.round(wallMs * 10) / 10,
        generationMs: null, inputTokens: null, outputTokens: aggregate.outputTokens.total,
        tokensPerSecond: aggregate.tokensPerSecond.avg, usageSource: 'mixed', stream: false,
      },
      summary: {
        requests: aggregate.requests,
        successRate: aggregate.successRate,
        wallMs: aggregate.wallMs,
        requestsPerSecond: aggregate.requestsPerSecond,
        ttftP95Ms: aggregate.ttft.p95,
        latencyP95Ms: aggregate.latency.p95,
      },
    };
  },
};
