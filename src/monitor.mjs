/**
 * 可选深度监控（L2 推理引擎 / L1 硬件）。
 *
 * V0.1 的边界：网关自采的业务与服务质量指标是"必须项"，
 * 这里的引擎与硬件指标是"可选项"，接不上就不展示，绝不伪造数据。
 * 支持 MindIE / vLLM 的 /metrics 以及 MindCluster NPU Exporter。
 */
import { isoNow } from './util.mjs';
import { extractEngineMetrics, parseSamples } from './observability/prometheus.mjs';
import { log } from './log.mjs';

const INTERESTING = [
  /^vllm:/,
  /^mindie_/,
  /^npu_/,
  /^NPU_/,
  /^ascend_/,
  /^container_npu_/,
  /^dcmi_/,
];

const LINE_RE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*$/;

export function parsePrometheus(text, { maxSamples = 400 } = {}) {
  const samples = [];
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const name = m[1];
    if (!INTERESTING.some((re) => re.test(name))) continue;
    const value = Number(m[3]);
    if (!Number.isFinite(value)) continue;
    const labels = {};
    if (m[2]) {
      for (const part of m[2].slice(1, -1).split(',')) {
        const idx = part.indexOf('=');
        if (idx < 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim().replace(/^"|"$/g, '');
        if (k) labels[k] = v;
      }
    }
    samples.push({ metric: name, value, labels });
    if (samples.length >= maxSamples) break;
  }
  return samples;
}

export class Monitor {
  constructor({ store, config }) {
    this.store = store;
    this.config = config;
    this.timers = [];
    this.lastRun = null;
    this.lastResult = null;
  }

  get enabled() {
    return this.config.observability.engineMetrics.enabled || this.config.observability.npuExporter.enabled;
  }

  start() {
    if (!this.enabled) {
      log.info('深度监控未启用（L1/L2 指标按需开启）');
      return;
    }
    const engine = this.config.observability.engineMetrics;
    const npu = this.config.observability.npuExporter;
    if (engine.enabled) {
      this.timers.push(setInterval(() => this.scrapeEngines().catch((e) => log.warn('引擎指标采集失败', { error: e.message })), engine.intervalMs));
    }
    if (npu.enabled) {
      this.timers.push(setInterval(() => this.scrapeNpuExporter().catch((e) => log.warn('NPU 指标采集失败', { error: e.message })), npu.intervalMs));
    }
    for (const timer of this.timers) timer.unref?.();
    log.info('深度监控已启用', {
      engineMetrics: engine.enabled, npuExporter: npu.enabled,
    });
  }

  stop() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  async scrapeNow() {
    const results = { engine: [], npu: null, at: isoNow() };
    try {
      results.engine = await this.scrapeEngines();
    } catch (e) {
      results.engineError = e.message;
    }
    if (this.config.observability.npuExporter.enabled && this.config.observability.npuExporter.endpoint) {
      try {
        results.npu = await this.scrapeNpuExporter();
      } catch (e) {
        results.npuError = e.message;
      }
    }
    results.enabled = this.enabled;
    this.lastRun = results;
    return results;
  }

  async scrapeEngines() {
    const endpoints = this.store.listEndpoints().filter((ep) => ep.enabled && ep.metricsEndpoint);
    const out = [];
    for (const endpoint of endpoints) {
      try {
        const response = await fetch(endpoint.metricsEndpoint, {
          signal: AbortSignal.timeout(8000),
          headers: { 'user-agent': `${this.config.upstream.userAgent} (metrics)` },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        const samples = parseSamples(text);
        const at = isoNow();
        // 原始样本只保留关注前缀，避免时序库膨胀
        const kept = samples.filter((s) => /^(vllm:|mindie_|npu_|NPU_|ascend_)/.test(s.name));
        for (const sample of kept) {
          this.store.insertMetricSample({
            source: 'engine', targetId: endpoint.id, metric: sample.name,
            value: sample.value, labels: sample.labels, capturedAt: at,
          });
        }
        // 归一化快照：TTFT / ITL / 排队 / KV Cache，供体验看板直接使用
        const engine = extractEngineMetrics(samples);
        this.store.insertEngineSnapshot({
          endpointId: endpoint.id,
          serverId: endpoint.serverId || null,
          capturedAt: at,
          ...engine,
          raw: JSON.stringify({ sampleCount: samples.length }),
        });
        out.push({ endpointId: endpoint.id, metrics: kept.length, engine });
      } catch (e) {
        out.push({ endpointId: endpoint.id, error: e.message });
      }
    }
    this.store.pruneMetricSamples({ keepHours: 24 });
    this.lastResult = out;
    return out;
  }

  async scrapeNpuExporter() {
    const url = this.config.observability.npuExporter.endpoint;
    if (!url) throw new Error('未配置 npu_exporter.endpoint');
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const samples = parsePrometheus(await response.text());
    const at = isoNow();
    for (const sample of samples) {
      this.store.insertMetricSample({
        source: 'npu', targetId: null, metric: sample.metric,
        value: sample.value, labels: sample.labels, capturedAt: at,
      });
    }
    this.store.pruneMetricSamples({ keepHours: 24 });
    return { metrics: samples.length };
  }
}
