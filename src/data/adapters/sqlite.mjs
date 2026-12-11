/**
 * SQLite 适配器：读本机主库，或只读打开的另一个 SQLite 文件。
 *
 * 它只做一件事：把 `kind + params` 翻译成 queries.mjs 里的构建函数。
 * 连接复用、只读打开、降级都由 source.mjs 通过 `getStore()` 注入 —— 适配器不持有生命周期。
 */
import {
  buildExperience,
  buildExperienceDetail,
  buildOptions,
  buildOverview,
  buildRequests,
  buildUsage,
} from '../queries.mjs';
import { SourceError } from '../errors.mjs';

/** 适配器能回答的问题种类（与 /admin/api 的路由一一对应） */
export const SQLITE_KINDS = ['overview', 'usage', 'requests', 'experience', 'experienceDetail'];

/**
 * @param {{entry: object, getStore: () => import('../../repo.mjs').Store, config: object}} deps
 */
export function createSqliteAdapter({ entry, getStore, config }) {
  function read(kind, params = {}) {
    const store = getStore();
    switch (kind) {
      case 'overview':
        return buildOverview({ store, win: params.win, filters: params.filters });
      case 'usage':
        return buildUsage({
          store,
          win: params.win,
          filters: params.filters,
          groupBy: params.groupBy,
          limit: params.limit,
          requestedBucket: params.bucket,
          path: params.path,
          sortBy: params.sortBy,
        });
      case 'requests':
        return buildRequests({
          store,
          win: params.win,
          filters: params.filters,
          limit: params.limit,
          offset: params.offset,
        });
      case 'experience':
        return buildExperience({
          store,
          win: params.win,
          filters: params.filters,
          groupBy: params.groupBy,
          source: params.experienceSource,
          limit: params.limit,
        });
      case 'experienceDetail':
        return buildExperienceDetail({
          store,
          win: params.win,
          filters: params.filters,
          dimensions: params.dimensions,
          bucket: params.bucket,
          limit: params.limit,
          groupBy: params.groupBy,
        });
      default: {
        const valid = SQLITE_KINDS.join(' / ');
        throw new SourceError('unknown_kind', `不支持的数据类型: ${kind}（可用：${valid}）`, {
          sourceId: entry.id,
        });
      }
    }
  }

  return {
    type: 'sqlite',
    capabilities: { kinds: [...SQLITE_KINDS], usagePath: ['logs', 'aggregate'] },
    read(kind, params = {}) {
      const startedAt = Date.now();
      const data = read(kind, params);
      return { data, latencyMs: Date.now() - startedAt };
    },
    options() {
      return buildOptions({ store: getStore() });
    },
    probe() {
      const store = getStore();
      const startedAt = Date.now();
      const rows = store.get('select count(*) as c from request_logs');
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        reason: null,
        info: {
          profile: config.profile,
          requests: rows?.c || 0,
          file: entry.path || config.storage.path,
        },
      };
    },
  };
}
