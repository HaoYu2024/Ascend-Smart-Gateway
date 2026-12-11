/**
 * 写入护栏的 HTTP 层测试：验证管理端 REST 接口的语义。
 *
 * 仓储层的 create/update 已经在 write-guard.test.mjs 覆盖；这里确认 HTTP 边界上
 * 状态码与错误码是否符合约定：
 *   * 重复 ID            → 409 already_exists（而不是 201 静默覆盖）
 *   * 非法 ID             → 400 invalid_id
 *   * 更新不存在的目标    → 404
 *   * PATCH 只改传入字段  → 200 且未传字段保持原值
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
import { createDataSourceRegistry } from '../src/data/source.mjs';

const ROOT = process.cwd();
const ADMIN_TOKEN = 'write-guard-admin';

let tmpDir;
let db;
let store;
let server;
let port;
let metering;
let sources;

function admin(pathname, { method = 'GET', body, token = ADMIN_TOKEN } = {}) {
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-admin-token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

before(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'smart-gate-guard-http-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(tmpDir, 'gateway.db');
  config.security.adminToken = ADMIN_TOKEN;
  config.bootstrap.models = [];
  config.bootstrap.services = [];
  config.server.testEndpoints = false;
  config.aggregation.incremental = true;

  db = openDatabase({ file: config.storage.path });
  store = new Store(db, config);
  metering = new MeteringService({ store, config });
  sources = createDataSourceRegistry({ config, store });
  const ctx = {
    config,
    store,
    metering,
    registry: new Registry({ store, config }),
    sources,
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
    sources?.close?.();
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

test('POST /tenants：重复 ID 返回 409，且不覆盖已有租户', async () => {
  const first = await admin('/admin/api/tenants', {
    method: 'POST',
    body: { id: 't001', name: '原租户' },
  });
  assert.equal(first.status, 201);

  const again = await admin('/admin/api/tenants', {
    method: 'POST',
    body: { id: 't001', name: '冒名租户', status: 'disabled' },
  });
  assert.equal(again.status, 409);
  const body = await again.json();
  assert.equal(body.error.code, 'already_exists');

  const listed = await (await admin('/admin/api/tenants')).json();
  assert.equal(listed.tenants.length, 1);
  assert.equal(listed.tenants[0].name, '原租户');
  assert.equal(listed.tenants[0].status, 'active');
});

test('POST /tenants：ID 注入载荷返回 400 invalid_id', async () => {
  const payloads = ["t900'; drop table tenants; --", 't900 or 1=1', 't900\nX: 1', 'x'.repeat(40)];
  for (const id of payloads) {
    const response = await admin('/admin/api/tenants', { method: 'POST', body: { id, name: '注入' } });
    assert.equal(response.status, 400, `应拒绝 ID: ${JSON.stringify(id)}`);
    assert.equal((await response.json()).error.code, 'invalid_id');
  }
  // 表仍然完好
  const listed = await (await admin('/admin/api/tenants')).json();
  assert.equal(listed.tenants.length, 1);
});

test('POST /users：同一个 ID 不能跨租户复用', async () => {
  await admin('/admin/api/tenants', { method: 'POST', body: { id: 't002', name: '租户二' } });
  const ok = await admin('/admin/api/users', {
    method: 'POST',
    body: { id: 'u001', tenant_id: 't001', name: '用户一' },
  });
  assert.equal(ok.status, 201);

  const conflict = await admin('/admin/api/users', {
    method: 'POST',
    body: { id: 'u001', tenant_id: 't002', name: '跨租户顶替' },
  });
  assert.equal(conflict.status, 409);

  const users = await (await admin('/admin/api/users?tenant_id=t001')).json();
  assert.equal(users.users.length, 1);
  assert.equal(users.users[0].tenantId, 't001');
});

test('PATCH /tenants/:id：只改传入字段，未传字段保持原值', async () => {
  const patched = await admin('/admin/api/tenants/t001', {
    method: 'PATCH',
    body: { contact: 'ops@new.local' },
  });
  assert.equal(patched.status, 200);
  const tenant = await patched.json();
  assert.equal(tenant.name, '原租户');
  assert.equal(tenant.contact, 'ops@new.local');

  const missing = await admin('/admin/api/tenants/missing', { method: 'PATCH', body: { name: 'x' } });
  assert.equal(missing.status, 404);
});

test('模型：POST 只创建、PATCH 负责更新，端点不会被重复写入覆盖', async () => {
  const created = await admin('/admin/api/models', {
    method: 'POST',
    body: {
      id: 'm-http',
      backendModel: 'M-HTTP',
      endpoints: [{ id: 'ep-http', baseUrl: 'http://127.0.0.1:18080/v1' }],
    },
  });
  assert.equal(created.status, 201);

  const duplicate = await admin('/admin/api/models', { method: 'POST', body: { id: 'm-http', backendModel: 'OTHER' } });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error.code, 'already_exists');

  const after = await (await admin('/admin/api/models')).json();
  const model = after.models.find((item) => item.id === 'm-http');
  assert.equal(model.backendModel, 'M-HTTP', '重复创建不能改写已有模型');
  assert.equal(model.endpoints.length, 1);

  const patched = await admin('/admin/api/models/m-http', {
    method: 'PATCH',
    body: { backendModel: 'M-HTTP-2', enabled: false },
  });
  assert.equal(patched.status, 200);
  const updated = await patched.json();
  assert.equal(updated.backendModel, 'M-HTTP-2');
  assert.equal(updated.enabled, false);
  assert.equal(updated.endpoints.length, 1, 'PATCH 不应丢掉端点');

  const dupEndpoint = await admin('/admin/api/endpoints', {
    method: 'POST',
    body: { id: 'ep-http', modelId: 'm-http', baseUrl: 'http://127.0.0.1:18081/v1' },
  });
  assert.equal(dupEndpoint.status, 409);
});

test('服务与服务器：重复 ID 同样 409', async () => {
  const service = await admin('/admin/api/services', {
    method: 'POST',
    body: { id: 'svc-http', name: '检索', base_url: 'http://127.0.0.1:18100', allow_paths: ['/health'] },
  });
  assert.equal(service.status, 201);
  const dupService = await admin('/admin/api/services', {
    method: 'POST',
    body: { id: 'svc-http', name: '冒名', base_url: 'http://127.0.0.1:18101' },
  });
  assert.equal(dupService.status, 409);

  const server1 = await admin('/admin/api/servers', { method: 'POST', body: { id: 'srv-http', name: '裸金属' } });
  assert.equal(server1.status, 201);
  const dupServer = await admin('/admin/api/servers', { method: 'POST', body: { id: 'srv-http', name: '冒名' } });
  assert.equal(dupServer.status, 409);
});

test('业务：PATCH 可以停用与启用（替代旧的 POST upsert 用法）', async () => {
  const created = await admin('/admin/api/businesses', {
    method: 'POST',
    body: { id: 'bhttp', tenant_id: 't001', name: '业务' },
  });
  assert.equal(created.status, 201);

  const disabled = await admin('/admin/api/businesses/bhttp', { method: 'PATCH', body: { status: 'disabled' } });
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).status, 'disabled');

  const enabled = await admin('/admin/api/businesses/bhttp', { method: 'PATCH', body: { status: 'active' } });
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json()).status, 'active');
});

test('非法枚举与超长文本：400 而不是写入脏数据', async () => {
  const badStatus = await admin('/admin/api/tenants', {
    method: 'POST',
    body: { id: 't003', name: '租户三', status: '../../etc' },
  });
  assert.equal(badStatus.status, 400);

  const longName = await admin('/admin/api/tenants', {
    method: 'POST',
    body: { id: 't004', name: 'x'.repeat(200) },
  });
  assert.equal(longName.status, 400);
  assert.equal((await longName.json()).error.code, 'invalid_request');
});
