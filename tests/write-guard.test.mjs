/**
 * 写入护栏测试（V0.14）：
 *   1. 重复 ID 不再静默覆盖：createX 命中主键冲突返回 409 already_exists
 *   2. ID 是注入入口：引号 / 分号 / 换行 / 路径穿越 / 超长一律 400 invalid_id
 *   3. 自由文本去掉控制字符并限长，SQL 载荷原样入库但不影响表结构
 *   4. LIKE 通配符转义、分页参数整数化
 *   5. 内部 upsert 语义保持不变（引导数据/演示数据仍然幂等）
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
import { isoNow } from '../src/util.mjs';

const ROOT = process.cwd();

function makeStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'smart-gate-guard-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(dir, 'gateway.db');
  config.aggregation.incremental = true;
  config.security.strictKeyFormat = true;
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
  store.createTenant({ id: 't001', name: '租户一' });
  store.createTenant({ id: 't002', name: '租户二' });
  store.createUser({ id: 'u001', tenantId: 't001', name: '用户一' });
  store.createUser({ id: 'u002', tenantId: 't002', name: '用户二' });
  store.createBusiness({ id: 'b001', tenantId: 't001', name: '业务一', ownerUserId: 'u001' });
  store.createBusiness({ id: 'b002', tenantId: 't002', name: '业务二', ownerUserId: 'u002' });
}

/* ------------------------------ 1. 重复 ID ------------------------------ */

test('重复 ID：create 返回 409 且绝不覆盖已有记录', () => {
  const { store, cleanup } = makeStore();
  try {
    const first = store.createTenant({ id: 't001', name: '原租户', contact: 'a@x.local' });
    assert.equal(first.name, '原租户');

    assert.throws(
      () => store.createTenant({ id: 't001', name: '冒名租户', status: 'disabled' }),
      (e) => e.status === 409 && e.code === 'already_exists',
    );

    const after = store.getTenant('t001');
    assert.equal(after.name, '原租户', '名称不能被后一次写入覆盖');
    assert.equal(after.status, 'active', '状态不能被后一次写入覆盖');
    assert.equal(after.contact, 'a@x.local');
    assert.equal(store.listTenants().length, 1, '不应产生第二条记录');
  } finally {
    cleanup();
  }
});

test('重复 ID：用户/业务/服务/服务器/端点/模型都被唯一约束挡住', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    store.createServer({ id: 'srv-01', name: '裸金属 01' });
    store.createModel({ id: 'm1', backendModel: 'M1' });
    store.createEndpoint({ id: 'ep-1', modelId: 'm1', baseUrl: 'http://127.0.0.1:8000/v1' });
    store.createService({ id: 'svc-1', name: '检索服务', baseUrl: 'http://127.0.0.1:9000', allowPaths: ['/health'] });

    const duplicated = [
      ['user', () => store.createUser({ id: 'u001', tenantId: 't001', name: '重复用户' })],
      ['business', () => store.createBusiness({ id: 'b001', tenantId: 't001', name: '重复业务' })],
      ['server', () => store.createServer({ id: 'srv-01', name: '重复服务器' })],
      ['model', () => store.createModel({ id: 'm1', backendModel: 'M1x' })],
      ['endpoint', () => store.createEndpoint({ id: 'ep-1', modelId: 'm1', baseUrl: 'http://127.0.0.1:8001/v1' })],
      ['service', () => store.createService({ id: 'svc-1', name: '重复服务', baseUrl: 'http://127.0.0.1:9001' })],
    ];
    for (const [label, fn] of duplicated) {
      assert.throws(fn, (e) => e.status === 409 && e.code === 'already_exists', `${label} 应拒绝重复 ID`);
    }
  } finally {
    cleanup();
  }
});

test('重复 ID：用户 ID 不能跨租户复用（避免身份被搬走）', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    assert.throws(
      () => store.createUser({ id: 'u001', tenantId: 't002', name: '跨租户顶替' }),
      (e) => e.status === 409,
    );
    assert.equal(store.getUser('u001').tenantId, 't001');
  } finally {
    cleanup();
  }
});

/* ------------------------------ 2. ID 注入 ------------------------------ */

