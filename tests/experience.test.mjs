import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { loadConfig } from '../src/config.mjs';
import { loadEnvFiles } from '../src/env.mjs';
import { isoNow } from '../src/util.mjs';

const ROOT = process.cwd();

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'smart-gate-exp-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(dir, 'gateway.db');
  config.aggregation.incremental = true;
  const db = openDatabase({ file: config.storage.path });
  const store = new Store(db, config);

  store.upsertServer({ id: 'srv-a', name: '裸金属 A', kind: 'baremetal', host: '10.0.0.11', npuModel: '910B', npuCount: 8 });
  store.upsertServer({ id: 'srv-lb', name: '负载均衡', kind: 'vm', host: '10.0.0.100' });

  store.upsertTenant({ id: 't001', name: '租户一' });
  store.upsertUser({ id: 'u001', tenantId: 't001', name: '服务账号' });
  store.upsertBusiness({ id: 'b001', tenantId: 't001', name: '业务一' });
  store.upsertModel({ id: 'm1', backendModel: 'M1', enabled: true });
  store.upsertEndpoint({ id: 'ep-a', modelId: 'm1', baseUrl: 'http://a/v1', serverId: 'srv-a', deploymentMode: 'baremetal' });
  store.upsertEndpoint({ id: 'ep-lb', modelId: 'm1', baseUrl: 'http://lb/v1', serverId: 'srv-lb', deploymentMode: 'loadbalancer' });

  return {
    store, config,
    cleanup() {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function insertLog(store, overrides) {
  const now = isoNow();
  const entry = {
    requestId: overrides.requestId,
    tenantId: 't001', userId: 'u001', businessId: 'b001', modelId: 'm1',
    status: 'success', stream: true, usageSource: 'observed',
    createdAt: now, completedAt: now,
    latencyMs: 1000, ttftMs: 300, ttfbMs: 280, itlMeanMs: 20,
    serverId: 'srv-a', deploymentMode: 'baremetal',
    clientDnsMs: 2, clientConnectMs: 10, clientTtfbMs: 320, clientTotalMs: 1050,
    clientSpeedBps: 50000, timingSource: 'header',
    ...overrides,
  };
  store.insertRequestLog(entry);
  store.accumulateUsage(entry);
}

test('端点保存服务器归属与部署形态', () => {
  const { store, cleanup } = setup();
  try {
    const ep = store.getEndpoint('ep-lb');
    assert.equal(ep.serverId, 'srv-lb');
    assert.equal(ep.deploymentMode, 'loadbalancer');
    assert.equal(store.listServers().length, 2);
  } finally {
    cleanup();
  }
});

test('体验按服务器/租户/用户/模型聚合（原始流水）', () => {
  const { store, cleanup } = setup();
  try {
    insertLog(store, { requestId: 'r1', ttftMs: 200, itlMeanMs: 18 });
    insertLog(store, { requestId: 'r2', ttftMs: 400, itlMeanMs: 25 });
    insertLog(store, { requestId: 'r3', ttftMs: 3000, serverId: 'srv-lb', deploymentMode: 'loadbalancer', itlMeanMs: 40 });

    const from = '2000-01-01T00:00:00Z';
    const to = '2100-01-01T00:00:00Z';

    const byServer = store.experienceBreakdown({ from, to, groupBy: 'server' });
    assert.equal(byServer.length, 2);
    const a = byServer.find((r) => r.key === 'srv-a');
    assert.equal(a.requests, 2);
    assert.equal(a.name, '裸金属 A');
    assert.ok(a.ttft.p95 >= 200 && a.ttft.p95 <= 400, `ttft p95=${a.ttft.p95}`);
    assert.ok(a.itl.p95 >= 18);
    assert.equal(a.clientTtfb.p95 >= 320, true);

    const lb = byServer.find((r) => r.key === 'srv-lb');
    assert.equal(lb.requests, 1);
    assert.ok(lb.ttft.p95 >= 3000);

    for (const groupBy of ['tenant', 'user', 'model', 'business']) {
      const rows = store.experienceBreakdown({ from, to, groupBy });
      assert.equal(rows.length, 1, `${groupBy} 应只有一行`);
      assert.equal(rows[0].requests, 3);
    }

    const byDeploy = store.experienceBreakdown({ from, to, groupBy: 'deployment' });
    const keys = byDeploy.map((r) => r.key).sort();
    assert.deepEqual(keys, ['baremetal', 'loadbalancer']);
  } finally {
    cleanup();
  }
});

test('体验聚合表可按直方图合并出分位', () => {
  const { store, cleanup } = setup();
  try {
    insertLog(store, { requestId: 'a1', ttftMs: 120, itlMeanMs: 10 });
    insertLog(store, { requestId: 'a2', ttftMs: 480, itlMeanMs: 30 });

    const from = '2000-01-01T00:00:00Z';
    const to = '2100-01-01T00:00:00Z';
    const rows = store.experienceBreakdown({ from, to, groupBy: 'server', source: 'aggregate' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].requests, 2);
    assert.ok(rows[0].ttft.p50 >= 120, `p50=${rows[0].ttft.p50}`);
    assert.ok(rows[0].ttft.p95 >= 480, `p95=${rows[0].ttft.p95}`);
    assert.ok(rows[0].itl.p95 >= 30);
  } finally {
    cleanup();
  }
});

test('体验聚合的非整小时窗口回退明细，避免首尾小时重复计入', () => {
  const { store, cleanup } = setup();
  try {
    const at = Date.now() - 60_000;
    insertLog(store, { requestId: 'edge-in', createdAt: new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z'), ttftMs: 120 });
    const from = new Date(at - 30_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const to = new Date(at + 30_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const raw = store.experienceBreakdown({ from, to, groupBy: 'server', source: 'raw' });
    const aggregate = store.experienceBreakdown({ from, to, groupBy: 'server', source: 'aggregate' });
    assert.equal(aggregate.reduce((sum, row) => sum + row.requests, 0), raw.reduce((sum, row) => sum + row.requests, 0));
  } finally {
    cleanup();
  }
});

test('引擎快照：按服务器取最新一条', () => {
  const { store, cleanup } = setup();
  try {
    store.insertEngineSnapshot({
      endpointId: 'ep-a', serverId: 'srv-a', capturedAt: '2026-12-11T00:00:00Z',
      ttftP50Ms: 100, ttftP95Ms: 400, itlP50Ms: 20, itlP95Ms: 40,
      running: 3, waiting: 2, kvCachePct: 72,
    });
    store.insertEngineSnapshot({
      endpointId: 'ep-a', serverId: 'srv-a', capturedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      ttftP50Ms: 120, ttftP95Ms: 480, itlP50Ms: 22, itlP95Ms: 45,
      running: 5, waiting: 1, kvCachePct: 81,
    });
    const map = store.latestEngineSnapshots({ withinMinutes: 60 });
    const latest = map.get('srv-a');
    assert.ok(latest);
    assert.equal(latest.kvCachePct, 81);
    assert.equal(latest.running, 5);
  } finally {
    cleanup();
  }
});

test('服务器删除后端点变为未归属', () => {
  const { store, cleanup } = setup();
  try {
    store.deleteServer('srv-lb');
    assert.equal(store.getEndpoint('ep-lb').serverId, null);
    assert.equal(store.getServer('srv-lb'), null);
  } finally {
    cleanup();
  }
});
