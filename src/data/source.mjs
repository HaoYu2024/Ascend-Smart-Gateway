/**
 * 数据源编排层（V0.13.3 重构）。
 *
 * 这一层只负责"怎么取数"的横切逻辑，不关心数据来自什么数据库：
 *
 *   1. 选源：`?source=<id>` → config.data_sources 里的一项；
 *   2. 适配：把具体读取工作交给 adapters/*（sqlite / remote / 将来的 postgres）；
 *   3. 降级：远端不可达、超时、401、404、适配器缺失都不变成 500 ——
 *      有上次成功的快照就返回快照（标记 stale），没有就返回结构完整的空数据 + reason；
 *   4. 缓存：按 (数据源, 类型, 参数) 缓存成功结果，供短时故障兜底。
 *
 * 三条不变量：
 *   * 同一个 kind 在两种数据源下返回完全相同的 JSON 结构（由 queries.mjs 保证）；
 *   * 任何降级都带 dataSource.degraded 与 dataSource.reason，可观测、可告警；
 *   * 参数错误（4xx GatewayError）原样抛给调用方，不伪装成"数据源不可用"。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { GatewayError } from '../util.mjs';
import { Store } from '../repo.mjs';
import { log } from '../log.mjs';
import { resolveBucket } from './queries.mjs';
import {
  createSourceAdapter,
  hasSourceAdapter,
  isDeclaredSourceType,
  listSourceAdapterTypes,
} from './adapters/index.mjs';
import { SourceError } from './errors.mjs';

export { SourceError };

/**
 * 数据源注册表。
 * @param {{config: object, store: Store}} deps
 */
