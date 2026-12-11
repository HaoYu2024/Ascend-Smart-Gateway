import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { loadConfig } from '../src/config.mjs';
import { loadEnvFiles } from '../src/env.mjs';

const ROOT = process.cwd();

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'smart-gate-perm-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(dir, 'gateway.db');
  const db = openDatabase({ file: config.storage.path });
  const store = new Store(db, config);

  store.upsertTenant({ id: 't001', name: '租户一' });
  store.upsertTenant({ id: 't002', name: '租户二' });
  store.upsertUser({ id: 'u001', tenantId: 't001', name: '服务账号' });
  store.upsertUser({ id: 'u002', tenantId: 't002', name: '服务账号二' });
  store.upsertBusiness({ id: 'b001', tenantId: 't001', name: '业务一' });
  store.upsertBusiness({ id: 'b002', tenantId: 't002', name: '业务二' });

  return {
    store,
    config,
    cleanup() {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function enablePolicies(store) {
  store.setKeyPolicy('tenant', 't001', true);
  store.setKeyPolicy('user', 'u001', true);
  store.setKeyPolicy('business', 'b001', true);
}

test('默认不允许签发超级/全局/邀请密钥', () => {
  const { store, cleanup } = setup();
  try {
    assert.throws(
      () => store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'tenant' }),
      (e) => e.code === 'scope_denied',
    );
    assert.throws(
      () => store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'global' }),
      (e) => e.code === 'scope_denied',
    );
    assert.throws(
      () => store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'invite' }),
      (e) => e.code === 'scope_denied',
    );
    // 项目密钥始终允许
    const project = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001' });
    assert.match(project.plaintext, /^t001-u001-b001-/);
  } finally {
    cleanup();
  }
});

test('开启策略后可签发三类密钥，格式可区分', () => {
  const { store, cleanup } = setup();
  try {
    enablePolicies(store);
    const tenantKey = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'tenant' });
    const globalKey = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'global' });
    const invite = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'invite' });

    assert.match(tenantKey.plaintext, /^sg:tenant:[A-Za-z0-9_-]{43}$/);
    assert.match(globalKey.plaintext, /^sg:global:[A-Za-z0-9_-]{43}$/);
    assert.match(invite.plaintext, /^sg:invite:[A-Za-z0-9_-]{43}$/);
    assert.equal(tenantKey.scope, 'tenant');
    assert.equal(invite.scope, 'invite');
    // 邀请码 24 小时过期
    const ttl = Date.parse(invite.expiresAt) - Date.now();
    assert.ok(ttl > 23 * 3600_000 && ttl <= 24 * 3600_000 + 5000, `邀请码有效期异常: ${ttl}`);
  } finally {
    cleanup();
  }
});

test('项目密钥不能冒用其他业务；租户密钥限定本租户；全局密钥跨租户', () => {
  const { store, cleanup } = setup();
  try {
    enablePolicies(store);
    const project = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001' });
    const tenant = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'tenant' });
    const global = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'global' });

    const projectAuth = store.authenticateKey(project.plaintext);
    assert.equal(projectAuth.ok, true);
    assert.equal(projectAuth.scope, 'project');
    assert.equal(projectAuth.businessId, 'b001');

    const projectCross = store.authenticateKey(project.plaintext, { targetBusiness: 'b002' });
    assert.equal(projectCross.ok, false);
    assert.equal(projectCross.code, 'scope_denied');

    const tenantSame = store.authenticateKey(tenant.plaintext, { targetBusiness: 'b001' });
    assert.equal(tenantSame.ok, true);

    const tenantCross = store.authenticateKey(tenant.plaintext, { targetBusiness: 'b002' });
    assert.equal(tenantCross.ok, false);
    assert.equal(tenantCross.code, 'scope_denied');

    const globalCross = store.authenticateKey(global.plaintext, { targetBusiness: 'b002' });
    assert.equal(globalCross.ok, true);
    assert.equal(globalCross.businessId, 'b002');
    assert.equal(globalCross.tenantId, 't002');
  } finally {
    cleanup();
  }
});

test('邀请码只能兑换一次，且不能直接用于调用', () => {
  const { store, cleanup } = setup();
  try {
    enablePolicies(store);
    const invite = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'invite' });

    const direct = store.authenticateKey(invite.plaintext);
    assert.equal(direct.ok, false);
    assert.equal(direct.code, 'scope_denied');

    const issued = store.redeemInvitation(invite.plaintext);
    assert.equal(issued.scope, 'project');
    assert.match(issued.plaintext, /^t001-u001-b001-/);

    assert.throws(() => store.redeemInvitation(invite.plaintext), (e) => e.code === 'invalid_invitation');

    const auth = store.authenticateKey(issued.plaintext);
    assert.equal(auth.ok, true);
  } finally {
    cleanup();
  }
});

test('关闭策略会吊销该范围内已签发的密钥', () => {
  const { store, cleanup } = setup();
  try {
    enablePolicies(store);
    const tenant = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'tenant' });
    store.setKeyPolicy('tenant', 't001', false);

    const auth = store.authenticateKey(tenant.plaintext);
    assert.equal(auth.ok, false);
    assert.equal(auth.code, 'key_revoked');
  } finally {
    cleanup();
  }
});

test('模型归属租户后，跨租户密钥被拒绝，全局密钥放行', () => {
  const { store, cleanup } = setup();
  try {
    enablePolicies(store);
    const project = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001' });
    const global = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'global' });

    store.upsertModel({ id: 'public-model', backendModel: 'x', enabled: true });
    store.upsertModel({ id: 'tenant2-model', backendModel: 'y', enabled: true, tenantId: 't002' });

    const publicAuth = store.authenticateKey(project.plaintext);
    const globalAuth = store.authenticateKey(global.plaintext);

    assert.equal(store.canAccessModel(publicAuth, store.getModel('public-model')), true);
    assert.equal(store.canAccessModel(publicAuth, store.getModel('tenant2-model')), false);
    assert.throws(
      () => store.assertModelAccess(publicAuth, store.getModel('tenant2-model')),
      (e) => e.code === 'scope_denied' && e.status === 403,
    );
    assert.equal(store.canAccessModel(globalAuth, store.getModel('tenant2-model')), true);

    // 同租户模型项目密钥可用
    store.upsertModel({ id: 'tenant1-model', backendModel: 'z', enabled: true, tenantId: 't001' });
    assert.equal(store.canAccessModel(publicAuth, store.getModel('tenant1-model')), true);
  } finally {
    cleanup();
  }
});

test('服务归属租户后同样按 scope 隔离', () => {
  const { store, cleanup } = setup();
  try {
    enablePolicies(store);
    const project = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001' });
    const global = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', scope: 'global' });
    store.upsertService({ id: 'svc1', name: 'S1', baseUrl: 'http://a', allowPaths: ['/x'] });
    store.upsertService({ id: 'svc2', name: 'S2', baseUrl: 'http://b', allowPaths: ['/x'], tenantId: 't002' });

    const projectAuth = store.authenticateKey(project.plaintext);
    const globalAuth = store.authenticateKey(global.plaintext);
    assert.equal(store.canAccessService(projectAuth, store.getService('svc1')), true);
    assert.equal(store.canAccessService(projectAuth, store.getService('svc2')), false);
    assert.equal(store.canAccessService(globalAuth, store.getService('svc2')), true);
  } finally {
    cleanup();
  }
});
