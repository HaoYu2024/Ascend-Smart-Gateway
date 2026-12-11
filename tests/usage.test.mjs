/**
 * 用量分析的回归测试（V0.13.3）。
 *
 * 这一层最容易出的问题不是"报错"，而是"数字看起来正常但对不上"：
 *   * 曲线来自 usage_hourly，表格来自 request_logs —— 数据导入后曲线空了、表格还有；
 *   * 合计把表格 Top N 行加起来 —— 分组一多，合计就比真实值小；
 *   * 成功率用截断后的行算 —— 98% 的分组一多，页面会显示 99.9%。
 *
 * 因此断言全部围绕"同一个窗口内，合计 / 曲线 / 分组三份数字必须自洽"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { loadConfig } from '../src/config.mjs';
import { loadEnvFiles } from '../src/env.mjs';
import { buildUsage } from '../src/data/queries.mjs';
import { createDataSourceRegistry } from '../src/data/source.mjs';
import { normalizeLimit } from '../src/guard.mjs';
import { isoFromMs } from '../src/util.mjs';

const ROOT = process.cwd();
const HOUR = 3_600_000;

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'smart-gate-usage-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(dir, 'gateway.db');
  const db = openDatabase({ file: config.storage.path });
  const store = new Store(db, config);

  store.upsertTenant({ id: 't001', name: '租户一' });
  store.upsertTenant({ id: 't002', name: '租户二' });
  store.upsertUser({ id: 'u001', tenantId: 't001', name: '账号一' });
  store.upsertUser({ id: 'u002', tenantId: 't002', name: '账号二' });
  store.upsertBusiness({ id: 'b001', tenantId: 't001', name: '业务一' });
  store.upsertBusiness({ id: 'b002', tenantId: 't002', name: '业务二' });
  store.upsertModel({ id: 'm1', backendModel: 'M1', enabled: true });
  store.upsertModel({ id: 'm2', backendModel: 'M2', enabled: true });
  store.upsertService({ id: 'svc1', name: '风控服务', baseUrl: 'http://svc1', allowPaths: ['/predict'] });
  store.upsertServer({ id: 'srv-a', name: '裸金属 A', kind: 'baremetal', host: '10.0.0.11' });

  return {
    dir, store, config,
    cleanup() {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 只写流水，不写聚合表：模拟"数据来自导入/恢复/同步"的库 */
function insertLogOnly(store, overrides = {}) {
  const at = overrides.createdAt || isoFromMs(Date.now() - 1000);
  const entry = {
    requestId: overrides.requestId || `r-${Math.random().toString(36).slice(2)}`,
    tenantId: 't001',
    userId: 'u001',
    businessId: 'b001',
    modelId: 'm1',
    serviceId: 'svc1',
    serverId: 'srv-a',
    deploymentMode: 'baremetal',
    status: 'success',
    stream: true,
    usageSource: 'observed',
    createdAt: at,
    completedAt: at,
    latencyMs: 1000,
    ttftMs: 300,
    inputTokens: 100,
    outputTokens: 50,
    ...overrides,
  };
  store.insertRequestLog(entry);
  return entry;
}

function insertLog(store, overrides = {}) {
  const entry = insertLogOnly(store, overrides);
  store.accumulateUsage(entry);
  return entry;
}

function windowOf(hours = 24) {
  const to = Date.now() + 1000;
  const from = to - hours * HOUR;
  return {
    from: isoFromMs(from),
    to: isoFromMs(to),
    spanMs: hours * HOUR,
    label: hours === 24 ? '24h' : `${hours}h`,
  };
}

/* ------------------------------ 真实数据来源 ------------------------------ */

