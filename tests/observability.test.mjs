import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LATENCY_BUCKETS_MS,
  addSample,
  emptyHistogram,
  histogramCount,
  histogramFromSamples,
  histogramQuantile,
  mergeHistogram,
  parseHistogram,
  serializeHistogram,
} from '../src/observability/histogram.mjs';
import { createIntervalTracker, parseClientTimings } from '../src/observability/timings.mjs';
import {
  extractEngineMetrics,
  gaugeValue,
  histogramQuantileMs,
  parseSamples,
} from '../src/observability/prometheus.mjs';

test('直方图：桶边界单调递增且覆盖 1ms–2000s', () => {
  assert.ok(LATENCY_BUCKETS_MS.length > 40);
  for (let i = 1; i < LATENCY_BUCKETS_MS.length; i += 1) {
    assert.ok(LATENCY_BUCKETS_MS[i] > LATENCY_BUCKETS_MS[i - 1], '桶必须严格递增');
  }
  assert.equal(LATENCY_BUCKETS_MS[0], 1);
  assert.ok(LATENCY_BUCKETS_MS[LATENCY_BUCKETS_MS.length - 1] >= 1_900_000);
});

test('直方图：分位落在正确区间并可合并', () => {
  const hist = histogramFromSamples([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(histogramCount(hist), 10);
  const p50 = histogramQuantile(hist, 0.5);
  const p95 = histogramQuantile(hist, 0.95);
  assert.ok(p50 >= 30 && p50 <= 60, `p50=${p50}`);
  assert.ok(p95 >= 90, `p95=${p95}`);

  const merged = mergeHistogram(hist, histogramFromSamples([200, 300]));
  assert.equal(histogramCount(merged), 12);
  assert.ok(histogramQuantile(merged, 0.99) >= 200);

  assert.equal(histogramQuantile(emptyHistogram(), 0.95), null);
});

test('直方图：序列化/反序列化保持计数', () => {
  const hist = emptyHistogram();
  addSample(hist, 120);
  addSample(hist, 500);
  const restored = parseHistogram(serializeHistogram(hist));
  assert.equal(histogramCount(restored), 2);
  assert.equal(parseHistogram('bad json').length, LATENCY_BUCKETS_MS.length);
});

test('ITL：相邻 chunk 间隔统计', () => {
  const tracker = createIntervalTracker();
  for (const t of [0, 100, 300, 600]) tracker.mark(t);
  const result = tracker.result();
  assert.equal(result.count, 3);
  assert.equal(result.meanMs, 200);
  assert.equal(result.maxMs, 300);
  assert.ok(result.p50Ms >= 100 && result.p50Ms <= 250, `p50=${result.p50Ms}`);
  assert.ok(result.p95Ms >= 300);

  assert.equal(createIntervalTracker().result(), null);
});

test('客户端时延头：独立头与紧凑头都能解析', () => {
  const individual = parseClientTimings({
    'x-timing-dns-ms': '3',
    'x-timing-connect-ms': '12',
    'x-timing-ttfb-ms': '880',
    'x-timing-total-ms': '1560',
    'x-timing-speed-bps': '20480',
  });
  assert.deepEqual(individual, { dnsMs: 3, connectMs: 12, ttfbMs: 880, totalMs: 1560, speedBps: 20480, source: 'header' });

  const compact = parseClientTimings({ 'x-request-timings': 'dns=4;connect=15;ttfb=700;total=1200;speed=9999' });
  assert.equal(compact.dnsMs, 4);
  assert.equal(compact.ttfbMs, 700);
  assert.equal(compact.speedBps, 9999);

  assert.equal(parseClientTimings({}), null);
  // 全是非法值时返回 null，而不是伪造 0
  assert.equal(parseClientTimings({ 'x-timing-total-ms': '-5' }), null);
});

test('Prometheus：解析样本与直方图分位', () => {
  const text = `
# HELP vllm:time_to_first_token_seconds
vllm:time_to_first_token_seconds_bucket{le="0.1"} 2
vllm:time_to_first_token_seconds_bucket{le="0.5"} 8
vllm:time_to_first_token_seconds_bucket{le="1"} 9
vllm:time_to_first_token_seconds_bucket{le="+Inf"} 10
vllm:time_to_first_token_seconds_sum 4.2
vllm:time_to_first_token_seconds_count 10
vllm:num_requests_running{model_name="qwen"} 3
vllm:num_requests_waiting{model_name="qwen"} 5
vllm:gpu_cache_usage_perc 0.42
`;
  const samples = parseSamples(text);
  assert.ok(samples.length >= 8);
  assert.equal(histogramQuantileMs(samples, 'vllm:time_to_first_token_seconds', 0.5), 500);
  assert.equal(histogramQuantileMs(samples, 'vllm:time_to_first_token_seconds', 0.95), 1000);
  assert.equal(gaugeValue(samples, 'vllm:gpu_cache_usage_perc'), 0.42);
});

test('Prometheus：引擎指标归一化', () => {
  const text = `
vllm:time_to_first_token_seconds_bucket{le="0.2"} 5
vllm:time_to_first_token_seconds_bucket{le="1"} 9
vllm:time_to_first_token_seconds_bucket{le="+Inf"} 10
vllm:inter_token_latency_seconds_bucket{le="0.02"} 6
vllm:inter_token_latency_seconds_bucket{le="0.05"} 9
vllm:inter_token_latency_seconds_bucket{le="+Inf"} 10
vllm:num_requests_running 4
vllm:num_requests_waiting 2
vllm:kv_cache_usage_perc 0.87
`;
  const engine = extractEngineMetrics(parseSamples(text));
  assert.equal(engine.ttftP50Ms, 200);
  assert.equal(engine.ttftP95Ms, 1000);
  assert.equal(engine.itlP50Ms, 20);
  assert.equal(engine.itlP95Ms, 50);
  assert.equal(engine.running, 4);
  assert.equal(engine.waiting, 2);
  assert.equal(engine.kvCachePct, 87);
  assert.equal(engine.prefillActive, null);
});
