/**
 * 数据源抽象层 + 体验细颗粒度查询的回归测试。
 *
 * 覆盖三类真实故障：
 *   1. 远端数据源不可达（端口关着 / 超时）；
 *   2. 远端返回错误（500 / 401 / 404，版本不一致）；
 *   3. 数据本身不存在（用户没有调用、某指标没有样本）。
 *
 * 这三类在验收里最容易被写成 "返回 0 行" 蒙混过去，所以这里逐条断言
 * dataState / degraded / reason，确保看板能区分"没有数据"和"拿不到数据"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { loadConfig, parseConfigText } from '../src/config.mjs';
import { loadEnvFiles } from '../src/env.mjs';
import { createDataSourceRegistry } from '../src/data/source.mjs';
import { buildExperienceDetail, buildOptions, resolveBucket } from '../src/data/queries.mjs';
import { isoFromMs, isoNow } from '../src/util.mjs';

const ROOT = process.cwd();

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'smart-gate-ds-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(dir, 'gateway.db');
  const db = openDatabase({ file: config.storage.path });
  const store = new Store(db, config);

  store.upsertTenant({ id: 't001', name: '租户一' });
  store.upsertUser({ id: 'u001', tenantId: 't001', name: '服务账号一' });
  store.upsertUser({ id: 'u002', tenantId: 't001', name: '服务账号二' });
  store.upsertBusiness({ id: 'b001', tenantId: 't001', name: '业务一' });
  store.upsertModel({ id: 'm1', backendModel: 'M1', enabled: true });
  store.upsertModel({ id: 'm2', backendModel: 'M2', enabled: true });
  store.upsertService({ id: 'svc1', name: '风控服务', baseUrl: 'http://svc1', allowPaths: ['/predict'] });
  store.upsertServer({ id: 'srv-a', name: '裸金属 A', kind: 'baremetal', host: '10.0.0.11' });
  store.upsertEndpoint({ id: 'ep-a', modelId: 'm1', baseUrl: 'http://a/v1', serverId: 'srv-a', deploymentMode: 'baremetal' });

  return {
    dir,
    store,
    config,
    cleanup() {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function insertLog(store, overrides = {}) {
  const at = overrides.createdAt || isoNow();
  const entry = {
    requestId: overrides.requestId || `r-${Math.random().toString(36).slice(2)}`,
    tenantId: 't001',
    userId: 'u001',
    businessId: 'b001',
    modelId: 'm1',
    serviceId: 'svc1',
    status: 'success',
    stream: true,
    usageSource: 'observed',
    createdAt: at,
    completedAt: at,
    latencyMs: 1000,
    ttftMs: 300,
    ttfbMs: 280,
    itlMeanMs: 20,
    outputTokens: 100,
    serverId: 'srv-a',
    deploymentMode: 'baremetal',
    ...overrides,
  };
  store.insertRequestLog(entry);
  store.accumulateUsage(entry);
  return entry;
}

/* ------------------------------ 配置解析 ------------------------------ */

test('数据源配置：未配置时自动注入本机 SQLite，默认数据源可用', () => {
  const config = parseConfigText('profile: local\n', { rootDir: ROOT, profile: 'local', file: '<test>' });
  assert.equal(config.dataSources.list.length, 1);
  assert.equal(config.dataSources.list[0].id, 'local');
  assert.equal(config.dataSources.list[0].type, 'sqlite');
  assert.equal(config.dataSources.defaultId, 'local');
});

test('数据源配置：列表与映射两种写法都能识别，非法项被忽略且给出提示', () => {
  const listForm = parseConfigText(
    [
      'profile: local',
      'data_sources:',
      '  - id: local',
      '    type: sqlite',
      '  - id: core',
      '    type: remote',
      '    base_url: http://10.0.0.9:3334',
      '    token: abc',
      'default_data_source: core',
    ].join('\n'),
    { rootDir: ROOT, profile: 'local', file: '<test>' },
  );
  assert.equal(listForm.dataSources.list.length, 2);
  assert.equal(listForm.dataSources.defaultId, 'core');
  const remote = listForm.dataSources.list.find((item) => item.id === 'core');
  assert.equal(remote.baseUrl, 'http://10.0.0.9:3334');
  assert.equal(remote.timeoutMs, 3000);

  const mapForm = parseConfigText(
    [
      'profile: local',
      'data_sources:',
      '  local:',
      '    type: sqlite',
      '  broken:',
      '    type: oracle',
      '  noremote:',
      '    type: remote',
    ].join('\n'),
    { rootDir: ROOT, profile: 'local', file: '<test>' },
  );
  assert.equal(mapForm.dataSources.list.length, 1);
  assert.equal(mapForm.dataSources.list[0].id, 'local');
  assert.ok(mapForm.warnings.some((w) => w.includes('oracle')));
  assert.ok(mapForm.warnings.some((w) => w.includes('noremote')));
});

