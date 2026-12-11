/**
 * API Key 生命周期与用量治理的集成测试：
 *   暂停 / 恢复 / 吊销 / 软删除 / 物理删除 / 按密钥聚合用量 / 租户管理者权限边界
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { MeteringService } from '../src/metering.mjs';
import { Registry } from '../src/registry.mjs';
import { Monitor } from '../src/monitor.mjs';
import { createGatewayServer } from '../src/server.mjs';

const ROOT = process.cwd();
const ADMIN_TOKEN = 'keys-admin-token';
const TENANT_TOKEN = 'keys-tenant-t001';

let tmpDir;
let db;
let store;
let config;
let metering;
let server;
let port;

let keyA;
let keyB;
let unusedKey;

function isoMinutesAgo(minutes) {
  return new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function adminApi(pathname, { method = 'GET', body, token = ADMIN_TOKEN } = {}) {
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-admin-token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

before(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'smart-gate-keys-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(tmpDir, 'gateway.db');
  config.security.adminToken = ADMIN_TOKEN;
  config.security.tenantAdmins = [{ tenantId: 't001', token: TENANT_TOKEN, name: '租户一管理者' }];
  config.bootstrap.models = [];
  config.bootstrap.services = [];
  config.server.testEndpoints = false;

  db = openDatabase({ file: config.storage.path });
  store = new Store(db, config);

  store.upsertTenant({ id: 't001', name: '租户一' });
  store.upsertTenant({ id: 't002', name: '租户二' });
  store.upsertUser({ id: 'u001', tenantId: 't001', name: '用户一' });
  store.upsertUser({ id: 'u002', tenantId: 't002', name: '用户二' });
  store.upsertBusiness({ id: 'b001', tenantId: 't001', name: '业务一' });
  store.upsertBusiness({ id: 'b002', tenantId: 't002', name: '业务二' });

  keyA = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '生产密钥' });
  keyB = store.createApiKey({ tenantId: 't002', userId: 'u002', businessId: 'b002', label: '另一个租户' });
  unusedKey = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '从未使用' });

  // 给 keyA 造 3 条流水（2 成功 1 失败），用于校验用量聚合
  const base = {
    tenantId: 't001', userId: 'u001', businessId: 'b001', apiKeyId: keyA.id,
    modelId: 'qwen-general', dataSource: 'live',
  };
  store.insertRequestLog({ ...base, requestId: 'req-a1', status: 'success', inputTokens: 100, outputTokens: 50, latencyMs: 200, createdAt: isoMinutesAgo(30) });
  store.insertRequestLog({ ...base, requestId: 'req-a2', status: 'success', inputTokens: 200, outputTokens: 80, latencyMs: 400, createdAt: isoMinutesAgo(20) });
  store.insertRequestLog({ ...base, requestId: 'req-a3', status: 'error', inputTokens: 20, outputTokens: 0, latencyMs: 50, createdAt: isoMinutesAgo(10) });
  store.insertRequestLog({
    tenantId: 't002', userId: 'u002', businessId: 'b002', apiKeyId: keyB.id,
    requestId: 'req-b1', modelId: 'qwen-general', status: 'success', inputTokens: 10, outputTokens: 5,
    latencyMs: 90, createdAt: isoMinutesAgo(5), dataSource: 'live',
  });

  metering = new MeteringService({ store, config });
  const ctx = {
    config,
    store,
    metering,
    registry: new Registry({ store, config }),
    monitor: new Monitor({ store, config }),
    version: 'test',
    startedAt: Date.now(),
  };
  server = createGatewayServer(ctx);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(() => {
  try {
    metering?.close();
  } catch {
    /* ignore */
  }
  server?.close();
  server?.closeAllConnections?.();
  try {
    closeDatabase(db);
  } catch {
    /* ignore */
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/* ------------------------------ 列表与用量 ------------------------------ */

test('密钥列表返回归属名称、生命周期状态与窗口用量', async () => {
  const response = await adminApi('/admin/api/keys?window=24h');
  assert.equal(response.status, 200);
  const payload = await response.json();

  assert.equal(payload.summary.total, 3);
  assert.equal(payload.summary.active, 3);
  assert.equal(payload.summary.paused, 0);
  assert.equal(payload.summary.requests, 4, '窗口内应统计 4 次调用');
  assert.equal(payload.summary.inputTokens, 330);

  const row = payload.keys.find((key) => key.id === keyA.id);
  assert.equal(row.tenantName, '租户一');
  assert.equal(row.userName, '用户一');
  assert.equal(row.businessName, '业务一');
  assert.equal(row.usage.requests, 3);
  assert.equal(row.usage.successes, 2);
  assert.equal(row.usage.failures, 1);
  assert.equal(row.usage.totalTokens, 450);
  assert.ok(Math.abs(row.usage.successRate - 2 / 3) < 1e-9);
  assert.ok(row.usage.lastSeenAt);
  assert.equal(row.usageWindow.label, '24h');
});

test('列表支持状态、作用域、关键字过滤', async () => {
  const paused = await (await adminApi('/admin/api/keys?status=paused')).json();
  assert.equal(paused.keys.length, 0);

  const mismatch = await (await adminApi('/admin/api/keys?q=不存在的关键字')).json();
  assert.equal(mismatch.keys.length, 0);

  const byLabel = await (await adminApi('/admin/api/keys?q=生产')).json();
  assert.equal(byLabel.keys.length, 1);
  assert.equal(byLabel.keys[0].id, keyA.id);

  const byTenant = await (await adminApi('/admin/api/keys?tenant_id=t002')).json();
  assert.equal(byTenant.keys.length, 1);
  assert.equal(byTenant.keys[0].id, keyB.id);
});

test('单密钥用量详情：汇总、趋势、分组与最近流水', async () => {
  const response = await adminApi(`/admin/api/keys/${keyA.id}/usage?window=24h`);
  assert.equal(response.status, 200);
  const payload = await response.json();

  assert.equal(payload.key.id, keyA.id);
  assert.equal(payload.usage.requests, 3);
  assert.equal(payload.lifetime.requests, 3);
  assert.equal(payload.recentTotal, 3);
  assert.equal(payload.recent.length, 3);
  assert.equal(payload.window.bucket, 'hour');
  assert.ok(payload.series.length >= 1);
  const model = payload.models.find((item) => item.name === 'qwen-general');
  assert.ok(model);
  assert.equal(model.requests, 3);
  const failed = payload.statuses.find((item) => item.name === 'error');
  assert.equal(failed.requests, 1);
});

/* ------------------------------ 生命周期 ------------------------------ */

test('暂停后立即失效，恢复后重新可用', async () => {
  const paused = await adminApi(`/admin/api/keys/${keyA.id}/pause`, {
    method: 'POST',
    body: { reason: '计费对账中' },
  });
  assert.equal(paused.status, 200);
  const pausedKey = await paused.json();
  assert.equal(pausedKey.status, 'paused');
  assert.equal(pausedKey.pauseReason, '计费对账中');
  assert.ok(pausedKey.pausedAt);

  const auth = store.authenticateKey(keyA.plaintext);
  assert.equal(auth.ok, false);
  assert.equal(auth.code, 'key_paused');

  // 用真实调用验证 401 与错误码
  const call = await fetch(`http://127.0.0.1:${port}/v1/models`, {
    headers: { authorization: `Bearer ${keyA.plaintext}` },
  });
  assert.equal(call.status, 401);
  const callBody = await call.json();
  assert.equal(callBody.error.code, 'key_paused');

  const listed = await (await adminApi('/admin/api/keys?status=paused')).json();
  assert.equal(listed.keys.length, 1);
  assert.equal(listed.keys[0].id, keyA.id);

  const resumed = await adminApi(`/admin/api/keys/${keyA.id}/resume`, { method: 'POST' });
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).status, 'active');
  assert.equal(store.authenticateKey(keyA.plaintext).ok, true);
});