test('ID 注入：引号/分号/换行/穿越/超长一律 400，且表结构完好', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    const payloads = [
      "t900'; drop table tenants; --",
      't900 or 1=1',
      't900\nX-Injected: 1',
      't900\u0000tail',
      '../../etc/passwd',
      't 900',
      't900/../t001',
      'x'.repeat(33),
    ];
    for (const id of payloads) {
      assert.throws(
        () => store.createTenant({ id, name: '注入测试' }),
        (e) => e.status === 400 && e.code === 'invalid_id',
        `租户 ID 应被拒绝: ${JSON.stringify(id)}`,
      );
    }
    // 其它实体的 ID 同样受管
    store.createModel({ id: 'm1', backendModel: 'M1' });
    assert.throws(() => store.createModel({ id: "m2'--", backendModel: 'M2' }), (e) => e.code === 'invalid_id');
    assert.throws(() => store.createUser({ id: 'u9;--', tenantId: 't001', name: 'x' }), (e) => e.code === 'invalid_id');
    assert.throws(
      () => store.createBusiness({ id: 'b9"', tenantId: 't001', name: 'x' }),
      (e) => e.code === 'invalid_id',
    );
    assert.throws(() => store.createServer({ id: 'srv;--', name: 'x' }), (e) => e.code === 'invalid_id');
    assert.throws(
      () => store.createService({ id: 'svc`--', baseUrl: 'http://127.0.0.1:1' }),
      (e) => e.code === 'invalid_id',
    );
    assert.throws(
      () => store.createEndpoint({ id: 'ep;--', modelId: 'm1', baseUrl: 'http://127.0.0.1:1/v1' }),
      (e) => e.code === 'invalid_id',
    );
    assert.throws(
      () => store.createEndpoint({ id: 'ep-9', modelId: "m1'--", baseUrl: 'http://127.0.0.1:1/v1' }),
      (e) => e.code === 'invalid_id',
    );

    // 表还在、原数据还在、没有多出记录
    assert.equal(store.listTenants().length, 2);
    assert.equal(store.listUsers().length, 2);
    assert.equal(store.listModels().length, 1);
  } finally {
    cleanup();
  }
});

test('ID 注入：查询参数里的载荷只会被当成普通值', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    const before = store.listTenants().length;
    // 典型 SQL 注入串被当作普通业务 ID 查询，应当查不到而不是报错或返回全表
    assert.equal(store.getTenant("t001' or '1'='1"), null);
    assert.equal(store.listUsers({ tenantId: "' or 1=1 --" }).length, 0);
    assert.equal(store.getBusiness('t001;--'), null);
    assert.equal(store.listTenants().length, before);
  } finally {
    cleanup();
  }
});

/* ------------------------------ 3. 自由文本 ------------------------------ */

test('自由文本：控制字符被清除、CRLF 不会进入库', () => {
  const { store, cleanup } = makeStore();
  try {
    const tenant = store.createTenant({ id: 't001', name: '租户\r\nX-Audit: 伪造一行', note: '备注\u0000含NUL' });
    assert.equal(/[\r\n\u0000]/.test(tenant.name), false, '名称里不能出现 CR/LF/NUL');
    assert.equal(/[\r\n\u0000]/.test(tenant.note || ''), false, '备注里不能出现 CR/LF/NUL');
    assert.ok(tenant.name.startsWith('租户'), '名称主体应保留');

    const user = store.createUser({ id: 'u001', tenantId: 't001', name: '用户\t\t一' });
    assert.equal(user.name, '用户 一', '制表符应折叠为单个空格');
  } finally {
    cleanup();
  }
});

test('自由文本：SQL 载荷作为普通字符串入库，不影响表结构', () => {
  const { store, cleanup } = makeStore();
  try {
    const evil = "Robert'); DROP TABLE tenants;--";
    const tenant = store.createTenant({ id: 't001', name: evil, contact: "' OR 1=1 --" });
    assert.equal(tenant.name, evil, '载荷应原样保存，由前端转义展示');
    assert.equal(store.listTenants().length, 1);
    // 表仍然可写
    store.createTenant({ id: 't002', name: '正常租户' });
    assert.equal(store.listTenants().length, 2);
  } finally {
    cleanup();
  }
});

test('自由文本：超长名称返回 400，不静默截断', () => {
  const { store, cleanup } = makeStore();
  try {
    assert.throws(
      () => store.createTenant({ id: 't001', name: 'x'.repeat(121) }),
      (e) => e.status === 400 && e.code === 'invalid_request',
    );
    assert.equal(store.getTenant('t001'), null, '被拒绝时不应留下半条记录');
  } finally {
    cleanup();
  }
});