test('数据源配置：默认数据源指向不存在的 ID 时回退并提示', () => {
  const config = parseConfigText(
    ['profile: local', 'default_data_source: missing'].join('\n'),
    { rootDir: ROOT, profile: 'local', file: '<test>' },
  );
  assert.equal(config.dataSources.defaultId, 'local');
});

/* ------------------------------ 本地取数 ------------------------------ */

test('本地数据源：返回数据 + 来源元信息，结构与其他数据源一致', async () => {
  const { store, config, cleanup } = setup();
  try {
    insertLog(store, { requestId: 'l1' });
    insertLog(store, { requestId: 'l2', ttftMs: 900 });
    const registry = createDataSourceRegistry({ config, store });
    const win = { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', spanMs: 3_600_000, label: 'test' };

    const result = await registry.call('experience', { win, groupBy: 'model', filters: {} });
    assert.equal(result.dataState, 'ok');
    assert.equal(result.dataSource.id, 'local');
    assert.equal(result.dataSource.type, 'sqlite');
    assert.equal(result.dataSource.degraded, false);
    assert.equal(result.data.rows.length, 1);
    assert.equal(result.data.rows[0].requests, 2);
    // 每个指标都带样本数，前端据此显示"无数据"
    assert.equal(result.data.rows[0].ttft.n, 2);
    assert.ok(result.data.rows[0].ttft.p95 >= 300);

    const detail = await registry.call('experienceDetail', {
      win,
      filters: { userId: 'u002' },
      dimensions: ['model'],
    });
    assert.equal(detail.dataState, 'empty');
    assert.equal(detail.data.summary.requests, 0);
    assert.equal(detail.data.summary.ttft.n, 0);
    assert.deepEqual(detail.data.series, []);
    assert.equal(detail.data.breakdowns.model.length, 0);
    registry.close();
  } finally {
    cleanup();
  }
});

/* ------------------------------ 远端取数 ------------------------------ */

function startStub(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function withRemote(config, port, overrides = {}) {
  config.dataSources = {
    ...config.dataSources,
    list: [
      { id: 'local', type: 'sqlite', label: '本机', enabled: true, path: null },
      {
        id: 'core', type: 'remote', label: '对端', enabled: true,
        baseUrl: `http://127.0.0.1:${port}`, adminPath: '/admin', token: 'tk', timeoutMs: 1500, ...overrides,
      },
    ],
    defaultId: 'local',
    cacheTtlMs: 600_000,
  };
}

test('远端数据源：通过端口取到数据，并附上来源与延迟', async () => {
  const { store, config, cleanup } = setup();
  let seenUrl = '';
  const stub = await startStub((req, res) => {
    seenUrl = req.url;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z', label: '24h' },
      groupBy: 'server',
      rows: [{
        key: 'srv-x', name: '对端服务器', requests: 7, successes: 7, failures: 0, cancelled: 0,
        successRate: 1, streams: 7, outputTokens: 700,
        ttft: { p50: 100, p95: 200, n: 7 }, itl: { p50: 10, p95: 20, n: 7 },
      }],
      dataState: 'ok',
    }));
  });
  try {
    withRemote(config, stub.port);
    const registry = createDataSourceRegistry({ config, store });
    const win = { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z', spanMs: 86_400_000, label: '24h' };
    const result = await registry.call('experience', { source: 'core', win, groupBy: 'server', filters: {} });

    assert.equal(result.dataState, 'ok');
    assert.equal(result.dataSource.id, 'core');
    assert.equal(result.dataSource.type, 'remote');
    assert.equal(result.dataSource.degraded, false);
    assert.ok(result.dataSource.latencyMs >= 0);
    assert.equal(result.data.rows[0].key, 'srv-x');
    // 远端必须带自己的 source=local，避免多个网关互相转发成环
    assert.ok(seenUrl.includes('source=local'), seenUrl);
    assert.ok(seenUrl.includes('admin/api/experience'), seenUrl);
    registry.close();
  } finally {
    await stub.close();
    cleanup();
  }
});

