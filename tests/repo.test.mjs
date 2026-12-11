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

function makeStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'smart-gate-test-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(dir, 'gateway.db');
  config.aggregation.incremental = true;
  const db = openDatabase({ file: config.storage.path });
  const store = new Store(db, config);
  return {
    store,
    config,
    cleanup() {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedIdentity(store) {
  store.upsertTenant({ id: 't001', name: '租户一' });
  store.upsertTenant({ id: 't002', name: '租户二' });
  store.upsertUser({ id: 'u001', tenantId: 't001', name: '用户一' });
  store.upsertUser({ id: 'u002', tenantId: 't002', name: '用户二' });
  store.upsertBusiness({ id: 'b001', tenantId: 't001', name: '业务一' });
  store.upsertBusiness({ id: 'b002', tenantId: 't002', name: '业务二' });
}

test('API Key：格式、鉴权与三级身份绑定', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '测试' });
    assert.match(key.plaintext, /^t001-u001-b001-[A-Za-z0-9_-]{43}$/);
    assert.equal(key.tenantId, 't001');
    assert.ok(key.maskedKey.includes('…'));

    const auth = store.authenticateKey(key.plaintext);
    assert.equal(auth.ok, true);
    assert.equal(auth.tenantId, 't001');
    assert.equal(auth.userId, 'u001');
    assert.equal(auth.businessId, 'b001');
    assert.equal(auth.business.name, '业务一');

    // 前三个字段正确但 secret 错误 → 必须拒绝
    const forged = `t001-u001-b001-${'A'.repeat(43)}`;
    assert.equal(store.authenticateKey(forged).ok, false);
    // 完全未知的 key
    assert.equal(store.authenticateKey('nope').code, 'invalid_api_key');
    // 空 token
    assert.equal(store.authenticateKey(null).code, 'missing_credentials');
  } finally {
    cleanup();
  }
});

test('API Key：吊销、过期与租户停用都会被拒绝', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001' });
    store.revokeApiKey(key.id);
    assert.equal(store.authenticateKey(key.plaintext).code, 'key_revoked');

    const expiring = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', expiresAt: '2000-01-01T00:00:00Z' });
    assert.equal(store.authenticateKey(expiring.plaintext).code, 'key_expired');

    const active = store.createApiKey({ tenantId: 't002', userId: 'u002', businessId: 'b002' });
    store.upsertTenant({ id: 't002', name: '租户二', status: 'disabled' });
    assert.equal(store.authenticateKey(active.plaintext).code, 'tenant_disabled');
  } finally {
    cleanup();
  }
});

test('API Key：不能跨租户挂接用户或业务', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    assert.throws(
      () => store.createApiKey({ tenantId: 't001', userId: 'u002', businessId: 'b001' }),
      (e) => e.code === 'user_not_found',
    );
    assert.throws(
      () => store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b002' }),
      (e) => e.code === 'business_not_found',
    );
  } finally {
    cleanup();
  }
});

test('模型解析：逻辑 ID 与别名，禁用模型不参与别名解析', () => {
  const { store, cleanup } = makeStore();
  try {
    store.upsertModel({ id: 'qwen-general', backendModel: 'Qwen-27B', aliases: ['qwen', 'general'] });
    store.upsertModel({ id: 'risk-s1', backendModel: 'Risk-S1', aliases: ['s1'], enabled: false });

    assert.equal(store.resolveModel('qwen-general').id, 'qwen-general');
    assert.equal(store.resolveModel('qwen').id, 'qwen-general');
    assert.equal(store.resolveModel('general').id, 'qwen-general');
    assert.equal(store.resolveModel('risk-s1').enabled, false, '停用模型可被查到，由路由层返回 403');
    assert.equal(store.resolveModel('s1'), null, '停用模型不参与别名解析');
    assert.equal(store.resolveModel('unknown'), null);
  } finally {
    cleanup();
  }
});

test('端点选择：权重轮询与故障摘除', () => {
  const { store, cleanup } = makeStore();
  try {
    store.upsertModel({ id: 'm1', backendModel: 'M1' });
    store.upsertEndpoint({ id: 'ep-a', modelId: 'm1', baseUrl: 'http://a/v1', weight: 100 });
    store.upsertEndpoint({ id: 'ep-b', modelId: 'm1', baseUrl: 'http://b/v1', weight: 50 });

    const picks = new Map();
    for (let i = 0; i < 30; i += 1) {
      const ep = store.pickEndpoint('m1');
      picks.set(ep.id, (picks.get(ep.id) || 0) + 1);
    }
    assert.ok(picks.get('ep-a') > picks.get('ep-b'), '高权重端点应分到更多流量');

    for (let i = 0; i < 3; i += 1) store.recordEndpointResult('ep-a', { ok: false, error: 'boom' });
    assert.equal(store.getEndpoint('ep-a').health, 'down');
    for (let i = 0; i < 10; i += 1) {
      assert.equal(store.pickEndpoint('m1').id, 'ep-b');
    }

    store.recordEndpointResult('ep-b', { ok: false, error: 'x' });
    assert.equal(store.getEndpoint('ep-b').health, 'degraded');
    store.recordEndpointResult('ep-b', { ok: true });
    assert.equal(store.getEndpoint('ep-b').health, 'healthy');
  } finally {
    cleanup();
  }
});