export function createDataSourceRegistry({ config, store }) {
  const entries = new Map();
  const extraStores = new Map();
  const adapters = new Map();
  const snapshots = new Map();
  const health = new Map();
  const cacheTtlMs = Math.max(0, Number(config.dataSources?.cacheTtlMs || 0));
  const maxSnapshots = 120;

  for (const entry of config.dataSources?.list || []) entries.set(entry.id, entry);
  const defaultId = config.dataSources?.defaultId
    || [...entries.keys()].find((id) => entries.get(id).type === 'sqlite')
    || [...entries.keys()][0];

  /** 适配器缺失时给用户看的可操作原因（不要只说"不可用"） */
  function missingAdapterReason(entry) {
    const registered = listSourceAdapterTypes().join(' / ') || '无';
    return isDeclaredSourceType(entry.type)
      ? `数据源类型 ${entry.type} 已预留但还没有适配器实现（已注册：${registered}）`
      : `未知的数据源类型 ${entry.type}（已注册：${registered}）`;
  }

  function adapterFor(entry) {
    const cached = adapters.get(entry.id);
    if (cached) return cached;
    const adapter = createSourceAdapter(entry, {
      config,
      getStore: () => storeFor(entry),
    });
    adapters.set(entry.id, adapter);
    return adapter;
  }

  function capabilitiesOf(entry) {
    try {
      return adapterFor(entry).capabilities || null;
    } catch {
      return null;
    }
  }

  function describe(entry) {
    const probe = health.get(entry.id) || null;
    const supported = hasSourceAdapter(entry.type);
    return {
      id: entry.id,
      type: entry.type,
      label: entry.label,
      enabled: entry.enabled !== false,
      default: entry.id === defaultId,
      note: entry.note || null,
      target: entry.type === 'remote' ? entry.baseUrl : (entry.path || config.storage.path),
      timeoutMs: entry.type === 'remote' ? entry.timeoutMs : null,
      reachable: supported ? (probe ? probe.ok : null) : false,
      latencyMs: probe ? probe.latencyMs : null,
      error: probe ? probe.reason : (supported ? null : missingAdapterReason(entry)),
      checkedAt: probe ? probe.at : null,
      info: probe ? probe.info || null : null,
      capabilities: capabilitiesOf(entry),
      adapter: supported,
    };
  }

  function list() {
    return [...entries.values()].map(describe);
  }

  function resolve(sourceId) {
    const id = sourceId || defaultId;
    const entry = entries.get(id);
    if (!entry) {
      throw new GatewayError(
        'unknown_data_source',
        `未配置的数据源: ${id}（可选：${[...entries.keys()].join(' / ') || '无'}）`,
        400,
      );
    }
    if (entry.enabled === false) {
      throw new SourceError('source_disabled', `数据源 ${id} 已被禁用`, { sourceId: id });
    }
    return entry;
  }

  /** 只读打开额外的 SQLite 文件（同一进程内复用连接） */
  function storeFor(entry) {
    if (entry.type !== 'sqlite' || !entry.path || entry.path === config.storage.path) return store;
    const cached = extraStores.get(entry.id);
    if (cached) return cached.store;
    if (!existsSync(entry.path)) {
      throw new SourceError('sqlite_missing', `数据源 ${entry.id} 的数据库文件不存在：${entry.path}`, {
        sourceId: entry.id,
      });
    }
    let db;
    try {
      db = new DatabaseSync(entry.path, { readOnly: true });
      db.exec('pragma busy_timeout = 2000');
    } catch (e) {
      throw new SourceError('sqlite_open_failed', `数据源 ${entry.id} 打开失败：${e.message}`, {
        sourceId: entry.id,
      });
    }
    // 只读数据源不跑迁移；Store 只依赖查询能力
    const secondary = new Store(db, config);
    extraStores.set(entry.id, { db, store: secondary });
    log.info('已挂载只读数据源', { id: entry.id, path: entry.path });
    return secondary;
  }

  function snapshotKey(entry, kind, params) {
    return `${entry.id}|${kind}|${JSON.stringify({
      from: params.win?.from,
      to: params.win?.to,
      groupBy: params.groupBy,
      bucket: params.bucket,
      path: params.path,
      dimensions: params.dimensions,
      limit: params.limit,
      offset: params.offset,
      experienceSource: params.experienceSource,
      filters: params.filters,
    })}`;
  }

  function readSnapshot(key) {
    if (!cacheTtlMs) return null;
    const snap = snapshots.get(key);
    if (!snap) return null;
    if (Date.now() - snap.at > cacheTtlMs) {
      snapshots.delete(key);
      return null;
    }
    return snap;
  }

  function writeSnapshot(key, payload) {
    if (!cacheTtlMs) return;
    if (snapshots.size >= maxSnapshots) {
      const oldest = [...snapshots.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) snapshots.delete(oldest[0]);
    }
    snapshots.set(key, { at: Date.now(), payload });
  }

  /**
   * 统一取数入口。
   * 成功：{ data, dataSource, dataState }
   * 失败（数据源不可用且无快照）：{ data, dataSource, dataState: 'unavailable', dataSource.degraded: true }
   * 任何情况下都返回结构完整的数据，绝不把网络故障变成 500。
   */
  async function call(kind, params = {}) {
    let entry;
    try {
      entry = resolve(params.source);
    } catch (e) {
      if (e instanceof SourceError) {
        return degradedEmpty(kind, params, params.source, e);
      }
      throw e;
    }
    const key = snapshotKey(entry, kind, params);
    const base = {
      id: entry.id,
      type: entry.type,
      label: entry.label,
      target: entry.type === 'remote' ? entry.baseUrl : (entry.path || config.storage.path),
    };

    try {
      const adapter = adapterFor(entry);
      const capabilities = adapter.capabilities || {};
      if (Array.isArray(capabilities.kinds) && !capabilities.kinds.includes(kind)) {
        throw new SourceError(
          'unsupported_kind',
          `数据源 ${entry.label}（${entry.type}）不支持「${kind}」报表（支持：${capabilities.kinds.join(' / ')}）`,
          { sourceId: entry.id },
        );
      }
      // 用量分析的取数路径：对端/适配器不支持聚合表时自动回落到原始流水
      let effective = params;
      if (kind === 'usage' && params.path === 'aggregate'
        && Array.isArray(capabilities.usagePath) && !capabilities.usagePath.includes('aggregate')) {
        effective = { ...params, path: 'logs' };
      }

      const started = Date.now();
      const result = await adapter.read(kind, effective);
      const data = result?.data;
      const latencyMs = result?.latencyMs ?? (Date.now() - started);
      const cleaned = mergeShape(kind, stripMeta(data), effective);
      writeSnapshot(key, cleaned);
      health.set(entry.id, { ok: true, latencyMs, at: new Date().toISOString(), reason: null });
      return {
        data: cleaned,
        dataState: cleaned.dataState || inferDataState(kind, cleaned),
        dataSource: {
          ...base,
          degraded: false,
          stale: false,
          latencyMs,
          available: true,
          scannedAt: cleaned.generatedAt || null,
        },
      };
    } catch (e) {
      // 参数类错误（例如非法的 bucket）是调用方的问题，不能伪装成"数据源不可用"
      if (e instanceof GatewayError && e.status >= 400 && e.status < 500) throw e;
      const reason = e?.message || String(e);
      health.set(entry.id, { ok: false, latencyMs: null, at: new Date().toISOString(), reason });
      const snap = readSnapshot(key);
      if (snap) {
        return {
          data: { ...snap.payload, dataState: 'partial' },
          dataState: 'partial',
          dataSource: {
            ...base,
            degraded: true,
            stale: true,
            available: false,
            reason,
            cachedAt: new Date(snap.at).toISOString(),
          },
        };
      }
      return degradedEmpty(kind, params, entry.id, e, base);
    }
  }

  function degradedEmpty(kind, params, sourceId, error, base = null) {
    const win = params.win || { from: null, to: null, label: params.window || '' };
    const reason = error?.message || '数据源不可用';
    const shape = emptyShape(kind, win, params);
    return {
      data: shape,
      dataState: 'unavailable',
      dataSource: {
        ...(base || { id: sourceId, type: 'unknown', label: String(sourceId || '未知数据源'), target: null }),
        degraded: true,
        stale: false,
        available: false,
        reason,
        code: error?.code || 'source_unavailable',
      },
    };
  }

  /** 探测一个数据源是否可用（看板顶部"数据源"卡片用） */
  async function probe(sourceId) {
    let entry;
    try {
      entry = resolve(sourceId);
    } catch (e) {
      return { id: sourceId, ok: false, latencyMs: null, reason: e.message, at: new Date().toISOString() };
    }
    try {
      const result = await adapterFor(entry).probe();
      health.set(entry.id, { ok: true, latencyMs: result.latencyMs, at: new Date().toISOString(), reason: null, info: result.info || null });
      return { id: entry.id, ok: true, latencyMs: result.latencyMs, reason: null, info: result.info || null, at: new Date().toISOString() };
    } catch (e) {
      health.set(entry.id, { ok: false, latencyMs: null, at: new Date().toISOString(), reason: e.message });
      return { id: entry.id, ok: false, latencyMs: null, reason: e.message, at: new Date().toISOString() };
    }
  }

  function close() {
    for (const { db } of extraStores.values()) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
    for (const adapter of adapters.values()) {
      try {
        adapter.close?.();
      } catch {
        /* ignore */
      }
    }
    extraStores.clear();
    adapters.clear();
    snapshots.clear();
  }

  /** 筛选下拉框候选值：跟随数据源（远端返回它自己的实体清单） */
  async function options(sourceId) {
    let entry;
    try {
      entry = resolve(sourceId);
    } catch (e) {
      return {
        tenants: [], users: [], businesses: [], models: [], services: [], servers: [],
        error: e.message,
        generatedAt: new Date().toISOString(),
      };
    }
    try {
      return await adapterFor(entry).options();
    } catch (e) {
      return {
        tenants: [], users: [], businesses: [], models: [], services: [], servers: [],
        error: e.message,
        generatedAt: new Date().toISOString(),
      };
    }
  }

  return { list, call, probe, options, close, get defaultId() { return defaultId; } };
}