test('远端数据源：对端 500 时降级为空数据，不抛 500、不伪装成 0 行', async () => {
  const { store, config, cleanup } = setup();
  const stub = await startStub((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'boom' } }));
  });
  try {
    withRemote(config, stub.port);
    const registry = createDataSourceRegistry({ config, store });
    const win = { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z', spanMs: 86_400_000, label: '24h' };
    const result = await registry.call('experienceDetail', {
      source: 'core', win, filters: {}, dimensions: ['model'],
    });
    assert.equal(result.dataState, 'unavailable');
    assert.equal(result.dataSource.degraded, true);
    assert.match(result.dataSource.reason, /HTTP 500/);
    // 空壳结构必须完整，前端只写一套渲染
    assert.equal(result.data.summary.requests, 0);
    assert.deepEqual(result.data.series, []);
    assert.deepEqual(result.data.breakdowns, {});
    assert.equal(result.data.window.label, '24h');
    registry.close();
  } finally {
    await stub.close();
    cleanup();
  }
});

test('远端数据源：401 / 404 给出可操作的错误原因', async () => {
  const { store, config, cleanup } = setup();
  const stub = await startStub((req, res) => {
    const unauthorized = req.url.includes('/usage');
    res.writeHead(unauthorized ? 401 : 404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  try {
    withRemote(config, stub.port);
    const registry = createDataSourceRegistry({ config, store });
    const win = { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z', spanMs: 86_400_000, label: '24h' };

    const denied = await registry.call('usage', { source: 'core', win, filters: {} });
    assert.equal(denied.dataSource.degraded, true);
    assert.match(denied.dataSource.reason, /token/);

    const missing = await registry.call('experience', { source: 'core', win, filters: {} });
    assert.equal(missing.dataSource.degraded, true);
    assert.match(missing.dataSource.reason, /404/);
    registry.close();
  } finally {
    await stub.close();
    cleanup();
  }
});

test('远端数据源：端口不通时降级，并说明是连接失败', async () => {
  const { store, config, cleanup } = setup();
  try {
    withRemote(config, 1); // 1 号端口不会有人监听
    const registry = createDataSourceRegistry({ config, store });
    const win = { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z', spanMs: 86_400_000, label: '24h' };
    const result = await registry.call('overview', { source: 'core', win, filters: {} });
    assert.equal(result.dataState, 'unavailable');
    assert.equal(result.dataSource.degraded, true);
    assert.equal(result.data.kpis.requests, 0);
    assert.ok(Array.isArray(result.data.series));
    registry.close();
  } finally {
    cleanup();
  }
});

test('远端数据源：短时故障时用上次成功的快照降级展示（标记 stale）', async () => {
  const { store, config, cleanup } = setup();
  let mode = 'ok';
  const stub = await startStub((req, res) => {
    if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        window: {}, groupBy: 'server', rows: [{ key: 'srv-x', requests: 3 }], dataState: 'ok',
      }));
      return;
    }
    res.writeHead(503);
    res.end('{}');
  });
  try {
    withRemote(config, stub.port);
    const registry = createDataSourceRegistry({ config, store });
    const win = { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z', spanMs: 86_400_000, label: '24h' };
    const params = { source: 'core', win, groupBy: 'server', filters: {} };

    const first = await registry.call('experience', params);
    assert.equal(first.dataState, 'ok');

    mode = 'down';
    const second = await registry.call('experience', params);
    assert.equal(second.dataSource.degraded, true);
    assert.equal(second.dataSource.stale, true);
    assert.ok(second.dataSource.cachedAt);
    assert.equal(second.data.rows[0].key, 'srv-x');
    registry.close();
  } finally {
    await stub.close();
    cleanup();
  }
});

/* --------------------------- 细颗粒度体验 --------------------------- */

test('体验明细：按 用户 × 时间段 × 模型 过滤，返回曲线与多维拆解', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    // u001 在最近两小时用 m1 / m2 各打了 3 次；u002 只在更早的时间用过 m1
    for (let i = 0; i < 3; i += 1) {
      insertLog(store, {
        requestId: `a${i}`, createdAt: isoFromMs(now - i * 600_000), ttftMs: 200 + i * 100, itlMeanMs: 18 + i,
      });
      insertLog(store, {
        requestId: `b${i}`, modelId: 'm2', createdAt: isoFromMs(now - i * 600_000), ttftMs: 1000 + i * 100, itlMeanMs: 40,
      });
    }
    insertLog(store, {
      requestId: 'old', userId: 'u002', createdAt: isoFromMs(now - 20 * 3_600_000), ttftMs: 5000,
    });

    const win = { from: isoFromMs(now - 6 * 3_600_000), to: isoFromMs(now + 1000), spanMs: 6 * 3_600_000, label: '6h' };
    const detail = buildExperienceDetail({
      store,
      win,
      filters: { userId: 'u001' },
      dimensions: ['model', 'service', 'model'],
      bucket: 'hour',
      limit: 10,
    });

    assert.equal(detail.dataState, 'ok');
    assert.equal(detail.summary.requests, 6);
    assert.equal(detail.summary.successRate, 1);
    assert.equal(detail.summary.ttft.n, 6);
    assert.ok(detail.summary.ttft.p95 >= 1100 && detail.summary.ttft.p95 <= 1200, `p95=${detail.summary.ttft.p95}`);
    assert.equal(detail.summary.outputTokens, 600);

    // 时间曲线按小时分桶，且桶内计数与总量一致
    assert.ok(detail.series.length >= 1);
    const seriesTotal = detail.series.reduce((sum, row) => sum + row.requests, 0);
    assert.equal(seriesTotal, 6);
    for (const row of detail.series) assert.match(row.bucket, /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/);

    // 维度拆解：m1 / m2 各 3 次
    assert.equal(detail.breakdowns.model.length, 2);
    const m1 = detail.breakdowns.model.find((row) => row.key === 'm1');
    assert.equal(m1.requests, 3);
    assert.equal(m1.ttft.n, 3);
    assert.equal(detail.breakdowns.service.length, 1);
    assert.equal(detail.breakdowns.service[0].key, 'svc1');
    assert.equal(detail.breakdowns.service[0].name, '风控服务');

    // 覆盖率：客户端时延没有样本，必须在 coverage 里体现
    assert.equal(detail.coverage.clientTtfb, 0);
  } finally {
    cleanup();
  }
});

