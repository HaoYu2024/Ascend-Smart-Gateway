/**
 * 存储端口（StorePort）契约测试。
 *
 * 这份用例是"换存储后端"的验收标准：用 `createStore()` 拿到的实例，
 * 只要这些行为成立，网关就能跑在它上面。客户实现自己的驱动后，
 * 把 STORE_DRIVER 换成自己的名字再跑一遍即可：
 *
 *   SMART_GATE_TEST_DRIVER=mydb node --test tests/store-contract.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openDatabase, closeDatabase } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { loadEnvFiles } from '../src/env.mjs';
import { createStore, describeStore, listStoreDrivers, registerStoreDriver, STORE_PORT_VERSION } from '../src/store/index.mjs';
import { DIALECTS, dialectCapabilities, getDialect } from '../src/store/dialect.mjs';
import { isoNow } from '../src/util.mjs';

const ROOT = process.cwd();
const DRIVER = process.env.SMART_GATE_TEST_DRIVER || 'sqlite';

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sg-store-contract-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(dir, 'gateway.db');
  config.storage.driver = DRIVER;
  config.aggregation.incremental = true;
  const db = openDatabase({ file: config.storage.path });
  const store = createStore({ driver: DRIVER, db, config });
  return {
    store,
    config,
    cleanup() {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('端口元信息：驱动名、版本、方言能力可查询', () => {
  assert.equal(typeof STORE_PORT_VERSION, 'number');
  const drivers = listStoreDrivers();
  assert.ok(drivers.includes('sqlite'), '内置驱动必须包含 sqlite');
  assert.ok(drivers.includes(DRIVER), `未注册的驱动: ${DRIVER}`);

  const info = describeStore({ driver: DRIVER });
  assert.equal(info.driver, DRIVER);
  assert.equal(info.portVersion, STORE_PORT_VERSION);
  assert.ok(info.capabilities, '必须能报告方言能力');

  const caps = dialectCapabilities('sqlite');
  assert.equal(caps.json, true);
  assert.equal(caps.timeBucket, true);
  assert.equal(getDialect('sqlite').name, 'sqlite');
  assert.ok(DIALECTS.sqlite);
  assert.throws(() => getDialect('oracle'), /未知的存储方言/);
});

test('未知驱动：启动期就给出可操作的错误', () => {
  assert.throws(
    () => createStore({ driver: 'not-registered', db: null, config: {} }),
    /未注册.*docs\/porting\.md/s,
  );
});

test('可插拔：注册一个自定义驱动后能被 createStore 使用', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sg-store-plug-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(dir, 'gateway.db');
  const db = openDatabase({ file: config.storage.path });
  try {
    // 先拿内置实现，再包一层冒充"客户驱动"——证明端口是真分支，不是写死的 if
    const builtin = createStore({ driver: 'sqlite', db, config });
    const StoreClass = builtin.constructor;
    let constructed = 0;
    registerStoreDriver('contract-stub', (ctx) => {
      constructed += 1;
      assert.ok(ctx.dialect, '工厂必须拿到方言');
      return new StoreClass(ctx.db, ctx.config, ctx.dialect);
    });

    const custom = createStore({ driver: 'contract-stub', db, config });
    assert.equal(constructed, 1, '工厂应被调用一次');
    assert.ok(custom instanceof StoreClass);
    assert.equal(describeStore({ driver: 'contract-stub' }).builtin, false);
    assert.ok(listStoreDrivers().includes('contract-stub'));
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('创建语义：重复 ID 必须 409，更新缺失必须 404', () => {
  const { store, cleanup } = setup();
  try {
    store.createTenant({ id: 't001', name: '租户一' });
    assert.throws(
      () => store.createTenant({ id: 't001', name: '冒名' }),
      (e) => e.status === 409 && e.code === 'already_exists',
    );
    assert.throws(
      () => store.updateTenant('missing', { name: 'x' }),
      (e) => e.status === 404,
    );
    assert.equal(store.getTenant('t001').name, '租户一');
  } finally {
    cleanup();
  }
});

test('事务语义：抛错必须整体回滚', () => {
  const { store, cleanup } = setup();
  try {
    store.createTenant({ id: 't001', name: '租户一' });
    assert.throws(() => store.transaction(() => {
      store.createTenant({ id: 't002', name: '租户二' });
      throw new Error('rollback');
    }), /rollback/);
    assert.equal(store.getTenant('t002'), null, '回滚后不应留下半条记录');
  } finally {
    cleanup();
  }
});

test('聚合语义：upsert 必须累加而不是覆盖', () => {
  const { store, cleanup } = setup();
  try {
    store.createTenant({ id: 't001', name: '租户一' });
    store.createUser({ id: 'u001', tenantId: 't001', name: '用户' });
    store.createBusiness({ id: 'b001', tenantId: 't001', name: '业务' });
    store.createModel({ id: 'm1', backendModel: 'M1' });
    const now = isoNow();
    const entry = {
      requestId: 'r1', tenantId: 't001', userId: 'u001', businessId: 'b001',
      modelId: 'm1', status: 'success', inputTokens: 10, outputTokens: 5,
      ttftMs: 100, latencyMs: 300, createdAt: now, completedAt: now, dataSource: 'live',
    };
    store.insertRequestLog(entry);
    store.accumulateUsage(entry);
    store.insertRequestLog({ ...entry, requestId: 'r2' });
    store.accumulateUsage({ ...entry, requestId: 'r2' });

    const series = store.usageSeries({ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', bucket: 'hour' });
    assert.equal(series.length, 1);
    assert.equal(series[0].requests, 2, '同一小时桶必须累加');
    assert.equal(store.countRequestLogs({}), 2);
  } finally {
    cleanup();
  }
});

test('查询语义：LIKE 通配符转义、分页参数整数化', () => {
  const { store, cleanup } = setup();
  try {
    store.createTenant({ id: 't001', name: '租户一' });
    store.createUser({ id: 'u001', tenantId: 't001', name: '用户' });
    store.createBusiness({ id: 'b001', tenantId: 't001', name: '业务' });
    store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '100%命中' });
    store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '普通' });
    assert.equal(store.listApiKeys({ search: '%' }).length, 1, '搜索 % 不能匹配全部');

    for (let i = 0; i < 60; i += 1) {
      store.appendAudit({ actor: 't', action: 'a', targetType: 'x', targetId: String(i) });
    }
    assert.equal(store.listAudit({ limit: 'abc' }).length, 50, '非法 limit 必须回退默认值，不能变 NULL');
  } finally {
    cleanup();
  }
});

test('出站游标：可读写、单调、且能列出待补投流水（排除演示数据）', () => {
  const { store, cleanup } = setup();
  try {
    assert.equal(store.getSinkCursor('s1'), 0);
    store.setSinkCursor('s1', 5);
    assert.equal(store.getSinkCursor('s1'), 5);
    store.setSinkCursor('s1', 3);
    assert.equal(store.getSinkCursor('s1'), 3, '允许回退（人工重置游标）');

    const now = isoNow();
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push(store.insertRequestLog({
        requestId: `live-${i}`, status: 'success', createdAt: now, completedAt: now, dataSource: 'live',
      }));
    }
    store.insertRequestLog({
      requestId: 'seed-1', status: 'success', createdAt: now, completedAt: now, dataSource: 'seed',
    });

    const pending = store.listUndeliveredLogs({ afterId: ids[0], limit: 100 });
    assert.equal(pending.length, 2, 'seed 数据不参与补投');
    assert.ok(pending.every((row) => row.requestId.startsWith('live-')));
  } finally {
    cleanup();
  }
});
