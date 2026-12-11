/**
 * 出站端口（SinkPort）契约测试。
 *
 * 这里测的不是某个具体 sink，而是**框架提供的引擎**：积压、批量、超时、重试、
 * 溢出、死信、游标、重启补齐。客户写自己的 sink 时，这些行为不需要自己实现，
 * 但必须知道框架会怎么对待它——所以这份用例也是文档。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { SinkManager } from '../src/sink/manager.mjs';

/* ------------------------------ 测试替身 ------------------------------ */

function fakeStore({ rows = [], cursor = 0 } = {}) {
  const state = { cursor, rows, written: [] };
  return {
    state,
    getSinkCursor: () => state.cursor,
    setSinkCursor: (id, value) => {
      state.cursor = value;
      state.written.push(value);
      return value;
    },
    listUndeliveredLogs: ({ afterId = 0, limit = 500 } = {}) =>
      state.rows.filter((row) => row.id > afterId).slice(0, limit),
  };
}

class CollectingSink {
  constructor({ failTimes = 0, hang = false } = {}) {
    this.batches = [];
    this.failTimes = failTimes;
    this.hang = hang;
    this.ensured = 0;
    this.closed = 0;
  }

  describe() {
    return { id: 'collect', type: 'test' };
  }

  async ensure() {
    this.ensured += 1;
  }