test('自由文本：邮箱与 URL 形状校验', () => {
  const { store, cleanup } = makeStore();
  try {
    store.createTenant({ id: 't001', name: '租户' });
    assert.throws(
      () => store.createUser({ id: 'u001', tenantId: 't001', name: '用户', email: 'not-an-email' }),
      (e) => e.status === 400,
    );
    store.createModel({ id: 'm1', backendModel: 'M1' });
    assert.throws(
      () => store.createEndpoint({ id: 'ep-1', modelId: 'm1', baseUrl: 'file:///etc/passwd' }),
      (e) => e.status === 400,
    );
    assert.throws(
      () => store.createEndpoint({ id: 'ep-2', modelId: 'm1', baseUrl: 'not a url' }),
      (e) => e.status === 400,
    );
  } finally {
    cleanup();
  }
});

/* ------------------------------ 4. LIKE / 分页 ------------------------------ */

test('LIKE：通配符被转义，搜索 % 只命中真正的百分号', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '100%命中' });
    store.createApiKey({ tenantId: 't002', userId: 'u002', businessId: 'b002', label: '普通标签' });

    assert.equal(store.listApiKeys().length, 2);
    assert.equal(store.listApiKeys({ search: '%' }).length, 1, '搜索 % 不应匹配全部');
    assert.equal(store.listApiKeys({ search: '100%' }).length, 1);

    // 请求流水：request_id 用 r_1 / rX1 区分"字面下划线"与"任意单字符"
    const now = isoNow();
    for (const requestId of ['r_1', 'rX1']) {
      store.insertRequestLog({ requestId, status: 'success', createdAt: now, completedAt: now });
    }
    assert.equal(store.listRequestLogs({ search: '_' }, { limit: 10 }).length, 1, '搜索 _ 只应命中字面下划线');
    assert.equal(store.listRequestLogs({ search: 'rX' }, { limit: 10 }).length, 1);
  } finally {
    cleanup();
  }
});

test('分页：非法 limit 不再变成 NULL（NULL 等于不限制）', () => {
  const { store, cleanup } = makeStore();
  try {
    for (let i = 0; i < 120; i += 1) {
      store.appendAudit({ actor: 'tester', action: 'test.bulk', targetType: 'x', targetId: String(i) });
    }
    assert.equal(store.listAudit({ limit: 'abc' }).length, 50, 'NaN 应回退默认值');
    assert.equal(store.listAudit({ limit: 5 }).length, 5);
    const capped = store.listAudit({ limit: 100000 });
    assert.ok(capped.length <= 500, 'limit 必须被夹到上限');
    assert.equal(store.listAudit({ limit: 5, offset: 'NaN' }).length, 5);

    const logs = store.listRequestLogs({}, { limit: 'abc', offset: 'abc' });
    assert.ok(Array.isArray(logs));
  } finally {
    cleanup();
  }
});

/* ------------------------------ 5. 关联一致性 ------------------------------ */

test('关联一致性：负责人必须属于同一租户', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    assert.throws(
      () => store.createBusiness({ id: 'b003', tenantId: 't001', name: '跨租户负责人', ownerUserId: 'u002' }),
      (e) => e.status === 404 && e.code === 'user_not_found',
    );
    assert.equal(store.getBusiness('b003'), null);
  } finally {
    cleanup();
  }
});

test('关联一致性：端点必须挂在存在的模型下', () => {
  const { store, cleanup } = makeStore();
  try {
    assert.throws(
      () => store.createEndpoint({ id: 'ep-1', modelId: 'not-exist', baseUrl: 'http://127.0.0.1:1/v1' }),
      (e) => e.status === 404 && e.code === 'model_not_found',
    );
  } finally {
    cleanup();
  }
});

test('关联一致性：模型别名不能抢占别的模型', () => {
  const { store, cleanup } = makeStore();
  try {
    store.createModel({ id: 'm1', backendModel: 'M1', aliases: ['shared'] });
    assert.throws(
      () => store.createModel({ id: 'm2', backendModel: 'M2', aliases: ['shared'] }),
      (e) => e.status === 409 && e.code === 'alias_conflict',
    );
    assert.throws(
      () => store.createModel({ id: 'm3', backendModel: 'M3', aliases: ['m1'] }),
      (e) => e.status === 409 && e.code === 'alias_conflict',
    );
    // 自己的别名不算冲突
    store.updateModel('m1', { aliases: ['shared', 'm1x'] });
    assert.deepEqual(store.getModel('m1').aliases, ['shared', 'm1x']);
  } finally {
    cleanup();
  }
});