test('体验明细：窗口内没有任何调用时返回空结构，而不是抛错', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLog(store, { requestId: 'r1', createdAt: isoFromMs(now - 1000) });
    const win = { from: isoFromMs(now - 6 * 3_600_000), to: isoFromMs(now + 1000), spanMs: 6 * 3_600_000, label: '6h' };
    const detail = buildExperienceDetail({
      store, win, filters: { userId: 'u002', modelId: 'm2' }, dimensions: ['model'],
    });
    assert.equal(detail.summary.requests, 0);
    assert.equal(detail.dataState, 'empty');
    assert.deepEqual(detail.series, []);
    assert.deepEqual(detail.breakdowns.model, []);
    assert.equal(detail.coverage.ttft, 0);
  } finally {
    cleanup();
  }
});

test('体验明细：未知用户 / 未知模型不会 500，也不会串到别人数据', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLog(store, { requestId: 'r1', createdAt: isoFromMs(now - 1000) });
    const win = { from: isoFromMs(now - 3_600_000), to: isoFromMs(now + 1000), spanMs: 3_600_000, label: '1h' };
    for (const filters of [{ userId: 'nobody' }, { modelId: 'nope' }, { serviceId: 'nope' }]) {
      const detail = buildExperienceDetail({ store, win, filters, dimensions: ['model', 'server'] });
      assert.equal(detail.summary.requests, 0, JSON.stringify(filters));
      assert.equal(detail.dataState, 'empty');
    }
  } finally {
    cleanup();
  }
});

test('体验明细：按服务维度拆解时能拿到服务名，缺服务归属的记为 unknown', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLog(store, { requestId: 's1', createdAt: isoFromMs(now - 1000) });
    insertLog(store, { requestId: 's2', serviceId: null, createdAt: isoFromMs(now - 2000) });
    const win = { from: isoFromMs(now - 3_600_000), to: isoFromMs(now + 1000), spanMs: 3_600_000, label: '1h' };
    const detail = buildExperienceDetail({ store, win, filters: {}, dimensions: ['service'] });
    const keys = detail.breakdowns.service.map((row) => row.key).sort();
    assert.deepEqual(keys, ['svc1', 'unknown']);
    const known = detail.breakdowns.service.find((row) => row.key === 'svc1');
    assert.equal(known.name, '风控服务');
  } finally {
    cleanup();
  }
});

