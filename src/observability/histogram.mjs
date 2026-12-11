/**
 * 延迟直方图：用于在聚合表里保存分布，而不是只存平均值。
 *
 * 为什么不直接存原始样本：小时级聚合会跨维度（租户/用户/模型/服务器）合并，
 * 只有直方图能在合并后仍然算出 p50/p95；平均值会掩盖长尾。
 *
 * 桶为固定的毫秒上界（近似 Fibonacci 增长），JSON 数组只存每桶计数：
 *   [b0, b1, ..., bN] 第 i 个桶表示 (upper[i-1], upper[i]] 区间内的样本数。
 */

/** 桶结构版本：变更桶边界会使历史聚合失去可比性，需要重算 */
export const HISTOGRAM_VERSION = 2;

/** 1ms 起按 1.25 倍递增到 2000s，兼顾低时延与长尾的分辨率 */
export const LATENCY_BUCKETS_MS = (() => {
  const out = [];
  let value = 1;
  while (value <= 2_000_000) {
    const bucket = Math.round(value);
    if (out[out.length - 1] !== bucket) out.push(bucket);
    value *= 1.25;
  }
  return out;
})();

/** 找到 value 所属桶下标；超过最大桶归入最后一桶 */
export function bucketIndex(value) {
  const v = Number(value);
  if (!Number.isFinite(v) || v < 0) return -1;
  for (let i = 0; i < LATENCY_BUCKETS_MS.length; i += 1) {
    if (v <= LATENCY_BUCKETS_MS[i]) return i;
  }
  return LATENCY_BUCKETS_MS.length - 1;
}

export function emptyHistogram() {
  return new Array(LATENCY_BUCKETS_MS.length).fill(0);
}

/** 往直方图数组里加一个样本（就地修改并返回） */
export function addSample(hist, value) {
  const idx = bucketIndex(value);
  if (idx < 0) return hist;
  hist[idx] += 1;
  return hist;
}

export function parseHistogram(json, fallback = null) {
  if (!json) return fallback || emptyHistogram();
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr)) return fallback || emptyHistogram();
    const out = emptyHistogram();
    for (let i = 0; i < out.length; i += 1) out[i] = Number(arr[i]) || 0;
    return out;
  } catch {
    return fallback || emptyHistogram();
  }
}

export function serializeHistogram(hist) {
  const arr = Array.isArray(hist) ? hist : emptyHistogram();
  return JSON.stringify(arr.map((n) => Number(n) || 0));
}

export function mergeHistogram(a, b) {
  const out = emptyHistogram();
  for (let i = 0; i < out.length; i += 1) out[i] = (a?.[i] || 0) + (b?.[i] || 0);
  return out;
}

export function histogramCount(hist) {
  return (hist || []).reduce((sum, n) => sum + (Number(n) || 0), 0);
}

/**
 * 分位数：按桶上界返回（保守估计，落在桶内时取上界）。
 * 对 SLA 判断而言，宁可略高估也不低估。
 */
export function histogramQuantile(hist, q) {
  const total = histogramCount(hist);
  if (total === 0) return null;
  const target = Math.min(1, Math.max(0, Number(q) || 0)) * total;
  let seen = 0;
  for (let i = 0; i < hist.length; i += 1) {
    seen += Number(hist[i]) || 0;
    if (seen >= target) return LATENCY_BUCKETS_MS[i];
  }
  return LATENCY_BUCKETS_MS[LATENCY_BUCKETS_MS.length - 1];
}

/** 从一组原始样本直接构造直方图（测试与小批量用） */
export function histogramFromSamples(values) {
  const hist = emptyHistogram();
  for (const v of values || []) addSample(hist, v);
  return hist;
}
