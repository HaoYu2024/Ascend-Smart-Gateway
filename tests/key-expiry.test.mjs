/**
 * 临时 API Key 有效期与"网关日期/时钟偏差"的集成测试。
 * 规则：api_keys.expires_on 存 YYYY-MM-DD；网关当天 > 有效日期才失效（到期日当天仍可用）。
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
import { addDaysToDate, gatewayDate } from '../src/util.mjs';

const ROOT = process.cwd();
const ADMIN_TOKEN = 'expiry-admin-token';
const TENANT_TOKEN = 'expiry-tenant-token';

let tmpDir;
let db;
let store;
let config;
let metering;
let server;
let port;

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
  tmpDir = mkdtempSync(path.join(tmpdir(), 'smart-gate-expiry-'));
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
  store.upsertUser({ id: 'u001', tenantId: 't001', name: '用户一' });
  store.upsertBusiness({ id: 'b001', tenantId: 't001', name: '业务一' });
  store.setKeyPolicy('business', 'b001', true);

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

test('未设置有效期的密钥是永久有效', () => {
  const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '永久' });
  assert.equal(key.expiresOn, null);
  assert.equal(key.expiresAt, null);
  assert.equal(key.remainingDays, null);
  assert.equal(key.expired, false);
  assert.equal(store.authenticateKey(key.plaintext).ok, true);
});

test('按天数签发的临时密钥：expires_on = 当天 + N，到期日当天仍可用', () => {
  const today = store.clock().today;
  const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', validForDays: 7 });
  assert.equal(key.expiresOn, addDaysToDate(today, 7));
  assert.equal(key.remainingDays, 7);
  assert.equal(key.expired, false);
  assert.equal(key.expiresAt, null, '日期有效期的密钥不再写精确时间');
  assert.equal(store.authenticateKey(key.plaintext).ok, true);

  // 把网关时钟后移 7 天：到期日当天（today+7）仍然有效
  store.setSetting('clock.offset_minutes', String(7 * 24 * 60));
  assert.equal(store.clock().today, addDaysToDate(today, 7));
  assert.equal(store.authenticateKey(key.plaintext).ok, true);
  assert.equal(store.getApiKey(key.id).expired, false);

  // 再后移 1 天：过期
  store.setSetting('clock.offset_minutes', String(8 * 24 * 60));
  const auth = store.authenticateKey(key.plaintext);
  assert.equal(auth.ok, false);
  assert.equal(auth.code, 'key_expired');
  assert.equal(store.getApiKey(key.id).expired, true);
});

test('时钟偏差可回拨：服务器时间超前时，回拨后密钥恢复可用', () => {
  store.setSetting('clock.offset_minutes', '0');
  const today = store.clock().today;
  const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', validForDays: 1 });

  store.setSetting('clock.offset_minutes', String(3 * 24 * 60)); // 认为已过 3 天 → 过期
  assert.equal(store.authenticateKey(key.plaintext).code, 'key_expired');

  store.setSetting('clock.offset_minutes', '0'); // 修正回来 → 恢复
  assert.equal(store.authenticateKey(key.plaintext).ok, true);
  assert.equal(store.clock().today, today);
});

test('自定义有效日期：早于网关当天被拒绝，等于当天可用', () => {
  store.setSetting('clock.offset_minutes', '0');
  const today = store.clock().today;
  const yesterday = addDaysToDate(today, -1);

  assert.throws(
    () => store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', expiresOn: yesterday }),
    (e) => e.code === 'invalid_expiry' && e.status === 400,
  );
  assert.throws(
    () => store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', expiresOn: '2026/01/01' }),
    (e) => e.code === 'invalid_expiry',
  );
  assert.throws(
    () => store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', validForDays: 0 }),
    (e) => e.code === 'invalid_expiry',
  );

  const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', expiresOn: today });
  assert.equal(key.expiresOn, today);
  assert.equal(key.remainingDays, 0);
  assert.equal(store.authenticateKey(key.plaintext).ok, true);

  store.setSetting('clock.offset_minutes', String(24 * 60));
  assert.equal(store.authenticateKey(key.plaintext).code, 'key_expired');
  store.setSetting('clock.offset_minutes', '0');
});

test('邀请码仍保持精确 24 小时与一次性语义，不写日期有效期', () => {
  const invite = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'invite' });
  assert.equal(invite.expiresOn, null);
  assert.ok(invite.expiresAt);
  const ttl = Date.parse(invite.expiresAt) - Date.now();
  assert.ok(ttl > 23 * 3600_000 && ttl <= 24 * 3600_000 + 5000, `邀请码有效期异常: ${ttl}`);
});

test('兼容旧参数 expires_at：同时记录日期，鉴权以精确时间优先', () => {
  const future = new Date(Date.now() + 2 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', expiresAt: future });
  assert.equal(key.expiresAt, future);
  assert.match(key.expiresOn, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(key.expired, false);
});

test('管理 API：签发预设有效期、列表返回网关时钟与剩余天数', async () => {
  store.setSetting('clock.offset_minutes', '0');
  const created = await adminApi('/admin/api/keys', {
    method: 'POST',
    body: { scope: 'project', tenant_id: 't001', user_id: 'u001', business_id: 'b001', label: '7 天密钥', validForDays: 7 },
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  const today = store.clock().today;
  assert.equal(body.expiresOn, addDaysToDate(today, 7));
  assert.match(body.warning, /有效日期/);

  const listed = await (await adminApi('/admin/api/keys?window=24h')).json();
  assert.ok(listed.clock.today);
  assert.equal(typeof listed.clock.offsetMinutes, 'number');
  assert.equal(listed.keys.find((key) => key.id === body.id).remainingDays, 7);
});

test('管理 API：时钟偏差修正写入设置并可即时生效', async () => {
  const invalid = await adminApi('/admin/api/settings', { method: 'PATCH', body: { 'clock.offset_minutes': 1.5 } });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, 'invalid_clock_offset');

  const tooBig = await adminApi('/admin/api/settings', { method: 'PATCH', body: { 'clock.offset_minutes': 999999 } });
  assert.equal(tooBig.status, 400);

  const ok = await adminApi('/admin/api/settings', { method: 'PATCH', body: { 'clock.offset_minutes': 90 } });
  assert.equal(ok.status, 200);
  const payload = await ok.json();
  assert.equal(payload.clock.offsetMinutes, 90);
  assert.equal(store.clockOffsetMinutes(), 90);

  const settings = await (await adminApi('/admin/api/settings')).json();
  assert.equal(settings.clock.offsetMinutes, 90);
  assert.equal(settings.settings['clock.offset_minutes'], '90');

  // 审计留痕
  const audit = await (await adminApi('/admin/api/audit?limit=20')).json();
  assert.ok(audit.rows.some((row) => row.action === 'settings.update'));

  // 复位，避免影响后续用例
  await adminApi('/admin/api/settings', { method: 'PATCH', body: { 'clock.offset_minutes': 0 } });
});

test('租户管理者可以为本租户签发临时密钥', async () => {
  const created = await adminApi('/admin/api/keys', {
    method: 'POST',
    token: TENANT_TOKEN,
    body: { scope: 'project', user_id: 'u001', business_id: 'b001', label: '租户临时', validForDays: 1 },
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.equal(body.tenantId, 't001');
  assert.equal(body.expiresOn, addDaysToDate(store.clock().today, 1));

  const listed = await (await adminApi('/admin/api/keys', { token: TENANT_TOKEN })).json();
  assert.ok(listed.keys.every((key) => key.tenantId === 't001'));
});

test('已过期密钥在列表中可按 expired 过滤，且认证返回 key_expired', async () => {
  store.setSetting('clock.offset_minutes', '0');
  const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', expiresOn: addDaysToDate(gatewayDate(), 2) });
  store.setSetting('clock.offset_minutes', String(3 * 24 * 60));

  const listed = await (await adminApi('/admin/api/keys?status=expired')).json();
  assert.ok(listed.keys.some((item) => item.id === key.id));
  assert.equal(listed.summary.expired >= 1, true);

  const call = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${key.plaintext}` } });
  assert.equal(call.status, 401);
  assert.equal((await call.json()).error.code, 'key_expired');

  store.setSetting('clock.offset_minutes', '0');
});