test('用量分析：聚合表为空（导入库）时仍然从 request_logs 渲染出曲线与合计', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLogOnly(store, { requestId: 'a1', createdAt: isoFromMs(now - 2 * HOUR), totalTokens: 0, inputTokens: 400, outputTokens: 100 });
    insertLogOnly(store, { requestId: 'a2', createdAt: isoFromMs(now - 1 * HOUR), inputTokens: 200, outputTokens: 50 });
    insertLogOnly(store, { requestId: 'a3', createdAt: isoFromMs(now - 30 * 60_000), inputTokens: 100, outputTokens: 10 });

    // 聚合表确实是空的（真实故障场景）
    assert.equal(store.get('select count(*) c from usage_hourly').c, 0);

    const usage = buildUsage({ store, win: windowOf(24), groupBy: 'business', limit: 20 });
    assert.equal(usage.dataState, 'ok');
    assert.equal(usage.totals.requests, 3);
    assert.equal(usage.totals.inputTokens, 700);
    assert.equal(usage.totals.outputTokens, 160);
    assert.equal(usage.totals.totalTokens, 860);
    assert.ok(usage.series.length >= 3);
    assert.equal(usage.series.reduce((sum, row) => sum + row.requests, 0), 3);
    assert.equal(usage.rows.length, 1);
    assert.equal(usage.rows[0].name, '业务一');
    assert.equal(usage.path, 'logs');
    // 分位来自同一窗口的原始流水
    assert.equal(usage.totals.ttft.n, 3);
    assert.ok(usage.totals.ttft.p95 >= 300);
  } finally {
    cleanup();
  }
});

test('用量分析：合计是整窗口精确值，不受 Top N 截断影响', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) {
      store.upsertBusiness({ id: `bx${i}`, tenantId: 't001', name: `业务${i}` });
    }
    // 每个业务 2 次调用，Token 依次递增；limit=2 只能看到前两个
    for (let i = 0; i < 5; i += 1) {
      for (let n = 0; n < 2; n += 1) {
        insertLog(store, {
          requestId: `g${i}-${n}`,
          businessId: `bx${i}`,
          createdAt: isoFromMs(now - (i + n + 1) * 60_000),
          inputTokens: 100 * (i + 1),
          outputTokens: 10 * (i + 1),
        });
      }
    }
    const usage = buildUsage({ store, win: windowOf(24), groupBy: 'business', limit: 2 });
    assert.equal(usage.rows.length, 2);
    assert.equal(usage.rows[0].key, 'bx4');
    // 合计 = 所有 10 次调用，而不是这两行之和
    assert.equal(usage.totals.requests, 10);
    const rowRequests = usage.rows.reduce((sum, row) => sum + row.requests, 0);
    assert.equal(rowRequests, 4);
    assert.ok(usage.totals.totalTokens > usage.rows.reduce((sum, row) => sum + row.totalTokens, 0));
    assert.ok(usage.notes.some((note) => note.includes('只列出') && note.includes('精确值')), usage.notes.join('|'));
    assert.equal(usage.totals.successRate, 1);
  } finally {
    cleanup();
  }
});

test('用量分析：失败/取消计入合计与成功率，口径与请求流水一致', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLog(store, { requestId: 'ok1', createdAt: isoFromMs(now - 60_000) });
    insertLog(store, { requestId: 'bad1', status: 'error', createdAt: isoFromMs(now - 120_000) });
    insertLog(store, { requestId: 'bad2', status: 'timeout', createdAt: isoFromMs(now - 180_000) });
    insertLog(store, { requestId: 'cx1', status: 'cancelled', createdAt: isoFromMs(now - 240_000) });
    const usage = buildUsage({ store, win: windowOf(24), groupBy: 'business' });
    assert.equal(usage.totals.requests, 4);
    assert.equal(usage.totals.successes, 1);
    assert.equal(usage.totals.failures, 2);
    assert.equal(usage.totals.cancelled, 1);
    assert.equal(usage.totals.successRate, 0.25);
    // 与请求流水的计数口径对齐
    assert.equal(store.countRequestLogs({ from: windowOf(24).from, to: windowOf(24).to }), 4);
  } finally {
    cleanup();
  }
});

/* ------------------------------ 维度与筛选 ------------------------------ */

