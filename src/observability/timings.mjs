/**
 * 时延口径工具：
 *  * 客户端上报（curl -w / SDK）：DNS、建连、首字节、总耗时、下载速率
 *  * 网关侧逐 chunk 到达时间 → ITL / TPOT 的分布
 *
 * 原则：客户端数据一律标记来源（header），并做范围裁剪，避免异常值污染统计。
 */
import {
  addSample,
  emptyHistogram,
  histogramQuantile,
} from './histogram.mjs';

const MAX_MS = 3_600_000;
const MAX_BPS = 10 * 1024 * 1024 * 1024;

function toNumber(value, max = MAX_MS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(n, max);
}

/**
 * 解析客户端时延头。
 * 支持两种写法：
 *   x-timing-dns-ms / x-timing-connect-ms / x-timing-ttfb-ms / x-timing-total-ms / x-timing-speed-bps
 *   x-request-timings: dns=12;connect=15;ttfb=820;total=1530;speed=2048
 */
export function parseClientTimings(headers = {}) {
  let dnsMs = toNumber(headers['x-timing-dns-ms']);
  let connectMs = toNumber(headers['x-timing-connect-ms']);
  let ttfbMs = toNumber(headers['x-timing-ttfb-ms']);
  let totalMs = toNumber(headers['x-timing-total-ms']);
  let speedBps = toNumber(headers['x-timing-speed-bps'], MAX_BPS);

  const compact = headers['x-request-timings'];
  if (typeof compact === 'string' && compact.trim()) {
    for (const part of compact.split(/[;,]/)) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      const key = part.slice(0, idx).trim().toLowerCase();
      const value = part.slice(idx + 1).trim();
      if (key === 'dns' || key === 'namelookup') dnsMs = dnsMs ?? toNumber(value);
      else if (key === 'connect') connectMs = connectMs ?? toNumber(value);
      else if (key === 'ttfb' || key === 'starttransfer') ttfbMs = ttfbMs ?? toNumber(value);
      else if (key === 'total') totalMs = totalMs ?? toNumber(value);
      else if (key === 'speed' || key === 'speed_download') speedBps = speedBps ?? toNumber(value, MAX_BPS);
    }
  }

  if ([dnsMs, connectMs, ttfbMs, totalMs, speedBps].every((v) => v == null)) return null;
  return { dnsMs, connectMs, ttfbMs, totalMs, speedBps, source: 'header' };
}

/**
 * 逐 chunk 到达间隔统计。使用固定直方图，避免为长流保存全部时间戳。
 * 返回 { meanMs, p50Ms, p95Ms, maxMs, count }。
 */
export function createIntervalTracker() {
  const hist = emptyHistogram();
  let lastMs = null;
  let count = 0;
  let sum = 0;
  let max = 0;
  return {
    mark(atMs) {
      if (lastMs != null) {
        const gap = Math.max(0, atMs - lastMs);
        addSample(hist, gap);
        count += 1;
        sum += gap;
        if (gap > max) max = gap;
      }
      lastMs = atMs;
    },
    result() {
      if (count === 0) return null;
      return {
        count,
        meanMs: Math.round((sum / count) * 100) / 100,
        p50Ms: histogramQuantile(hist, 0.5),
        p95Ms: histogramQuantile(hist, 0.95),
        maxMs: Math.round(max * 100) / 100,
      };
    },
  };
}
