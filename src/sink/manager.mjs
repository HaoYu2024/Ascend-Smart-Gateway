/**
 * 出站补投引擎（store-and-forward）。
 *
 * 职责边界（很重要，二次开发时只看这一段就够）：
 *
 *   框架负责：积压、批量、超时、重试与退避、失败/溢出策略、游标持久化、
 *             重启后从本地库补齐、背压隔离、可观测计数。
 *   客户负责：`write(batch)` 里把数据写进自己的库（按 `requestId` 去重）。
 *
 * 三条硬保证：
 *   1. `enqueue()` **永不阻塞、永不抛错**——它在请求处理链路的尾部被调用，
 *      任何异常都会变成日志，不会影响正在返回的响应。
 *   2. 批次是"整批或整批不投"：`write` 成功才会推进游标，失败按策略处理，
 *      因此客户拿到的一定是至少一次（可能重复），不会出现"游标跳过、数据却没到"。
 *   3. 所有策略都受 `maxBacklog` 封顶，积压再大也不会把进程内存撑爆。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isoNow } from '../util.mjs';
import { assertSink } from './port.mjs';
import { log } from '../log.mjs';

const DEFAULT_STOP_GRACE_MS = 5_000;
const MAX_CATCH_UP_PAGE_SIZE = 5_000;

export class SinkManager {
  constructor({ sink, config, store, logger = log }) {
    this.sink = sink;
    this.cfg = config.backfill;
    this.store = store;
    this.logger = logger;
    const info = typeof sink.describe === 'function' ? sink.describe() : { id: 'unknown' };
    this.sinkId = String(info.id || 'unknown');
    this.sinkType = String(info.type || 'unknown');

    /** @type {Array<{localId:number, entry:object}>} */
    this.queue = [];
    this.head = 0;

    this.ensured = false;
    this.running = false;
    this.stopped = false;
    this.down = false;
    this.timer = null;
    this.failureStreak = 0;
    this.nextAttemptAt = 0;

    this.deliveredCursor = 0;
    this.pendingCursor = 0;
    // A full page may have another page behind it. While paging, new rows are
    // left in the local store and picked up after the current cursor advances.
    this.catchUpActive = false;
    this.counters = {
      delivered: 0,
      ignored: 0,
      dropped: 0,
      rejected: 0,
      failedBatches: 0,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      startedAt: null,
    };
  }

  /* ----------------------------- 对外统计 ----------------------------- */

  get stats() {
    const pending = this.queue.length - this.head;
    return {
      enabled: Boolean(this.cfg.enabled),
      sink: this.sinkId,
      type: this.sinkType,
      state: this.state,
      pending,
      pendingCursor: this.pendingCursor,
      deliveredCursor: this.deliveredCursor,
      delivered: this.counters.delivered,
      ignored: this.counters.ignored,
      dropped: this.counters.dropped,
      rejected: this.counters.rejected,
      failedBatches: this.counters.failedBatches,
      lastSuccessAt: this.counters.lastSuccessAt,
      lastErrorAt: this.counters.lastErrorAt,
      lastError: this.counters.lastError,
      startedAt: this.counters.startedAt,
      backlogLimit: this.cfg.maxBacklog,
      onFailure: this.cfg.onFailure,
      onOverflow: this.cfg.onOverflow,
    };
  }

  get state() {
    if (!this.cfg.enabled) return 'disabled';
    if (this.stopped) return 'stopped';
    if (this.down) return 'down';
    const pending = this.queue.length - this.head;
    if (pending > 0 && Date.now() < this.nextAttemptAt) return 'backoff';
    return pending > 0 ? 'pending' : 'idle';
  }

  /* ----------------------------- 生命周期 ----------------------------- */

  /** 启动：确保 sink 可用，并从本地库补齐上次没投完的流水 */
  async start() {
    if (!this.cfg.enabled) return { started: false, reason: 'disabled' };
    this.counters.startedAt = isoNow();
    this.deliveredCursor = Number(this.store.getSinkCursor(this.sinkId) || 0);
    this.pendingCursor = this.deliveredCursor;

    try {
      await this.sink.ensure?.();
      this.ensured = true;
    } catch (e) {
      // 启动时连不上不阻塞网关：状态标 down，后续按重试策略自动再试
      this.down = true;
      this.counters.lastError = String(e?.message || e).slice(0, 300);
      this.counters.lastErrorAt = isoNow();
      this.logger.error('出站 sink 初始化失败，网关继续以本地模式运行', {
        sink: this.sinkId, error: this.counters.lastError,
      });
      return { started: false, reason: 'ensure-failed', error: this.counters.lastError };
    }

    const resumed = this.catchUp();
    this.schedule(0);
    this.logger.info('出站补投已启动', {
      sink: this.sinkId, type: this.sinkType, resumed, cursor: this.deliveredCursor,
    });
    return { started: true, resumed, cursor: this.deliveredCursor };
  }

  /** 停机：在宽限期内尽量把队尾投完，然后关闭 sink。绝不抛出。 */
  async stop({ graceMs = DEFAULT_STOP_GRACE_MS } = {}) {
    if (this.stopped) return this.stats;
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.cfg.enabled) {
      // 定时器可能还没跑过（启动即停机、或一直在积压），这里补一次建连
      if (!this.ensured) {
        try {
          await this.sink.ensure?.();
          this.ensured = true;
        } catch (e) {
          this.logger.warn('停机时无法连接 sink，剩余积压留待下次补齐', {
            sink: this.sinkId, error: e?.message,
          });
        }
      }
      const deadline = Date.now() + graceMs;
      // drain() may already own the head batch. Never submit that same batch
      // from stop(); wait for it within the shutdown budget instead.
      while (this.running && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(10, Math.max(1, deadline - Date.now()))));
      }
      while (!this.running && this.ensured && (this.queue.length > this.head || this.catchUpActive) && Date.now() < deadline) {
        const batch = this.peekBatch();
        if (batch.length === 0) {
          if (this.catchUpActive && this.loadCatchUpPage() > 0) continue;
          break;
        }
        const outcome = await this.deliver(batch);
        if (!outcome.ok) break;
        this.onBatchSuccess(batch, outcome.result);
      }
    }
    try {
      await this.sink.close?.();
    } catch (e) {
      this.logger.warn('关闭 sink 时出错', { sink: this.sinkId, error: e?.message });
    }
    return this.stats;
  }

  /* ----------------------------- 入队（同步、不阻塞） ----------------------------- */

  /**
   * @param {Array<{localId:number, entry:object}>} items
   * @returns {{accepted:number, rejected:number, dropped:number}}
   */
  enqueue(items) {
    const result = { accepted: 0, rejected: 0, dropped: 0 };
    if (!this.cfg.enabled || this.stopped) {
      result.rejected = Array.isArray(items) ? items.length : 0;
      return result;
    }
    if (!Array.isArray(items)) return result;

    for (const item of items) {
      if (!item || !item.localId) continue;
      // 演示数据永远不补投：它不是真实业务流量，推给主库只会污染对账
      if (item.entry?.dataSource === 'seed') {
        this.counters.ignored += 1;
        continue;
      }
      if (item.localId > this.pendingCursor) this.pendingCursor = item.localId;
      // Historical rows must be drained first. These requests are already
      // persisted by the caller, so the next catch-up page will include them.
      if (this.catchUpActive) continue;
      if (this.queue.length - this.head >= this.cfg.maxBacklog) {
        if (this.cfg.onOverflow === 'drop_oldest') {
          const dropped = this.queue[this.head];
          this.head += 1;
          this.counters.dropped += 1;
          result.dropped += 1;
          // 主动丢弃最老的：游标必须跟着走，否则重启后会重复补投这批已放弃的数据
          this.advanceCursor(dropped.localId);
        } else if (this.cfg.onOverflow === 'drop_newest') {
          this.counters.rejected += 1;
          result.rejected += 1;
          continue;
        } else {
          // stop_accepting：整条出站链路停摆，只保留已有积压
          this.counters.rejected += 1;
          result.rejected += 1;
          this.down = true;
          continue;
        }
      }
      this.queue.push(item);
      result.accepted += 1;
    }

    this.compactQueue();
    if (result.accepted > 0) this.schedule(0);
    return result;
  }

  /* ----------------------------- 补齐（重启后） ----------------------------- */

  /**
   * 从本地 request_logs 读出"游标之后、且未被投递过"的流水。
   * 这是"本地库即缓冲"的具体落点：只要保留期够长，主库挂了多久都能补回来。
   */
  catchUp() {
    if (!this.cfg.catchUp) return 0;
    return this.loadCatchUpPage();
  }

  loadCatchUpPage() {
    let rows = [];
    const pageSize = Math.min(this.cfg.maxBacklog, MAX_CATCH_UP_PAGE_SIZE);
    try {
      rows = this.store.listUndeliveredLogs({
        afterId: this.deliveredCursor,
        limit: pageSize,
      });
    } catch (e) {
      this.catchUpActive = true;
      this.logger.warn('读取待补投流水失败', { error: e?.message });
      return 0;
    }
    for (const row of rows) this.queue.push({ localId: row.id, entry: row });
    this.catchUpActive = rows.length === pageSize;
    this.compactQueue();
    return rows.length;
  }

  /* ----------------------------- 投递循环 ----------------------------- */

  schedule(delayMs) {
    if (this.stopped || this.running || this.timer) return;
    const wait = Math.max(Number(delayMs) || 0, this.nextAttemptAt - Date.now(), 0);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.drain().catch((e) => {
        this.logger.error('出站投递循环异常', { sink: this.sinkId, error: e?.message });
        this.schedule(this.cfg.retryMaxMs);
      });
    }, wait);
    this.timer.unref?.();
  }

  async drain() {
    if (this.running || this.stopped) return;
    if (Date.now() < this.nextAttemptAt) {
      this.schedule(this.nextAttemptAt - Date.now());
      return;
    }
    if (!this.ensured) {
      try {
        await this.sink.ensure?.();
        this.ensured = true;
        this.down = false;
      } catch (e) {
        this.onSinkFailure(e);
        this.schedule(this.failureBackoff());
        return;
      }
    }

    this.running = true;
    try {
      while (!this.stopped) {
        const batch = this.peekBatch();
        if (batch.length === 0) {
          if (this.catchUpActive && this.loadCatchUpPage() > 0) continue;
          break;
        }
        const outcome = await this.deliver(batch);
        if (!outcome.ok) {
          this.onBatchFailure(batch, outcome.error);
          if (this.down) break;
          if (Date.now() < this.nextAttemptAt) break;
          continue;
        }
        this.onBatchSuccess(batch, outcome.result);
      }
    } finally {
      this.running = false;
      if ((this.queue.length > this.head || this.catchUpActive) && !this.stopped && !this.down) {
        this.schedule(this.cfg.intervalMs);
      }
    }
  }

  /** 单批投递：带硬超时；超时视为失败（可能重复，由 requestId 去重兜底） */
  async deliver(batch) {
    const controller = new AbortController();
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`sink 投递超时（${this.cfg.timeoutMs}ms）`));
      }, this.cfg.timeoutMs);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([
        this.sink.write(batch.map((item) => item.entry), {
          signal: controller.signal,
          timeoutMs: this.cfg.timeoutMs,
        }),
        timeout,
      ]);
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  onBatchSuccess(batch, result) {
    const rejected = Array.isArray(result?.rejected) ? result.rejected : [];
    const retryable = rejected.filter((item) => item && item.retryable !== false);
    if (retryable.length > 0) {
      // 仍有可重试条目：整批保留（至少一次语义），已接受的条目会被重复投递，靠 requestId 去重
      this.onBatchFailure(batch, new Error(`对端拒绝 ${retryable.length} 条（可重试）`));
      return;
    }
    const permanently = rejected.filter((item) => item && item.retryable === false).length;
    this.counters.delivered += Math.max(0, batch.length - permanently);
    this.counters.rejected += permanently;
    this.counters.lastSuccessAt = isoNow();
    this.counters.lastError = null;
    this.failureStreak = 0;
    this.nextAttemptAt = 0;
    this.consumeBatch(batch);
    if (this.catchUpActive && this.queue.length === this.head) this.loadCatchUpPage();
  }

  onBatchFailure(batch, error) {
    const message = String(error?.message || error).slice(0, 300);
    this.counters.failedBatches += 1;
    this.counters.lastError = message;
    this.counters.lastErrorAt = isoNow();
    this.failureStreak += 1;

    switch (this.cfg.onFailure) {
      case 'drop':
        this.counters.dropped += batch.length;
        this.consumeBatch(batch);
        this.logger.warn('出站批次已丢弃（on_failure=drop）', { sink: this.sinkId, size: batch.length, error: message });
        return;
      case 'dead_letter':
        this.writeDeadLetter(batch, message);
        this.counters.dropped += batch.length;
        this.consumeBatch(batch);
        this.logger.warn('出站批次已转死信（on_failure=dead_letter）', {
          sink: this.sinkId, size: batch.length, path: this.cfg.deadLetterPath, error: message,
        });
        return;
      case 'stop':
        this.down = true;
        this.logger.error('出站已停摆（on_failure=stop），请修复 sink 后重启', {
          sink: this.sinkId, error: message,
        });
        return;
      default:
        this.nextAttemptAt = Date.now() + this.failureBackoff();
        if (this.failureStreak === 1 || this.failureStreak % 10 === 0) {
          this.logger.warn('出站投递失败，按退避重试', {
            sink: this.sinkId, streak: this.failureStreak, retryInMs: this.failureBackoff(), error: message,
          });
        }
    }
  }

  onSinkFailure(error) {
    const message = String(error?.message || error).slice(0, 300);
    this.counters.failedBatches += 1;
    this.counters.lastError = message;
    this.counters.lastErrorAt = isoNow();
    this.failureStreak += 1;
    this.down = true;
    if (this.cfg.onFailure === 'stop') {
      this.logger.error('出站 sink 不可用且策略为 stop', { sink: this.sinkId, error: message });
    }
  }

  failureBackoff() {
    const exp = Math.min(this.failureStreak - 1, 10);
    return Math.min(this.cfg.retryMaxMs, this.cfg.retryBaseMs * 2 ** Math.max(0, exp));
  }

  /* ----------------------------- 内部工具 ----------------------------- */

  peekBatch() {
    const size = Math.max(1, this.cfg.batchSize);
    return this.queue.slice(this.head, this.head + size);
  }

  consumeBatch(batch) {
    const last = batch[batch.length - 1];
    this.head += batch.length;
    this.compactQueue();
    if (last) this.advanceCursor(last.localId);
  }

  /** 游标推进：写入本地库，重启后据此继续补齐；失败只告警，不影响主链路 */
  advanceCursor(localId) {
    if (!localId || localId <= this.deliveredCursor) return;
    this.deliveredCursor = localId;
    try {
      this.store.setSinkCursor(this.sinkId, localId);
    } catch (e) {
      this.logger.warn('游标持久化失败', { sink: this.sinkId, cursor: localId, error: e?.message });
    }
  }

  compactQueue() {
    if (this.head === 0) return;
    if (this.head >= this.queue.length) {
      this.queue = [];
      this.head = 0;
      return;
    }
    if (this.head > 1024) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
  }

  writeDeadLetter(batch, reason) {
    try {
      const target = path.resolve(this.cfg.deadLetterPath);
      mkdirSync(path.dirname(target), { recursive: true });
      const lines = batch
        .map((item) => JSON.stringify({ reason, at: isoNow(), entry: item.entry }))
        .join('\n');
      appendFileSync(target, `${lines}\n`, 'utf8');
    } catch (e) {
      this.logger.error('写死信文件失败', { path: this.cfg.deadLetterPath, error: e?.message });
    }
  }
}

/** 根据配置加载 sink：`none` 用内置空实现，其它按模块路径动态导入 */
export async function loadSink(config, { rootDir }) {
  const name = String(config.backfill.sink || 'none').trim();
  if (!name || name === 'none') {
    const mod = await import('./none.mjs');
    return mod.default ?? mod.sink;
  }
  const looksLikePath = name.startsWith('.') || path.isAbsolute(name) || name.includes('/') || name.includes('\\');
  if (!looksLikePath) {
    const mod = await import(name);
    return assertSink(mod.default ?? mod.sink ?? mod, name);
  }
  const target = path.isAbsolute(name) ? name : path.resolve(rootDir, name);
  const mod = await import(pathToFileURL(target).href);
  return assertSink(mod.default ?? mod.sink ?? mod, name);
}