/* ------------------------------ 6. 更新与兼容 ------------------------------ */

test('更新：目标不存在返回 404，而不是静默影响 0 行', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    assert.throws(() => store.updateTenant('nope', { name: 'x' }), (e) => e.status === 404);
    assert.throws(() => store.updateUser('nope', { name: 'x' }), (e) => e.status === 404);
    assert.throws(() => store.updateBusiness('nope', { name: 'x' }), (e) => e.status === 404);
    assert.throws(() => store.updateModel('nope', { backendModel: 'x' }), (e) => e.status === 404);
    assert.throws(() => store.updateEndpoint('nope', { baseUrl: 'http://a/v1' }), (e) => e.status === 404);
    assert.throws(() => store.updateServer('nope', { name: 'x' }), (e) => e.status === 404);
    assert.throws(() => store.updateService('nope', { baseUrl: 'http://a' }), (e) => e.status === 404);
  } finally {
    cleanup();
  }
});

test('更新：只改传入字段，未传字段保持原值', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    store.updateTenant('t001', { contact: 'new@x.local' });
    const tenant = store.getTenant('t001');
    assert.equal(tenant.name, '租户一');
    assert.equal(tenant.contact, 'new@x.local');

    store.updateUser('u001', { role: 'service' });
    const user = store.getUser('u001');
    assert.equal(user.name, '用户一');
    assert.equal(user.role, 'service');
    assert.equal(user.tenantId, 't001');
  } finally {
    cleanup();
  }
});

test('身份迁移：有有效密钥时禁止跨租户搬动', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001' });
    assert.throws(
      () => store.updateUser('u001', { tenantId: 't002' }),
      (e) => e.status === 409 && e.code === 'identity_has_keys',
    );
    assert.equal(store.getUser('u001').tenantId, 't001');
  } finally {
    cleanup();
  }
});

test('兼容：内部 upsert 仍然是幂等的"有则改、无则建"', () => {
  const { store, cleanup } = makeStore();
  try {
    store.upsertTenant({ id: 't001', name: '第一次' });
    store.upsertTenant({ id: 't001', name: '第二次' });
    assert.equal(store.listTenants().length, 1);
    assert.equal(store.getTenant('t001').name, '第二次');

    store.upsertModel({ id: 'm1', backendModel: 'M1', aliases: ['qwen', 'm1'] });
    assert.deepEqual(store.getModel('m1').aliases, ['qwen'], '与自己 ID 相同的别名会被丢弃');
    store.upsertModel({ id: 'm1', backendModel: 'M1', enabled: false });
    assert.equal(store.getModel('m1').enabled, false);
  } finally {
    cleanup();
  }
});

test('兼容：API Key 明文格式与鉴权不受影响', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '回归' });
    assert.match(key.plaintext, /^t001-u001-b001-[A-Za-z0-9_-]{43}$/);
    const auth = store.authenticateKey(key.plaintext);
    assert.equal(auth.ok, true);
    assert.equal(auth.businessId, 'b001');
    assert.equal(store.authenticateKey(`${key.plaintext}x`).ok, false);
  } finally {
    cleanup();
  }
});

test('兼容：请求流水与聚合仍可写入', () => {
  const { store, cleanup } = makeStore();
  try {
    seedIdentity(store);
    store.createModel({ id: 'm1', backendModel: 'M1' });
    const now = isoNow();
    const entry = {
      requestId: 'req-1', tenantId: 't001', userId: 'u001', businessId: 'b001',
      modelId: 'm1', status: 'success', inputTokens: 10, outputTokens: 5,
      ttftMs: 120, latencyMs: 400, createdAt: now, completedAt: now,
    };
    store.insertRequestLog(entry);
    store.accumulateUsage(entry);
    assert.equal(store.countRequestLogs({}), 1);
    const series = store.usageSeries({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', bucket: 'hour' });
    assert.equal(series.length, 1);
    assert.equal(series[0].requests, 1);
  } finally {
    cleanup();
  }
});
