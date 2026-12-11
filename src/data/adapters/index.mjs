/**
 * 数据源适配器注册表（V0.13.3）。
 *
 * 看板只认「一份 JSON 结构」，不认「数据库品牌」。所以取数能力被拆成三层：
 *
 *   config.data_sources[]   —— 配什么源（sqlite / remote / 将来任何类型）
 *            ↓
 *   source.mjs             —— 只管降级、快照、健康、缓存（与品牌无关）
 *            ↓
 *   adapters/*.mjs         —— 真正读数据：SQLite 文件、对端 HTTP、将来的 PostgreSQL…
 *
 * 新增一种数据源不需要改 source.mjs，也不需要改前端：
 *
 *   1. 新建 `src/data/adapters/pg.mjs`，导出工厂函数；
 *   2. 在 `src/data/adapters/index.mjs` 里注册：
 *        registerSourceAdapter('postgres', createPgAdapter);
 *   3. 配置里 `type: postgres` 即可出现在看板数据源下拉框里。
 *
 * 适配器契约（工厂返回对象）：
 *
 *   {
 *     type: 'sqlite',
 *     capabilities: {                 // 只用于展示与提前校验，缺省视为全部支持
 *       kinds: ['overview', 'usage', 'requests', 'experience', 'experienceDetail'],
 *       usagePath: ['logs', 'aggregate'],   // 用量分析支持哪种取数路径
 *     },
 *     async read(kind, params) -> { data, latencyMs }
 *        // kind ∈ overview|usage|requests|experience|experienceDetail
 *        // params: { win:{from,to,spanMs,label}, filters, groupBy, bucket, path, limit, offset, dimensions }
 *        // data 必须与 src/data/queries.mjs 产出的结构一致
 *     async options() -> { tenants, users, businesses, models, services, servers }
 *     async probe() -> { ok, latencyMs, reason, info }
 *     close()   // 可选，用于关闭长连接
 *   }
 *
 * 约定：read/options 抛错时，source.mjs 统一降级（快照 → 结构化空数据 + reason），
 * 只有 `4xx 参数错误`（GatewayError）原样抛给调用方。
 */
import { SourceError } from '../errors.mjs';
import { createSqliteAdapter } from './sqlite.mjs';
import { createRemoteAdapter } from './remote.mjs';

/** @type {Map<string, (deps: object) => object>} */
const factories = new Map();

/** 已注册但还没有适配器实现的类型：配置里可以写，运行时会明确告知"缺适配器" */
const declaredTypes = new Set(['postgres', 'mysql']);

export function registerSourceAdapter(type, factory) {
  const name = String(type || '').trim().toLowerCase();
  if (!name) throw new SourceError('invalid_adapter_type', '适配器类型不能为空');
  if (typeof factory !== 'function') {
    throw new SourceError('invalid_adapter_factory', `适配器 ${name} 的工厂必须是函数`);
  }
  factories.set(name, factory);
  return name;
}

export function listSourceAdapterTypes() {
  return [...factories.keys()].sort();
}

export function hasSourceAdapter(type) {
  return factories.has(String(type || '').trim().toLowerCase());
}

export function isDeclaredSourceType(type) {
  return declaredTypes.has(String(type || '').trim().toLowerCase());
}

/**
 * 按配置项创建适配器。
 * @param {object} entry config.dataSources.list 中的一项
 * @param {object} deps  { config, getStore, storeForEntry } 等，由 source.mjs 注入
 */
export function createSourceAdapter(entry, deps) {
  const type = String(entry?.type || '').trim().toLowerCase();
  const factory = factories.get(type);
  if (!factory) {
    const hint = isDeclaredSourceType(type)
      ? `类型 ${type} 已预留但还没有适配器实现：请新建 src/data/adapters/${type}.mjs 并注册`
      : `未知的数据源类型 ${type}（已注册：${listSourceAdapterTypes().join(' / ') || '无'}）`;
    throw new SourceError('adapter_missing', hint, { sourceId: entry?.id || null });
  }
  return factory({ ...deps, entry: { ...entry, type } });
}

/* 内置适配器：sqlite（本机/挂载文件）与 remote（对端网关 HTTP 接口） */
registerSourceAdapter('sqlite', createSqliteAdapter);
registerSourceAdapter('remote', createRemoteAdapter);