test('吊销不可逆：已吊销的密钥不能恢复', async () => {
  const revoked = await adminApi(`/admin/api/keys/${keyA.id}/revoke`, { method: 'POST' });
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).status, 'revoked');
  assert.equal(store.authenticateKey(keyA.plaintext).code, 'key_revoked');

  const resume = await adminApi(`/admin/api/keys/${keyA.id}/resume`, { method: 'POST' });
  assert.equal(resume.status, 409);
  assert.equal((await resume.json()).error.code, 'key_not_resumable');

  // 已吊销密钥仍然保留历史用量，便于对账
  const usage = await (await adminApi(`/admin/api/keys/${keyA.id}/usage?window=24h`)).json();
  assert.equal(usage.lifetime.requests, 3);
});

test('软删除：立即失效并从默认列表隐藏，审计保留', async () => {
  const removed = await adminApi(`/admin/api/keys/${keyB.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  const payload = await removed.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.purged, false);
  assert.equal(payload.key.status, 'deleted');
  assert.ok(payload.key.deletedAt);

  assert.equal(store.authenticateKey(keyB.plaintext).code, 'key_revoked');
  const listed = await (await adminApi('/admin/api/keys')).json();
  assert.equal(listed.keys.some((key) => key.id === keyB.id), false);

  const includeDeleted = await (await adminApi('/admin/api/keys?include_deleted=1')).json();
  assert.equal(includeDeleted.keys.some((key) => key.id === keyB.id), true);

  const audit = await (await adminApi('/admin/api/audit?limit=20')).json();
  assert.ok(audit.rows.some((row) => row.action === 'key.delete' && row.targetId === keyB.id));
});

test('物理删除只允许从未产生流水的密钥', async () => {
  const blocked = await adminApi(`/admin/api/keys/${keyA.id}?purge=1`, { method: 'DELETE' });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error.code, 'key_has_traffic');

  const purged = await adminApi(`/admin/api/keys/${unusedKey.id}?purge=1`, { method: 'DELETE' });
  assert.equal(purged.status, 200);
  const payload = await purged.json();
  assert.equal(payload.purged, true);
  assert.equal(store.getApiKey(unusedKey.id), null);
});

/* ------------------------------ 租户管理者 ------------------------------ */

test('租户管理者令牌只能看本租户密钥', async () => {
  const who = await (await adminApi('/admin/api/whoami', { token: TENANT_TOKEN })).json();
  assert.equal(who.scope, 'tenant');
  assert.equal(who.role, 'tenant_admin');
  assert.equal(who.tenantId, 't001');
  assert.equal(who.canManageAllTenants, false);

  const listed = await (await adminApi('/admin/api/keys', { token: TENANT_TOKEN })).json();
  assert.ok(listed.keys.length >= 1);
  assert.ok(listed.keys.every((key) => key.tenantId === 't001'));
  assert.equal(listed.scope.tenantId, 't001');
});

test('租户管理者不能操作其他租户的密钥，也进不了平台级接口', async () => {
  // 重新造一个 t002 的密钥（上面的 keyB 已被软删除）
  const other = store.createApiKey({ tenantId: 't002', userId: 'u002', businessId: 'b002', label: '别人的密钥' });

  const paused = await adminApi(`/admin/api/keys/${other.id}/pause`, {
    method: 'POST',
    token: TENANT_TOKEN,
    body: {},
  });
  assert.equal(paused.status, 403);
  assert.equal((await paused.json()).error.code, 'admin_scope_denied');

  const deleted = await adminApi(`/admin/api/keys/${other.id}`, { method: 'DELETE', token: TENANT_TOKEN });
  assert.equal(deleted.status, 403);

  const details = await adminApi(`/admin/api/keys/${other.id}/usage`, { token: TENANT_TOKEN });
  assert.equal(details.status, 403);

  const models = await adminApi('/admin/api/models', { token: TENANT_TOKEN });
  assert.equal(models.status, 403);

  const policy = await adminApi('/admin/api/key-policy', {
    method: 'PATCH',
    token: TENANT_TOKEN,
    body: { kind: 'tenant', id: 't001', enabled: true },
  });
  assert.equal(policy.status, 403);

  const elevated = await adminApi('/admin/api/keys', {
    method: 'POST',
    token: TENANT_TOKEN,
    body: { scope: 'global', tenant_id: 't001', user_id: 'u001', business_id: 'b001' },
  });
  assert.equal(elevated.status, 403);
});

test('租户管理者可以为本租户签发项目密钥并暂停/恢复', async () => {
  const created = await adminApi('/admin/api/keys', {
    method: 'POST',
    token: TENANT_TOKEN,
    body: { scope: 'project', user_id: 'u001', business_id: 'b001', label: '租户自助签发' },
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.equal(body.tenantId, 't001');
  assert.match(body.apiKey, /^t001-u001-b001-/);

  const paused = await adminApi(`/admin/api/keys/${body.id}/pause`, {
    method: 'POST',
    token: TENANT_TOKEN,
    body: { reason: '租户自行暂停' },
  });
  assert.equal(paused.status, 200);

  const resumed = await adminApi(`/admin/api/keys/${body.id}/resume`, { method: 'POST', token: TENANT_TOKEN });
  assert.equal(resumed.status, 200);
});

test('无效/缺失管理令牌仍然被拒绝', async () => {
  const bad = await fetch(`http://127.0.0.1:${port}/admin/api/keys`, { headers: { 'x-admin-token': 'wrong' } });
  assert.equal(bad.status, 401);
  const missing = await fetch(`http://127.0.0.1:${port}/admin/api/keys`);
  assert.equal(missing.status, 401);
});

test('CSV 配发复用权限校验，失败整批回滚，标签通过绑定参数原样保存', async () => {
  const header = 'tenant_id,user_id,business_id,scope,label';
  const first = 't001,u001,b001,project,"O\'Brien, 运维"';
  const post = (rows, token) => adminApi('/admin/api/keys/import', {
    method: 'POST', token, body: { csv: [header, ...rows].join('\r\n') },
  });
  const beforeCount = store.listApiKeys().length;
  const beforeAudit = store.listAudit().length;
  for (const [row, status] of [
    ['t002,u002,b002,project,跨租户', 403], ['t001,u001,b001,tenant,越权', 403],
    ['t001,u001,unknown,project,业务缺失', 404], ['t001,u001,b001,project,"错误', 400],
  ]) {
    assert.equal((await post([first, row], TENANT_TOKEN)).status, status);
    assert.equal(store.listApiKeys().length, beforeCount);
    assert.equal(store.listAudit().length, beforeAudit);
  }
  const issue = await post([first], TENANT_TOKEN);
  assert.equal(issue.status, 201);
  const { keys } = await issue.json();
  assert.equal(store.getApiKey(keys[0].id).label, "O'Brien, 运维");
  assert.ok(store.authenticateKey(keys[0].apiKey).ok);
  store.setKeyPolicy('tenant', 't001', true);
  const shared = await post(['t001,u001,b001,tenant,共享'], ADMIN_TOKEN);
  assert.equal(shared.status, 201);
  assert.equal((await shared.json()).keys[0].scope, 'tenant');
});