/* ------------------------------- 内部工具 ------------------------------- */

/** 去掉数据源元信息，避免远端 payload 把"对端的数据源"污染到本端 */
function stripMeta(data) {
  if (!data || typeof data !== 'object') return data;
  const { dataSourceInfo, ...rest } = data;
  return rest;
}

/**
 * 老版本对端（V0.13.0 及更早）的分析接口字段不全：
 * 这里用本地空壳补齐，保证前端只面对一种结构。
 */
function mergeShape(kind, payload, params) {
  const win = params.win || { from: null, to: null, label: '' };
  const shape = emptyShape(kind, win, params);
  const merged = { ...shape, ...(payload || {}) };
  if (!payload || payload.dataState === undefined) delete merged.dataState;
  if (kind === 'experienceDetail') {
    merged.summary = { ...shape.summary, ...(payload?.summary || {}) };
    merged.coverage = { ...shape.coverage, ...(payload?.coverage || {}) };
    merged.breakdowns = payload?.breakdowns || {};
  }
  if (kind === 'usage') {
    merged.totals = { ...shape.totals, ...(payload?.totals || {}) };
    merged.coverage = { ...shape.coverage, ...(payload?.coverage || {}) };
    merged.window = { ...shape.window, ...(payload?.window || {}) };
    merged.notes = Array.isArray(payload?.notes) ? payload.notes : shape.notes;
    merged.options = payload?.options || shape.options;
  }
  if (kind === 'overview') {
    merged.kpis = { ...shape.kpis, ...(payload?.kpis || {}) };
  }
  return merged;
}