test('流水与聚合：小时/天桶、百分比与时延', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    store.upsertModel({ id: 'm1', backendModel: 'M1' });
    const now = isoNow();
    const entries = [
      { requestId: 'r1', status: 'success', inputTokens: 100, outputTokens: 20, ttftMs: 100, latencyMs: 500 },
      { requestId: 'r2', status: 'success', inputTokens: 200, outputTokens: 30, ttftMs: 300, latencyMs: 900 },
      { requestId: 'r3', status: 'error', inputTokens: 50, outputTokens: 0, ttftMs: null, latencyMs: 200 },
      { requestId: 'r4', status: 'cancelled', inputTokens: 60, outputTokens: 5, ttftMs: 400, latencyMs: 1000 },
    ];
    for (const entry of entries) {
      store.insertRequestLog({
        createdAt: now, completedAt: now,
        tenantId: 't001', userId: 'u001', businessId: 'b001', modelId: 'm1',
        protocol: 'openai', stream: true, usageSource: 'observed',
        ...entry,
      });
      store.accumulateUsage({ ...entry, tenantId: 't001', userId: 'u001', businessId: 'b001', modelId: 'm1', createdAt: now });
    }

    const overview = store.overview({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' });
    assert.equal(overview.requests, 4);
    assert.equal(overview.successes, 2);
    assert.equal(overview.failures, 1);
    assert.equal(overview.cancelled, 1);
    assert.equal(overview.totalTokens, 100 + 20 + 200 + 30 + 50 + 60 + 5);
    assert.equal(overview.p95TtftMs, 300);

    const hourly = store.usageSeries({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', bucket: 'hour' });
    assert.equal(hourly.length, 1);
    assert.equal(hourly[0].requests, 4);
    assert.equal(hourly[0].avgTtftMs, 266.67);

    const daily = store.usageSeries({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', bucket: 'day' });
    assert.equal(daily.length, 1);
    assert.equal(daily[0].requests, 4);

    const breakdown = store.usageBreakdown({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', groupBy: 'business' });
    assert.equal(breakdown[0].key, 'b001');
    assert.equal(breakdown[0].name, '业务一');

    const filtered = store.listRequestLogs({ status: 'success' }, { limit: 10 });
    assert.equal(filtered.length, 2);
    assert.equal(store.countRequestLogs({ status: 'error' }), 1);
  } finally {
    cleanup();
  }
});

test('SLA 评估：达标 / 未达标 / 无数据', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    store.upsertModel({ id: 'm1', backendModel: 'M1' });
    const now = isoNow();
    for (let i = 0; i < 20; i += 1) {
      const entry = {
        requestId: `s${i}`, status: 'success', inputTokens: 10, outputTokens: 5,
        ttftMs: 100 + i * 10, latencyMs: 300 + i * 10, tenantId: 't001', userId: 'u001',
        businessId: 'b001', modelId: 'm1', createdAt: now, completedAt: now,
      };
      store.insertRequestLog(entry);
    }
    store.upsertSlaPolicy({ scopeType: 'global', scopeId: '*', name: '全局', targetSuccessRate: 0.9, targetTtftP95Ms: 400 });
    store.upsertSlaPolicy({ scopeType: 'business', scopeId: 'b001', name: '业务一', targetSuccessRate: 0.99, targetTtftP95Ms: 200 });
    store.upsertSlaPolicy({ scopeType: 'business', scopeId: 'b-none', name: '无流量业务', targetSuccessRate: 0.9, targetTtftP95Ms: 100 });

    const evaluation = store.evaluateSla({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' });
    const global = evaluation.find((e) => e.scopeType === 'global');
    const business = evaluation.find((e) => e.scopeId === 'b001');
    const noData = evaluation.find((e) => e.scopeId === 'b-none');

    assert.equal(global.status, 'met');
    assert.equal(global.p95TtftMs, 280);
    assert.equal(global.successRate, 1);
    assert.equal(business.status, 'breached');
    assert.equal(business.checks.find((c) => c.metric === 'ttft_p95_ms').ok, false);
    assert.equal(noData.status, 'no_data');
  } finally {
    cleanup();
  }
});

test('预留清理：旧流水被删除', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    store.insertRequestLog({
      requestId: 'old', status: 'success', createdAt: '2000-01-01T00:00:00Z',
      completedAt: '2000-01-01T00:00:00Z', modelId: 'm1',
    });
    store.insertRequestLog({
      requestId: 'new', status: 'success', createdAt: isoNow(),
      completedAt: isoNow(), modelId: 'm1',
    });
    const result = store.pruneOldData({ logRetentionDays: 30, aggregationRetentionDays: 30 });
    assert.equal(result.logs, 1);
    assert.equal(store.countRequestLogs({}), 1);
  } finally {
    cleanup();
  }
});

test('审计日志与设置', () => {
  const { store, cleanup } = makeStore();
  try {
    store.appendAudit({ actor: 'admin', action: 'test.action', targetType: 'x', targetId: '1', detail: { a: 1 } });
    const logs = store.listAudit({ limit: 5 });
    assert.equal(logs[0].action, 'test.action');
    assert.equal(JSON.parse(logs[0].detail).a, 1);

    store.setSetting('onboarding.completed', 'true');
    assert.equal(store.getSetting('onboarding.completed'), 'true');
    assert.equal(store.allSettings()['onboarding.completed'], 'true');
  } finally {
    cleanup();
  }
});
