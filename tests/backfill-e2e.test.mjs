/**
 * 出站补投端到端：计量 → 本地 SQLite → 框架引擎 → 客户 sink。
 *
 * 这条链路是"框架 + 二次开发"的核心承诺，所以用真库、真 sink 跑一遍，
 * 而不是只测引擎的单元行为（那部分在 sink-contract.test.mjs）。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { createStore } from '../src/store/index.mjs';
import { MeteringService } from '../src/metering.mjs';
import { SinkManager, loadSink } from '../src/sink/manager.mjs';
import { NdjsonFileSink } from '../src/sink/example.mjs';
import { isoNow } from '../src/util.mjs';

const ROOT = process.cwd();
let tmpDir;
let config;
let db;
let store;
let manager;
let metering;
let ndjson;

function entry(i, overrides = {}) {
  const now = isoNow();
  return {
    requestId: `e2e-${i}`,
    tenantId: 't001',
    userId: 'u001',
    businessId: 'b001',
    modelId: 'm1',
    protocol: 'openai',
    stream: false,
    inputTokens: 10 * i,
    outputTokens: i,
    status: 'success',
    usageSource: 'observed',
    latencyMs: 100 + i,
    createdAt: now,
    completedAt: now,
    dataSource: 'live',
    ...overrides,
  };
}

async function waitFor(predicate, { timeout = 4000, interval = 20 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return false;
}

before(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'sg-backfill-e2e-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'blank' });
  config = loadConfig({ rootDir: ROOT, profile: 'blank' });
  config.storage.path = path.join(tmpDir, 'gateway.db');
  config.bootstrap.models = [];
  config.bootstrap.services = [];
  config.aggregation.incremental = true;
  config.storage.flushIntervalMs = 0; // 同步刷盘，便于断言
  config.backfill.enabled = true;
  config.backfill.sink = './src/sink/example.mjs';
  config.backfill.batchSize = 2;
  config.backfill.intervalMs = 20;
  config.backfill.timeoutMs = 2000;
  config.backfill.catchUp = true;
  config.backfill.deadLetterPath = path.join(tmpDir, 'dead.ndjson');

  db = openDatabase({ file: config.storage.path });
  store = createStore({ driver: 'sqlite', db, config });

  store.createTenant({ id: 't001', name: '租户一' });
  store.createUser({ id: 'u001', tenantId: 't001', name: '用户' });
  store.createBusiness({ id: 'b001', tenantId: 't001', name: '业务' });
  store.createModel({ id: 'm1', backendModel: 'M1' });

  ndjson = path.join(tmpDir, 'out.ndjson');
  manager = new SinkManager({ sink: new NdjsonFileSink({ file: ndjson }), config, store });
  await manager.start();

  metering = new MeteringService({
    store,
    config,
    onFlushed: (items) => manager.enqueue(items),
  });
});

after(async () => {
  try {
    metering?.close();
  } catch {
    /* ignore */
  }
  try {
    await manager?.stop();
  } catch {
    /* ignore */
  }
  try {
    closeDatabase(db);
  } catch {
    /* ignore */
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

test('链路：请求流水落本地库后，被异步推到客户 sink，游标跟着前进', async () => {
  for (let i = 1; i <= 3; i += 1) metering.record(entry(i));
  metering.flush(); // flushIntervalMs=0 → 同步刷盘并触发 onFlushed

  assert.equal(store.countRequestLogs({}), 3, '本地库必须先落住');
  assert.ok(await waitFor(() => manager.stats.delivered === 3), '三条都应被投递');

  const lines = readFileSync(ndjson, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((row) => row.requestId).sort(), ['e2e-1', 'e2e-2', 'e2e-3']);
  assert.equal(lines[0].tenantId, 't001', '投递的应该是完整流水，而不是投影');
  assert.equal(manager.stats.deliveredCursor, 3);
  assert.equal(store.getSinkCursor(manager.stats.sink), 3, '游标必须落库');
});

test('演示数据不参与补投：seed 流水不会出现在客户库里', async () => {
  const before = manager.stats.delivered;
  metering.record(entry(99, { dataSource: 'seed' }));
  metering.flush();
  await waitFor(() => false, { timeout: 200 }); // 给引擎一点时间，确认它没有多投
  assert.equal(manager.stats.delivered, before, 'seed 数据不应被投递');
  assert.equal(manager.stats.ignored, 1, 'seed 数据应被显式忽略并计数');
  assert.equal(store.listUndeliveredLogs({ afterId: 0, limit: 100 }).some((r) => r.requestId === 'e2e-99'), false);
});

test('重启续投：游标之后的流水在下次启动时补齐', async () => {
  // 制造"上次没投完"的现场：直接写库（不经过计量），游标停在原地
  const now = isoNow();
  store.insertRequestLog({
    requestId: 'restart-1', tenantId: 't001', userId: 'u001', businessId: 'b001',
    modelId: 'm1', status: 'success', createdAt: now, completedAt: now, dataSource: 'live',
  });
  const cursorBefore = store.getSinkCursor(manager.stats.sink);

  // 新进程的等价物：同一份库、同一个 sink，重新 start()
  await manager.stop();
  const restarted = new SinkManager({ sink: new NdjsonFileSink({ file: ndjson }), config, store });
  const started = await restarted.start();
  assert.ok(started.resumed >= 1, '应当从本地库补齐游标之后的流水');
  assert.ok(await waitFor(() => restarted.stats.delivered >= 1));
  assert.ok(restarted.stats.deliveredCursor > cursorBefore);
  await restarted.stop();

  // 收尾：把主 manager 的 sink 重新打开，避免 after() 里报错
  manager = restarted;
});

test('加载客户 sink：模块路径可用，且必须满足端口契约', async () => {
  const loaded = await loadSink({ backfill: { sink: './src/sink/example.mjs' } }, { rootDir: ROOT });
  assert.equal(typeof loaded.describe, 'function');
  assert.equal(loaded.describe().id, 'ndjson-file');
  assert.equal(typeof loaded.write, 'function');

  await assert.rejects(
    () => loadSink({ backfill: { sink: './src/sink/does-not-exist.mjs' } }, { rootDir: ROOT }),
  );
});