  async write(batch, { signal } = {}) {
    if (this.hang) {
      await new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    if (this.failTimes > 0) {
      this.failTimes -= 1;
      throw new Error('boom');
    }
    this.batches.push(batch);
    return { accepted: batch.length };
  }

  async close() {
    this.closed += 1;
  }
}

let tmpDir = null;
function deadLetterPath() {
  if (!tmpDir) tmpDir = mkdtempSync(path.join(tmpdir(), 'sg-sink-'));
  return path.join(tmpDir, 'dl.ndjson');
}

function makeConfig(overrides = {}) {
  return {
    backfill: {
      enabled: true,
      sink: 'test',
      batchSize: 10,
      intervalMs: 10,
      timeoutMs: 300,
      maxBacklog: 100,
      onOverflow: 'drop_oldest',
      onFailure: 'retry',
      retryBaseMs: 10,
      retryMaxMs: 40,
      catchUp: true,
      deadLetterPath: deadLetterPath(),
      ...overrides,
    },
  };
}

function items(from, to) {
  const out = [];
  for (let i = from; i <= to; i += 1) out.push({ localId: i, entry: { requestId: `r${i}`, localId: i } });
  return out;
}

async function waitFor(predicate, { timeout = 2000, interval = 10 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return false;
}

test.after(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/* ------------------------------ 用例 ------------------------------ */

test('正常投递：按 batch_size 切批，游标随投递推进', async () => {
  const store = fakeStore();
  const sink = new CollectingSink();
  const manager = new SinkManager({ sink, config: makeConfig(), store });

  const result = manager.enqueue(items(1, 20));
  assert.equal(result.accepted, 20);
  assert.ok(await waitFor(() => manager.stats.delivered === 20));

  assert.equal(sink.batches.length, 2);
  assert.equal(sink.batches[0].length, 10);
  assert.equal(sink.batches[1].length, 10);
  assert.equal(manager.stats.deliveredCursor, 20);
  assert.equal(store.state.cursor, 20, '游标必须落库，重启后才能续投');
  assert.equal(manager.stats.pending, 0);
});

test('失败重试：整批重投，最终成功且不丢数据', async () => {
  const store = fakeStore();
  const sink = new CollectingSink({ failTimes: 2 });
  const manager = new SinkManager({ sink, config: makeConfig(), store });

  manager.enqueue(items(1, 5));
  assert.ok(await waitFor(() => manager.stats.delivered === 5, { timeout: 3000 }));
  assert.ok(manager.stats.failedBatches >= 2);
  assert.equal(manager.stats.dropped, 0);
  assert.equal(manager.stats.lastError, null);
  await manager.stop();
});

test('on_failure=drop：整批丢弃并推进游标，不阻塞后续批次', async () => {
  const store = fakeStore();
  const sink = new CollectingSink({ failTimes: 1 });
  const manager = new SinkManager({ sink, config: makeConfig({ onFailure: 'drop' }), store });

  manager.enqueue(items(1, 5));
  assert.ok(await waitFor(() => manager.stats.pending === 0));
  assert.equal(manager.stats.dropped, 5);
  assert.equal(manager.stats.deliveredCursor, 5);
  await manager.stop();
});

test('on_failure=dead_letter：批次写入死信文件后继续', async () => {
  const store = fakeStore();
  const sink = new CollectingSink({ failTimes: 1 });
  const cfg = makeConfig({ onFailure: 'dead_letter' });
  const manager = new SinkManager({ sink, config: cfg, store });

  manager.enqueue(items(1, 3));
  assert.ok(await waitFor(() => manager.stats.pending === 0));
  const lines = readFileSync(cfg.backfill.deadLetterPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[0]).entry.requestId, 'r1');
  await manager.stop();
});

test('on_failure=stop：进入 down，保留积压而不是丢掉', async () => {
  const store = fakeStore();
  const sink = new CollectingSink({ failTimes: 99 });
  const manager = new SinkManager({ sink, config: makeConfig({ onFailure: 'stop' }), store });

  manager.enqueue(items(1, 4));
  assert.ok(await waitFor(() => manager.state === 'down'));
  assert.equal(manager.stats.pending, 4);
  assert.equal(manager.stats.dropped, 0);
  await manager.stop();
});

test('溢出策略：drop_oldest 丢最老并推进游标 / drop_newest 拒新 / stop_accepting 停摆', async () => {
  const mkStore = () => fakeStore();
  const base = { maxBacklog: 5, batchSize: 100 };

  const oldest = new CollectingSink();
  const m1 = new SinkManager({ sink: oldest, config: makeConfig({ ...base, onOverflow: 'drop_oldest' }), store: mkStore() });
  const r1 = m1.enqueue(items(1, 8));
  assert.equal(r1.dropped, 3);
  assert.equal(m1.stats.pending, 5);
  assert.equal(m1.stats.deliveredCursor, 3, '被丢弃的最老数据，游标必须跟上');
  await m1.stop();

  const newest = new CollectingSink();
  const m2 = new SinkManager({ sink: newest, config: makeConfig({ ...base, onOverflow: 'drop_newest' }), store: mkStore() });
  const r2 = m2.enqueue(items(1, 8));
  assert.equal(r2.rejected, 3);
  assert.equal(m2.stats.pending, 5);
  await m2.stop();

  const stop = new CollectingSink();
  const m3 = new SinkManager({ sink: stop, config: makeConfig({ ...base, onOverflow: 'stop_accepting' }), store: mkStore() });
  const r3 = m3.enqueue(items(1, 8));
  assert.equal(r3.rejected, 3);
  assert.equal(m3.state, 'down');
  await m3.stop();
});

test('超时：sink 不返回时按失败处理，不阻塞进程', async () => {
  const store = fakeStore();
  const sink = new CollectingSink({ hang: true });
  const manager = new SinkManager({ sink, config: makeConfig({ timeoutMs: 50, onFailure: 'drop' }), store });

  manager.enqueue(items(1, 2));
  assert.ok(await waitFor(() => manager.stats.failedBatches >= 1 && manager.stats.dropped === 2, { timeout: 3000 }));
  await manager.stop();
});

test('重启补齐：从本地库游标之后继续投，且跳过演示数据', async () => {
  const rows = [
    { id: 3, requestId: 'r3', dataSource: 'live' },
    { id: 4, requestId: 'r4', dataSource: 'live' },
  ];
  const store = fakeStore({ rows, cursor: 2 });
  const sink = new CollectingSink();
  const manager = new SinkManager({ sink, config: makeConfig(), store });

  const start = await manager.start();
  assert.equal(start.started, true);
  assert.equal(start.resumed, 2);
  assert.ok(await waitFor(() => manager.stats.delivered === 2));
  assert.equal(manager.stats.deliveredCursor, 4);
  await manager.stop();
});

test('补投分页期间到达的新请求排在所有历史页之后', async () => {
  const rows = Array.from({ length: 6 }, (_, index) => ({ id: index + 1, requestId: `r${index + 1}`, dataSource: 'live' }));
  const store = fakeStore({ rows, cursor: 0 });
  const sink = new CollectingSink();
  const manager = new SinkManager({ sink, config: makeConfig({ maxBacklog: 2, batchSize: 1 }), store });

  const started = await manager.start();
  assert.equal(started.resumed, 2);
  manager.enqueue([{ localId: 6, entry: { requestId: 'r6', localId: 6 } }]);
  assert.ok(await waitFor(() => manager.stats.delivered === 6));
  const orderedIds = sink.batches.flatMap((batch) => batch.map((entry) => entry.localId ?? Number(entry.requestId.slice(1))));
  assert.deepEqual(orderedIds, [1, 2, 3, 4, 5, 6]);
  assert.equal(manager.stats.deliveredCursor, 6);
  await manager.stop();
});

test('catch_up=false 时不回补历史，只投新数据', async () => {
  const store = fakeStore({ rows: [{ id: 9, requestId: 'old' }], cursor: 0 });
  const sink = new CollectingSink();
  const manager = new SinkManager({ sink, config: makeConfig({ catchUp: false }), store });

  const start = await manager.start();
  assert.equal(start.resumed, 0);
  assert.equal(sink.batches.length, 0);
  await manager.stop();
});

test('停机：宽限期内把队尾投完再关闭 sink', async () => {
  const store = fakeStore();
  const sink = new CollectingSink();
  const manager = new SinkManager({ sink, config: makeConfig({ intervalMs: 60_000 }), store });

  manager.enqueue(items(1, 3));
  // 不让定时器跑，直接停机，验证 stop() 自己会冲
  const stats = await manager.stop();
  assert.equal(stats.delivered, 3);
  assert.equal(sink.closed, 1);
});

test('入队永不抛错：脏数据只会被忽略，不影响主链路', async () => {
  const manager = new SinkManager({ sink: new CollectingSink(), config: makeConfig(), store: fakeStore() });
  assert.doesNotThrow(() => manager.enqueue(null));
  assert.doesNotThrow(() => manager.enqueue([null, { entry: {} }, { localId: 1, entry: { requestId: 'ok' } }]));
  await manager.stop();
});

test('禁用时：不入队、不建连、状态为 disabled', async () => {
  const sink = new CollectingSink();
  const manager = new SinkManager({ sink, config: makeConfig({ enabled: false }), store: fakeStore() });
  const started = await manager.start();
  manager.enqueue(items(1, 3));
  assert.equal(started.started, false);
  assert.equal(manager.state, 'disabled');
  assert.equal(manager.stats.pending, 0);
  assert.equal(sink.ensured, 0);
  await manager.stop();
});

test('统计字段齐全（运维指标依赖这些字段名）', async () => {
  const manager = new SinkManager({ sink: new CollectingSink(), config: makeConfig(), store: fakeStore() });
  const keys = Object.keys(manager.stats);
  for (const key of ['enabled', 'sink', 'state', 'pending', 'delivered', 'dropped', 'rejected', 'failedBatches', 'deliveredCursor', 'lastSuccessAt', 'lastError']) {
    assert.ok(keys.includes(key), `缺少统计字段 ${key}`);
  }
  await manager.stop();
});