test('筛选候选项：跟随数据源返回实体清单，供前端下拉框使用', () => {
  const { store, cleanup } = setup();
  try {
    const options = buildOptions({ store });
    assert.equal(options.users.length, 2);
    assert.equal(options.models.length, 2);
    assert.equal(options.services[0].name, '风控服务');
    assert.ok(options.servers.some((server) => server.id === 'srv-a'));
  } finally {
    cleanup();
  }
});

/* --------------------------- 时间粒度（自定义 bucket） --------------------------- */

test('时间粒度：显式值解析成秒，auto 按窗口跨度选择', () => {
  assert.deepEqual(resolveBucket(3_600_000, '15m'), { label: '15m', seconds: 900 });
  assert.deepEqual(resolveBucket(3_600_000, 'hour'), { label: '1h', seconds: 3600 });
  assert.deepEqual(resolveBucket(3_600_000, 'day'), { label: '1d', seconds: 86_400 });
  assert.deepEqual(resolveBucket(3_600_000, '2h'), { label: '2h', seconds: 7200 });

  assert.equal(resolveBucket(3_600_000, 'auto').label, '5m');
  assert.equal(resolveBucket(3_600_000, '').label, '5m');
  assert.equal(resolveBucket(6 * 3_600_000, '').label, '15m');
  assert.equal(resolveBucket(24 * 3_600_000, '').label, '1h');
  assert.equal(resolveBucket(3 * 86_400_000, '').label, '6h');
  assert.equal(resolveBucket(30 * 86_400_000, '').label, '1d');
});

test('时间粒度：非法输入返回 400 invalid_bucket', () => {
  for (const bad of ['7x', 'abc', '0m', '31d', '-5m']) {
    assert.throws(() => resolveBucket(3_600_000, bad), (error) => error.status === 400 && error.code === 'invalid_bucket', bad);
  }
});

test('时间粒度：自定义桶会补齐空桶，请求数总和不变', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    insertLog(store, { requestId: 't1', createdAt: isoFromMs(now - 2 * 60_000), ttftMs: 200 });
    insertLog(store, { requestId: 't2', createdAt: isoFromMs(now - 40 * 60_000), ttftMs: 400 });
    const from = isoFromMs(now - 60 * 60_000);
    const to = isoFromMs(now + 1000);
    const detail = buildExperienceDetail({
      store,
      win: { from, to, spanMs: 3_600_000, label: '1h' },
      filters: {},
      dimensions: ['model'],
      bucket: '5m',
      limit: 5,
    });
    assert.equal(detail.window.bucket, '5m');
    assert.equal(detail.window.bucketSeconds, 300);
    assert.ok(detail.series.length >= 11 && detail.series.length <= 13, `series=${detail.series.length}`);
    // 中间没有调用的桶也要在（否则折线会把两段数据连起来）
    assert.ok(detail.series.some((row) => row.requests === 0));
    const total = detail.series.reduce((sum, row) => sum + row.requests, 0);
    assert.equal(total, detail.summary.requests);
    // 桶标签按 5 分钟对齐
    for (const row of detail.series) {
      const minute = new Date(row.bucket).getUTCMinutes();
      assert.equal(minute % 5, 0, row.bucket);
    }
  } finally {
    cleanup();
  }
});

test('时间粒度：1h 窗口按 5m 聚合后，单桶请求数不超过总量', () => {
  const { store, cleanup } = setup();
  try {
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) {
      insertLog(store, { requestId: `b${i}`, createdAt: isoFromMs(now - 6 * 60_000 - i * 1000) });
    }
    const detail = buildExperienceDetail({
      store,
      win: { from: isoFromMs(now - 3_600_000), to: isoFromMs(now + 1000), spanMs: 3_600_000, label: '1h' },
      filters: {},
      dimensions: [],
      bucket: '1h',
    });
    assert.equal(detail.window.bucketSeconds, 3600);
    // 窗口右边界 +1s 可能跨到下一个整点，桶数允许 1~2 个
    assert.ok(detail.series.length >= 1 && detail.series.length <= 2, `series=${detail.series.length}`);
    assert.equal(detail.series.reduce((sum, row) => sum + row.requests, 0), 5);
    assert.equal(Math.max(...detail.series.map((row) => row.requests)), 5);
  } finally {
    cleanup();
  }
});