test('用量分析：8 个维度都能分组，名称来自实体表，缺失维度记 unknown', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLog(store, { requestId: 'd1', createdAt: isoFromMs(now - 60_000) });
    insertLog(store, { requestId: 'd2', serviceId: null, serverId: null, createdAt: isoFromMs(now - 120_000) });
    const win = windowOf(24);
    const expectations = {
      business: 'b001',
      model: 'm1',
      tenant: 't001',
      user: 'u001',
      service: 'svc1',
      server: 'srv-a',
      endpoint: 'unknown',
      deployment: 'baremetal',
    };
    for (const [groupBy, key] of Object.entries(expectations)) {
      const usage = buildUsage({ store, win, groupBy });
      assert.equal(usage.groupBy, groupBy);
      assert.ok(usage.rows.some((row) => row.key === key), `${groupBy} 缺少 ${key}`);
      assert.equal(usage.rows.reduce((sum, row) => sum + row.requests, 0), 2, groupBy);
    }
    const service = buildUsage({ store, win, groupBy: 'service' });
    assert.equal(service.rows.find((row) => row.key === 'svc1').name, '风控服务');
    assert.equal(service.rows.find((row) => row.key === 'unknown').name, '未归属 / 未知');
  } finally {
    cleanup();
  }
});

test('用量分析：非法维度返回 400，而不是静默返回空表', () => {
  const { store, cleanup } = setup();
  try {
    assert.throws(
      () => buildUsage({ store, win: windowOf(24), groupBy: 'whatever' }),
      (error) => error.status === 400 && error.code === 'invalid_group_by',
    );
  } finally {
    cleanup();
  }
});

test('用量分析：按用户/模型筛选只统计命中行，未知筛选条件返回 empty', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLog(store, { requestId: 'f1', createdAt: isoFromMs(now - 60_000) });
    store.upsertUser({ id: 'u002', tenantId: 't002', name: '账号二' });
    insertLog(store, { requestId: 'f2', userId: 'u002', tenantId: 't002', businessId: 'b002', modelId: 'm2', createdAt: isoFromMs(now - 120_000) });

    const byUser = buildUsage({ store, win: windowOf(24), filters: { userId: 'u002' } });
    assert.equal(byUser.totals.requests, 1);
    assert.equal(byUser.rows[0].key, 'b002');

    const byModel = buildUsage({ store, win: windowOf(24), filters: { modelId: 'm1' } });
    assert.equal(byModel.totals.requests, 1);

    const nobody = buildUsage({ store, win: windowOf(24), filters: { userId: 'nobody' } });
    assert.equal(nobody.dataState, 'empty');
    assert.equal(nobody.totals.requests, 0);
    assert.deepEqual(nobody.series, []);
    assert.deepEqual(nobody.rows, []);
  } finally {
    cleanup();
  }
});

/* ------------------------------ 粒度 ------------------------------ */

test('用量分析：自定义粒度按步长对齐，曲线总和等于合计', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLog(store, { requestId: 'b1', createdAt: isoFromMs(now - 2 * 60_000) });
    insertLog(store, { requestId: 'b2', createdAt: isoFromMs(now - 40 * 60_000) });
    insertLog(store, { requestId: 'b3', createdAt: isoFromMs(now - 90 * 60_000) });
    const usage = buildUsage({ store, win: windowOf(24), groupBy: 'business', requestedBucket: '15m' });
    assert.equal(usage.window.bucket, '15m');
    assert.equal(usage.window.bucketSeconds, 900);
    for (const row of usage.series) {
      assert.equal(new Date(row.bucket).getUTCMinutes() % 15, 0, row.bucket);
      assert.match(row.bucket, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/);
    }
    assert.equal(usage.series.reduce((sum, row) => sum + row.requests, 0), 3);
    assert.equal(usage.totals.requests, 3);
    // 空桶也要补齐，否则折线会把相隔一小时的两段连成一条直线
    assert.ok(usage.series.some((row) => row.requests === 0));
  } finally {
    cleanup();
  }
});

test('用量分析：粒度过细时自动合并到不超过 1500 个点，并说明原因', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLog(store, { requestId: 'p1', createdAt: isoFromMs(now - 60_000) });
    // 14 天 × 1 分钟 = 20160 个点，必须自动合并
    const win = windowOf(14 * 24);
    const usage = buildUsage({ store, win, requestedBucket: '1m' });
    assert.ok(usage.window.bucketSeconds > 60, `bucketSeconds=${usage.window.bucketSeconds}`);
    assert.ok(usage.series.length <= 1500, `points=${usage.series.length}`);
    assert.ok(usage.notes.some((note) => note.includes('自动合并')), usage.notes.join('|'));
    assert.equal(usage.totals.requests, 1);
    assert.equal(usage.series.reduce((sum, row) => sum + row.requests, 0), 1);
  } finally {
    cleanup();
  }
});

