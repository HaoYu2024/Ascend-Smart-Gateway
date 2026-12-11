/**
 * 存储端口（StorePort）：`storage.driver` 的唯一入口。
 *
 * 现状：内置 `sqlite` 参考实现（随包交付、零配置）。客户要接自己的主库时，
 * 不是在 repo.mjs 里改 SQL，而是：
 *
 *   1. 实现一个与 `Store` 相同形态的类（方法清单见 docs/porting.md 的"StorePort 契约"）；
 *   2. `registerStoreDriver('mydb', ({ config }) => new MyStore(config), { dialect: 'sqlite' })`；
 *   3. 配置 `storage.driver: mydb`；
 *   4. 跑 `node --test tests/store-contract.test.mjs` 验收。
 *
 * `dialect` 是"这个驱动生成的 SQL 属于哪种方言"，默认复用 `sqlite`：
 * 大多数客户后端（PostgreSQL/MySQL）只是换了驱动，SQL 写法仍需他们自己决定，
 * 那种情况下应该先实现一个自己的 dialect（见 src/store/dialect.mjs）。
 *
 * 这里刻意不做通用 ORM 抽象：端口的方法集就是网关真正用到的那几十个操作，
 * 少一层映射，二次开发的实现方就少一层猜。
 */
import { Store } from '../repo.mjs';
import { DEFAULT_DIALECT, dialectCapabilities, getDialect } from './dialect.mjs';

/** 端口版本：实现方在 issue/README 里回报这个数字，便于判断兼容性 */
export const STORE_PORT_VERSION = 1;

/** @type {Map<string, {factory: Function, dialect: string, builtin: boolean}>} */
const drivers = new Map();

drivers.set('sqlite', {
  factory: ({ db, config, dialect }) => new Store(db, config, dialect || getDialect('sqlite')),
  dialect: 'sqlite',
  builtin: true,
});

/**
 * 注册存储驱动（供二次开发使用）。
 * @param {string} name 与配置项 `storage.driver` 对应
 * @param {(ctx:{db?:unknown, config:object, dialect:object}) => object} factory
 * @param {{dialect?: string}} [options] 该驱动产出 SQL 的方言名，默认 sqlite
 */
export function registerStoreDriver(name, factory, { dialect = DEFAULT_DIALECT } = {}) {
  const key = String(name || '').toLowerCase();
  if (!key) throw new TypeError('驱动名不能为空');
  if (typeof factory !== 'function') throw new TypeError(`驱动 ${key} 的工厂必须是函数`);
  if (drivers.has(key)) throw new Error(`存储驱动 ${key} 已注册，请先 unregisterStoreDriver()`);
  drivers.set(key, { factory, dialect: String(dialect).toLowerCase(), builtin: false });
  return key;
}

export function unregisterStoreDriver(name) {
  const key = String(name || '').toLowerCase();
  const meta = drivers.get(key);
  if (!meta) return false;
  if (meta.builtin) throw new Error('内置 sqlite 驱动不能注销');
  return drivers.delete(key);
}

export function listStoreDrivers() {
  return [...drivers.keys()];
}

/**
 * 构造存储实例。
 * @param {{driver?:string, db?:unknown, config:object, dialect?:string}} options
 */
export function createStore({ driver = DEFAULT_DIALECT, db, config, dialect } = {}) {
  const key = String(driver || DEFAULT_DIALECT).toLowerCase();
  const meta = drivers.get(key);
  if (!meta) {
    throw new Error(
      `storage.driver=${key} 未注册。内置: sqlite；`
      + `已注册: ${listStoreDrivers().join(', ')}。接入方式见 docs/porting.md`,
    );
  }
  const dialectName = String(dialect || meta.dialect || DEFAULT_DIALECT).toLowerCase();
  const resolved = getDialect(dialectName);
  const store = meta.factory({ db, config, dialect: resolved });

  const problems = [];
  for (const method of ['getTenant', 'listApiKeys', 'insertRequestLog', 'accumulateUsage', 'entityCounts']) {
    if (typeof store?.[method] !== 'function') problems.push(method);
  }
  if (problems.length > 0) {
    throw new TypeError(`存储驱动 ${key} 缺少必需方法: ${problems.join(', ')}`);
  }
  return store;
}

/** 供 /admin/api/status 展示：当前驱动、端口版本与方言能力 */
export function describeStore({ driver = DEFAULT_DIALECT } = {}) {
  const key = String(driver || DEFAULT_DIALECT).toLowerCase();
  const meta = drivers.get(key);
  return {
    driver: key,
    portVersion: STORE_PORT_VERSION,
    builtin: Boolean(meta?.builtin),
    registered: listStoreDrivers(),
    dialect: meta?.dialect ?? null,
    capabilities: meta ? dialectCapabilities(meta.dialect) : null,
  };
}
