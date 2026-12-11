/**
 * 计量服务：把请求级观测值异步批量写入 SQLite。
 *
 * 设计要点：
 *  * 请求处理主路径只做内存入队，不等待磁盘（减少对推理时延的影响）
 *  * 每 200ms 或队列达到阈值时，用单个事务批量提交流水 + 小时/天聚合
 *  * 进程退出前必须 flush，避免丢计量数据
 *  * 默认不保存 Prompt / 回答正文，只在显式开启 store_content 时保存
 */
import { log } from './log.mjs';
import { isoNow } from './util.mjs';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BATCH = 5000;

export class MeteringService {
  constructor({ store, config, onFlushed = null }) {
    this.store = store;
    this.config = config;
    this.queue = [];
    this.timer = null;
    this.flushing = false;
    this.consecutiveFailures = 0;
    this.flushIntervalMs = Math.max(0, config.storage.flushIntervalMs ?? 200);
    this.stats = { enqueued: 0, written: 0, errors: 0 };
    this.onFlushed = onFlushed;
  }

  record(entry) {
    this.queue.push(entry);
    this.stats.enqueued += 1;
    if (this.consecutiveFailures && this.timer) return;
    if (this.queue.length >= MAX_BATCH || this.flushIntervalMs === 0) {
      this.flush();
      return;
    }
    this.schedule(this.flushIntervalMs);
  }

