/**
 * Prometheus 文本格式解析与直方图分位提取。
 * 目标：从 vLLM-Ascend / MindIE 的 /metrics 里拿到
 *   首字延迟（TTFT）、字间延迟（ITL/TPOT）、排队与 KV Cache 使用率。
 */

const SAMPLE_RE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*$/;

export function parseSamples(text) {
  const out = [];
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = SAMPLE_RE.exec(line);
    if (!m) continue;
    const labels = {};
    if (m[2]) {
      for (const part of m[2].slice(1, -1).split(',')) {
        const idx = part.indexOf('=');
        if (idx < 0) continue;
        const key = part.slice(0, idx).trim();
        const value = part.slice(idx + 1).trim().replace(/^"|"$/g, '');
        if (key) labels[key] = value;
      }
    }
    out.push({ name: m[1], labels, value: Number(m[3]) });
  }
  return out;
}

/** 取某个指标的第一个 gauge 值（可传多个候选名） */
export function gaugeValue(samples, names) {
  for (const name of Array.isArray(names) ? names : [names]) {
    const found = samples.find((s) => s.name === name);
    if (found && Number.isFinite(found.value)) return found.value;
  }
  return null;
}

/** 取带标签的 gauge（如 vllm:num_requests_running{model_name="x"}） */
export function labelledGauge(samples, names) {
  for (const name of Array.isArray(names) ? names : [names]) {
    const rows = samples.filter((s) => s.name === name && Number.isFinite(s.value));
    if (rows.length > 0) return rows.reduce((sum, r) => sum + r.value, 0);
  }
  return null;
}

/**
 * 从 _bucket 序列计算分位（Prometheus histogram 是累积计数）。
 * @returns {number|null} 毫秒；找不到返回 null
 */
export function histogramQuantileMs(samples, baseName, q) {
  const buckets = samples
    .filter((s) => s.name === `${baseName}_bucket` && s.labels.le != null)
    .map((s) => ({
      le: s.labels.le === '+Inf' ? Infinity : Number(s.labels.le),
      count: s.value,
    }))
    .filter((b) => Number.isFinite(b.le) || b.le === Infinity)
    .sort((a, b) => a.le - b.le);
  if (buckets.length === 0) return null;
  const total = buckets[buckets.length - 1].count;
  if (!(total > 0)) return null;
  const target = Math.min(1, Math.max(0, Number(q) || 0)) * total;
  let lastFinite = null;
  for (const bucket of buckets) {
    if (bucket.le === Infinity) {
      // 分位落在 +Inf 桶：返回最高有限桶作为保守下界，而不是 null
      return lastFinite == null ? null : Math.round(lastFinite * 1000 * 100) / 100;
    }
    if (bucket.count >= target) {
      return Math.round(bucket.le * 1000 * 100) / 100;
    }
    lastFinite = bucket.le;
  }
  return lastFinite == null ? null : Math.round(lastFinite * 1000 * 100) / 100;
}

/** 直方图平均值（sum/count），毫秒 */
export function histogramMeanMs(samples, baseName) {
  const sum = samples.find((s) => s.name === `${baseName}_sum`)?.value;
  const count = samples.find((s) => s.name === `${baseName}_count`)?.value;
  if (!Number.isFinite(sum) || !Number.isFinite(count) || count <= 0) return null;
  return Math.round((sum / count) * 1000 * 100) / 100;
}

/**
 * 归一化为网关关心的引擎指标。不同版本指标名不完全一致，这里做常见别名映射。
 */
export function extractEngineMetrics(samples) {
  const ttftNames = ['vllm:time_to_first_token_seconds', 'vllm:time_to_first_token_seconds_histogram'];
  let ttftP50 = null;
  let ttftP95 = null;
  for (const name of ttftNames) {
    ttftP50 = ttftP50 ?? histogramQuantileMs(samples, name, 0.5);
    ttftP95 = ttftP95 ?? histogramQuantileMs(samples, name, 0.95);
  }

  const itlNames = [
    'vllm:inter_token_latency_seconds',
    'vllm:time_per_output_token_seconds',
    'vllm:inter_token_latency_seconds_histogram',
  ];
  let itlP50 = null;
  let itlP95 = null;
  for (const name of itlNames) {
    itlP50 = itlP50 ?? histogramQuantileMs(samples, name, 0.5);
    itlP95 = itlP95 ?? histogramQuantileMs(samples, name, 0.95);
  }

  const running = labelledGauge(samples, ['vllm:num_requests_running', 'mindie:num_requests_running']);
  const waiting = labelledGauge(samples, ['vllm:num_requests_waiting', 'mindie:num_requests_waiting']);
  const prefill = labelledGauge(samples, ['vllm:num_requests_prefill', 'mindie:num_requests_prefill']);
  const decode = labelledGauge(samples, ['vllm:num_requests_decode', 'mindie:num_requests_decode']);
  const kvRaw = gaugeValue(samples, ['vllm:kv_cache_usage_perc', 'vllm:gpu_cache_usage_perc', 'mindie:kv_cache_usage']);
  const kvCachePct = kvRaw == null ? null : Math.round(Math.min(1, Math.max(0, kvRaw)) * 10000) / 100;

  return {
    ttftP50Ms: ttftP50,
    ttftP95Ms: ttftP95,
    itlP50Ms: itlP50,
    itlP95Ms: itlP95,
    running: running == null ? null : Math.round(running),
    waiting: waiting == null ? null : Math.round(waiting),
    prefillActive: prefill == null ? null : Math.round(prefill),
    decodeActive: decode == null ? null : Math.round(decode),
    kvCachePct,
  };
}
