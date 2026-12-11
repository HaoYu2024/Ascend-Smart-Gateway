/**
 * 远端适配器：通过 HTTP 读另一个网关的 `/admin/api/*` 分析接口。
 *
 * 对端只要实现了同一套接口（不一定是本网关，也可以是任何按这个契约返回 JSON 的
 * 查询服务），就能作为"远端数据库"接入：V0.15 计划里的 PostgreSQL 数据面就是
 * 通过这个契约被看板消费的。
 *
 * 三类失败都带可操作的原因，绝不伪装成"没有数据"：
 *   * 连不上 / 超时 → remote_unreachable / remote_timeout
 *   * 401 / 403     → remote_unauthorized（提示检查 token）
 *   * 404           → remote_not_supported（对端版本过旧）
 */
import { SourceError } from '../errors.mjs';

/** kind → 远端路径（与 admin.mjs 的路由一一对应） */
export const REMOTE_PATHS = {
  overview: '/overview',
  usage: '/usage',
  requests: '/requests',
  experience: '/experience',
  experienceDetail: '/experience/detail',
};

export const REMOTE_KINDS = Object.keys(REMOTE_PATHS);

const FILTER_KEYS = {
  tenantId: 'tenant_id',
  userId: 'user_id',
  businessId: 'business_id',
  modelId: 'model_id',
  serviceId: 'service_id',
  serverId: 'server_id',
  endpointId: 'endpoint_id',
  apiKeyId: 'api_key_id',
  status: 'status',
};

function flattenFilters(filters = {}) {
  const out = {};
  for (const [key, param] of Object.entries(FILTER_KEYS)) {
    const value = filters[key];
    if (value !== undefined && value !== null && value !== '') out[param] = value;
  }
  return out;
}

function toQuery(params) {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      sp.set(key, value.join(','));
      continue;
    }
    sp.set(key, String(value));
  }
  // 远端内部一律读它自己的本地库，避免多个网关互相转发成环
  sp.set('source', 'local');
  return sp.toString();
}

/**
 * @param {{entry: object}} deps
 */
export function createRemoteAdapter({ entry }) {
  const baseUrl = entry.baseUrl;
  const adminPath = entry.adminPath;
  const timeoutMs = entry.timeoutMs || 3000;

  async function request(path, query) {
    const url = `${baseUrl}${adminPath}/api${path}?${query}`;
    const startedAt = Date.now();
    let response;
    try {
      response = await fetch(url, {
        headers: { 'x-admin-token': entry.token || '', accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timedOut = /abort|timeout/i.test(e?.name || '') || /abort/i.test(e?.message || '');
      throw new SourceError(
        timedOut ? 'remote_timeout' : 'remote_unreachable',
        `${entry.label}（${baseUrl}）${timedOut ? '响应超时' : '连接失败'}：${e.message}`,
        { sourceId: entry.id, retryable: true },
      );
    }
    const latencyMs = Date.now() - startedAt;
    if (response.status === 401 || response.status === 403) {
      throw new SourceError(
        'remote_unauthorized',
        `${entry.label} 拒绝访问（HTTP ${response.status}）：请检查 data_sources.${entry.id}.token`,
        { sourceId: entry.id },
      );
    }
    if (response.status === 404) {
      throw new SourceError(
        'remote_not_supported',
        `${entry.label} 不支持该接口（HTTP 404）：对端版本可能低于 V0.13.1`,
        { sourceId: entry.id },
      );
    }
    if (!response.ok) {
      throw new SourceError('remote_error', `${entry.label} 返回 HTTP ${response.status}`, {
        sourceId: entry.id,
        retryable: response.status >= 500,
      });
    }
    let payload;
    try {
      payload = await response.json();
    } catch (e) {
      throw new SourceError('remote_bad_payload', `${entry.label} 返回的不是合法 JSON：${e.message}`, {
        sourceId: entry.id,
      });
    }
    return { payload, latencyMs };
  }

  return {
    type: 'remote',
    capabilities: { kinds: [...REMOTE_KINDS], usagePath: ['logs'] },
    async read(kind, params = {}) {
      const path = REMOTE_PATHS[kind];
      if (!path) {
        throw new SourceError('unknown_kind', `不支持的数据类型: ${kind}`, { sourceId: entry.id });
      }
      const query = toQuery({
        from: params.win?.from,
        to: params.win?.to,
        window: params.win?.label,
        group_by: params.groupBy,
        bucket: params.bucket,
        path: params.path,
        sort: params.sortBy,
        dimensions: params.dimensions,
        limit: params.limit,
        offset: params.offset,
        mode: params.experienceSource,
        ...flattenFilters(params.filters),
      });
      const { payload, latencyMs } = await request(path, query);
      return { data: payload, latencyMs };
    },
    async options() {
      const { payload } = await request('/data/options', 'source=local');
      return payload;
    },
    async probe() {
      const startedAt = Date.now();
      const response = await fetch(`${baseUrl}/healthz`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(Math.min(timeoutMs, 2500)),
      });
      const latencyMs = Date.now() - startedAt;
      let info = null;
      try {
        info = await response.json();
      } catch {
        info = null;
      }
      if (!response.ok) {
        throw new SourceError('remote_error', `健康检查返回 HTTP ${response.status}`, { sourceId: entry.id });
      }
      return { ok: true, latencyMs, reason: null, info };
    },
  };
}