test('用量分析：非法粒度返回 400 invalid_bucket', () => {
  const { store, cleanup } = setup();
  try {
    for (const bad of ['7x', 'abc', '0m', '31d', '-5m']) {
      assert.throws(
        () => buildUsage({ store, win: windowOf(24), requestedBucket: bad }),
        (error) => error.status === 400 && error.code === 'invalid_bucket',
        bad,
      );
    }
  } finally {
    cleanup();
  }
});

/* ------------------------------ 取数路径 ------------------------------ */

test('用量分析：非整桶 aggregate 窗口回退明细，保证合计与曲线一致', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    const at = now - 60_000;
    insertLogOnly(store, { requestId: 'agg1', createdAt: isoFromMs(at) });
    const win = { from: isoFromMs(at - 30_000), to: isoFromMs(at + 30_000), spanMs: 60_000, label: '1m' };
    const aggregate = buildUsage({ store, win, path: 'aggregate' });
    const seriesRequests = aggregate.series.reduce((sum, row) => sum + row.requests, 0);
    assert.equal(aggregate.totals.requests, 1);
    assert.equal(aggregate.path, 'aggregate');
    assert.equal(aggregate.dataState, 'ok');
    assert.equal(seriesRequests, aggregate.totals.requests);
    assert.equal(aggregate.totals.ttft.n, 0);
  } finally {
    cleanup();
  }
});

/* ------------------------------ 数据源适配器 ------------------------------ */

test('数据源适配器：注册表能创建 sqlite/remote，缺适配器时给出可操作原因', async () => {
  const { store, config, cleanup } = setup();
  try {
    insertLog(store, { requestId: 'ad1' });
    config.dataSources = {
      ...config.dataSources,
      list: [
        { id: 'local', type: 'sqlite', label: '本机', enabled: true, path: null },
        { id: 'future', type: 'postgres', label: '未来库', enabled: true, options: { dsn: 'postgres://x' } },
        { id: 'weird', type: 'oracle', label: '怪库', enabled: true },
      ],
      defaultId: 'local',
      cacheTtlMs: 0,
    };
    const registry = createDataSourceRegistry({ config, store });
    const win = windowOf(24);

    const local = await registry.call('usage', { source: 'local', win, groupBy: 'business' });
    assert.equal(local.dataState, 'ok');
    assert.equal(local.dataSource.type, 'sqlite');

    const future = await registry.call('usage', { source: 'future', win, groupBy: 'business' });
    assert.equal(future.dataState, 'unavailable');
    assert.equal(future.dataSource.degraded, true);
    assert.equal(future.dataSource.code, 'adapter_missing');
    assert.match(future.dataSource.reason, /postgres/);
    // 空壳结构必须完整，前端只写一套渲染
    assert.deepEqual(future.data.totals.requests, 0);
    assert.deepEqual(future.data.series, []);
    assert.deepEqual(future.data.rows, []);

    const list = registry.list();
    const futureEntry = list.find((item) => item.id === 'future');
    assert.equal(futureEntry.adapter, false);
    assert.equal(futureEntry.reachable, false);
    assert.match(futureEntry.error, /适配器/);
    const localEntry = list.find((item) => item.id === 'local');
    assert.equal(localEntry.adapter, true);
    assert.ok(localEntry.capabilities.kinds.includes('usage'));
    registry.close();
  } finally {
    cleanup();
  }
});

test('分页缺省值：limit 缺失时用 fallback，而不是被 Number(null)=0 变成 1', () => {
  assert.equal(normalizeLimit(null, { fallback: 20 }), 20);
  assert.equal(normalizeLimit(undefined, { fallback: 50 }), 50);
  assert.equal(normalizeLimit('', { fallback: 30 }), 30);
  assert.equal(normalizeLimit('7', { fallback: 20 }), 7);
  assert.equal(normalizeLimit('0', { fallback: 20 }), 1);
  assert.equal(normalizeLimit('abc', { fallback: 20 }), 20);
});