  schedule(delay) {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), delay);
    this.timer.unref();
  }

  flush({ retry = true } = {}) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0 || this.flushing) return;
    this.flushing = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.slice(0, MAX_BATCH);
        this.persistBatch(batch);
      }
    } catch (e) {
      this.stats.errors += 1;
      this.consecutiveFailures++;
      log.error('计量提交失败，待写记录已保留在内存队列', { pending: this.queue.length, error: e.message });
      if (retry) {
        this.schedule(Math.min(30000, Math.max(100, this.flushIntervalMs) * 2 ** Math.min(this.consecutiveFailures - 1, 9)));
      }
    } finally {
      this.flushing = false;
    }
  }

  persistBatch(batch) {
    const flushed = [];
    try {
      this.store.transaction(() => {
        for (const entry of batch) {
          const localId = this.store.insertRequestLog(entry);
          this.store.accumulateUsage(entry);
          // API-key usage must commit with the request row and its usage aggregate.
          if (entry.apiKeyId && typeof this.store.touchApiKey === 'function') this.store.touchApiKey(entry.apiKeyId);
          if (localId) flushed.push({ localId, entry });
        }
      });
      this.queue.splice(0, batch.length);
      this.stats.written += batch.length;
      this.consecutiveFailures = 0;
      this.notifyFlushed(flushed);
    } catch (error) {
      // Only data/constraint failures are isolated. Lock, IO, and unknown failures
      // retain the whole batch for retry because splitting cannot repair them.
      const code = String(error?.code || '');
      const sqliteCode = Number(error?.errcode);
      const sqlitePrimaryCode = Number.isInteger(sqliteCode) ? sqliteCode & 0xff : null;
      const poison = /CONSTRAINT|MISMATCH|RANGE|TOOBIG|MISUSE/.test(code)
        || [19, 20, 25, 18].includes(sqlitePrimaryCode);
      if (poison && batch.length > 1) {
        const half = Math.ceil(batch.length / 2);
        this.persistBatch(batch.slice(0, half));
        this.persistBatch(batch.slice(half));
        return;
      }
      if (poison && batch.length === 1) {
        this.saveFailedRecord(batch[0], error);
        this.queue.splice(0, 1);
        this.stats.errors += 1;
        return;
      }
      throw error;
    }
  }

  saveFailedRecord(entry, error) {
    const file = path.join(this.config.dataDir || '.', 'metering-failures.ndjson');
    // Failed records remain recoverable, but never write prompts or completions
    // to this plaintext recovery file, even when content storage is enabled.
    const safeEntry = { ...entry, requestBody: null, responseBody: null };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify({ savedAt: isoNow(), errorCode: error?.code || 'unknown', entry: safeEntry })}\n`, { mode: 0o600 });
      log.error('计量坏记录已隔离保存', { requestId: entry.requestId, file, errorCode: error?.code || 'unknown' });
    } catch (saveError) {
      // Do not remove the queue item if durable isolation itself failed.
      throw saveError;
    }
  }

  /** 交给出站 sink：必须同步、快速、绝不抛错（它在刷盘循环里被调用） */
  notifyFlushed(items) {
    if (!this.onFlushed || !Array.isArray(items) || items.length === 0) return;
    try {
      this.onFlushed(items);
    } catch (e) {
      log.warn('出站入队失败（不影响本地落库）', { error: e?.message });
    }
  }

  close() {
    this.flush({ retry: false });
    if (this.queue.length) {
      const pending = [...this.queue];
      const file = path.join(this.config.dataDir || '.', 'metering-failures.ndjson');
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const lines = pending.map((entry) => JSON.stringify({
          savedAt: isoNow(), reason: 'shutdown_pending', entry: { ...entry, requestBody: null, responseBody: null },
        })).join('\n') + '\n';
        fs.appendFileSync(file, lines, { mode: 0o600 });
        this.queue.splice(0, pending.length);
        log.error('退出时待写计量已持久化', { count: pending.length, file });
      } catch (e) {
        log.error('退出时待写计量持久化失败；数据仍保留在内存队列', { count: this.queue.length, error: e?.message });
      }
    }
  }
}

/**
 * 组装一条请求流水。
 * 未提供的字段保持 null，绝不臆造 0（0 与"未知"在计量上含义完全不同）。
 */
export function buildLogEntry({
  requestId,
  auth,
  model,
  endpoint,
  service,
  protocol,
  upstreamProtocol,
  stream,
  usage,
  ttftMs,
  ttfbMs,
  itl,
  chunkCount,
  clientTiming,
  latencyMs,
  status,
  errorCode,
  httpStatus,
  req,
  clientIp,
  dataSource = 'live',
  storeContent = false,
  requestBody,
  responseBody,
  costUsd,
  createdAt,
}) {
  const inputTokens = usage?.inputTokens ?? null;
  const outputTokens = usage?.outputTokens ?? null;
  let tpotMs = null;
  if (ttftMs != null && latencyMs != null && outputTokens != null && outputTokens > 1) {
    const span = latencyMs - ttftMs;
    if (span > 0) tpotMs = Math.round((span / (outputTokens - 1)) * 100) / 100;
  }
  return {
    requestId,
    tenantId: auth?.tenantId ?? null,
    userId: auth?.userId ?? null,
    businessId: auth?.businessId ?? null,
    apiKeyId: auth?.keyId ?? null,
    modelId: model?.id ?? null,
    actualModelId: model?.backendModel ?? null,
    endpointId: endpoint?.id ?? null,
    serviceId: service?.id ?? null,
    protocol: protocol ?? null,
    upstreamProtocol: upstreamProtocol ?? null,
    stream: Boolean(stream),
    inputTokens,
    outputTokens,
    cachedTokens: usage?.cachedTokens ?? null,
    reasoningTokens: usage?.reasoningTokens ?? null,
    usageSource: usage?.usageSource ?? 'unknown',
    ttftMs: ttftMs ?? null,
    tpotMs,
    latencyMs: latencyMs ?? null,
    status,
    errorCode: errorCode ?? null,
    httpStatus: httpStatus ?? null,
    clientIp: clientIp ?? null,
    userAgent: req?.headers?.['user-agent'] ?? null,
    createdAt: createdAt || isoNow(),
    completedAt: isoNow(),
    costUsd: costUsd ?? usage?.costUsd ?? null,
    dataSource,
    requestBody: storeContent ? requestBody ?? null : null,
    responseBody: storeContent ? responseBody ?? null : null,
    // V0.13 体验数据：服务器归属、时延分解、字间延迟、客户端上报（curl / SDK）
    serverId: endpoint?.serverId ?? null,
    deploymentMode: endpoint?.deploymentMode ?? null,
    ttfbMs: ttfbMs ?? null,
    itlMeanMs: itl?.meanMs ?? null,
    itlP50Ms: itl?.p50Ms ?? null,
    itlP95Ms: itl?.p95Ms ?? null,
    itlMaxMs: itl?.maxMs ?? null,
    chunkCount: chunkCount ?? null,
    clientDnsMs: clientTiming?.dnsMs ?? null,
    clientConnectMs: clientTiming?.connectMs ?? null,
    clientTtfbMs: clientTiming?.ttfbMs ?? null,
    clientTotalMs: clientTiming?.totalMs ?? null,
    clientSpeedBps: clientTiming?.speedBps ?? null,
    timingSource: clientTiming?.source ?? null,
  };
}
