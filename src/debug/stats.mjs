/**
 * 调测统计小工具：分位值、性能摘要、批量聚合。
 *
 * 只做"足够用"的统计：调测关心的是"这次快不快、和上一次比差在哪"，
 * 不是严格的统计学显著性。所有函数对 null/undefined 宽容，绝不把缺失值当 0。
 */

/** 线性插值分位值；空集合返回 null */
export function percentile(values, p) {
  const list = (values || [])
    .filter((value) => value !== null && value !== undefined && Number.isFinite(Number(value)))
    .map(Number)
    .sort((a, b) => a - b);
  if (list.length === 0) return null;
  const rank = Math.min(1, Math.max(0, Number(p) || 0)) * (list.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;
  return Math.round((list[low] * (1 - weight) + list[high] * weight) * 100) / 100;
}

export function average(values) {
  const list = (values || []).filter((value) => value !== null && value !== undefined && Number.isFinite(Number(value)));
  if (list.length === 0) return null;
  return Math.round((list.reduce((sum, value) => sum + Number(value), 0) / list.length) * 100) / 100;
}

function metricBlock(values) {
  return {
    avg: average(values),
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    min: percentile(values, 0),
    max: percentile(values, 1),
  };
}

/**
 * 把多次调测的 perf 汇总成一份报告。
 * @param {Array<{ok: boolean, perf: object|null}>} samples
 */
export function summarizeSamples(samples) {
  const list = Array.isArray(samples) ? samples : [];
  const okList = list.filter((sample) => sample && sample.ok !== false && sample.perf);
  const perf = okList.map((sample) => sample.perf);
  const ttft = perf.map((item) => item.ttftMs);
  const latency = perf.map((item) => item.latencyMs);
  const tps = perf.map((item) => item.tokensPerSecond);
  const outputTokens = perf.map((item) => item.outputTokens);
  const totalOutput = outputTokens.reduce((sum, value) => sum + (Number(value) || 0), 0);
  return {
    requests: list.length,
    successes: okList.length,
    failures: list.length - okList.length,
    successRate: list.length > 0 ? okList.length / list.length : null,
    ttft: metricBlock(ttft),
    latency: metricBlock(latency),
    tokensPerSecond: metricBlock(tps),
    outputTokens: {
      total: totalOutput,
      avg: average(outputTokens),
    },
  };
}

/** 汇总一次"批"的墙钟吞吐 */
export function throughput({ wallMs, requests, outputTokens }) {
  const seconds = Math.max(0.001, Number(wallMs) / 1000);
  return {
    wallMs: Math.round(Number(wallMs) * 10) / 10,
    requestsPerSecond: Math.round((Number(requests) / seconds) * 100) / 100,
    tokensPerSecond: Number(outputTokens) > 0
      ? Math.round((Number(outputTokens) / seconds) * 100) / 100
      : null,
  };
}