/** 老对端不返回 dataState：按行数反推，避免把"没有数据"标成 ok */
function inferDataState(kind, data) {
  const requests = {
    overview: data.kpis?.requests,
    usage: data.totals?.requests ?? sumRows(data.rows),
    requests: data.total,
    experience: data.totals?.requests ?? sumRows(data.rows),
    experienceDetail: data.summary?.requests,
  }[kind];
  if (requests === undefined || requests === null) return 'ok';
  return Number(requests) > 0 ? 'ok' : 'empty';
}

function sumRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  return rows.reduce((sum, row) => sum + (Number(row.requests) || 0), 0);
}

/** 降级时的空壳：字段与正常响应一致，前端不需要写两套渲染 */
function emptyShape(kind, win, params) {
  const window = {
    from: win.from,
    to: win.to,
    label: win.label,
    bucket: params.bucket || '1h',
    bucketSeconds: bucketSecondsOf(win, params.bucket),
  };
  switch (kind) {
    case 'overview':
      return {
        window,
        kpis: {
          requests: 0, successes: 0, failures: 0, cancelled: 0, successRate: null,
          inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, costUsd: 0,
          avgTtftMs: null, avgTpotMs: null, avgLatencyMs: null, p95TtftMs: null, p95TpotMs: null,
          p95LatencyMs: null, throughputTps: 0,
        },
        series: [],
        breakdowns: { businesses: [], models: [] },
        models: [],
        sla: { evaluation: [], overall: null },
        dataSource: { live: 0, seed: 0 },
        counts: { tenants: 0, users: 0, businesses: 0, keys: 0, keysPaused: 0, models: 0, endpoints: 0, services: 0, logs: 0 },
        dataState: 'unavailable',
      };
    case 'usage':
      return {
        window,
        groupBy: params.groupBy || 'business',
        filters: params.filters || {},
        path: params.path || 'logs',
        rows: [],
        series: [],
        totals: {
          requests: 0, successes: 0, failures: 0, cancelled: 0, successRate: null,
          inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, costUsd: 0,
          avgTtftMs: null, avgLatencyMs: null, avgTokensPerRequest: null,
          ttft: { p50: null, p95: null, n: 0 },
          latency: { p50: null, p95: null, n: 0 },
          tokens: 0, throughputTps: 0,
        },
        coverage: { requests: 0, ttft: 0, latency: 0, tokens: 0 },
        buckets: 0,
        notes: [],
        partial: false,
        options: { tenants: [], users: [], businesses: [], models: [], services: [], servers: [] },
        dataState: 'unavailable',
      };
    case 'requests':
      return {
        window,
        total: 0,
        limit: params.limit || 50,
        offset: params.offset || 0,
        rows: [],
        dataState: 'unavailable',
      };
    case 'experience':
      return {
        window,
        groupBy: params.groupBy || 'server',
        source: params.experienceSource || 'raw',
        rows: [],
        totals: { requests: 0, successes: 0, failures: 0 },
        coverage: { ttft: 0, ttfb: 0, itl: 0, e2e: 0, clientTtfb: 0 },
        servers: [],
        notes: [],
        dataState: 'unavailable',
      };
    case 'experienceDetail':
      return {
        window,
        filters: params.filters || {},
        groupBy: params.groupBy || 'model',
        summary: {
          key: 'total', name: '合计', requests: 0, successes: 0, failures: 0, cancelled: 0,
          successRate: null, streams: 0, outputTokens: 0,
          ttft: { p50: null, p95: null, min: null, max: null, n: 0 },
          ttfb: { p50: null, p95: null, min: null, max: null, n: 0 },
          itl: { p50: null, p95: null, min: null, max: null, n: 0 },
          e2e: { p50: null, p95: null, min: null, max: null, n: 0 },
          clientTtfb: { p50: null, p95: null, min: null, max: null, n: 0 },
          clientTotal: { p50: null, p95: null, min: null, max: null, n: 0 },
        },
        series: [],
        breakdowns: {},
        coverage: { ttft: 0, ttfb: 0, itl: 0, e2e: 0, clientTtfb: 0, clientTotal: 0 },
        notes: [],
        dataState: 'unavailable',
      };
    default:
      return { window, dataState: 'unavailable' };
  }
}

/** 空壳里的粒度：非法/缺省值不抛错，回落到 1h */
function bucketSecondsOf(win, requested) {
  try {
    const span = Number(win?.spanMs) || (win?.from && win?.to ? Date.parse(win.to) - Date.parse(win.from) : 0);
    return resolveBucket(span, requested).seconds;
  } catch {
    return 3600;
  }
}
