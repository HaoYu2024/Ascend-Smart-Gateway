/**
 * 数据访问层。全部 SQL 收敛在这里，业务层不直接写 SQL。
 * 表结构见 db.mjs：tenants / users / businesses / api_keys / models / endpoints /
 * services / request_logs / usage_hourly / usage_daily / sla_policies / audit_logs /
 * metric_samples / settings
 */
import {
  GatewayError,
  addDaysToDate,
  dateDiffDays,
  dayBucket,
  gatewayDate,
  hourBucket,
  isoFromMs,
  isoNow,
  isValidDateString,
  parseJson,
  randomToken,
  safeEqualHex,
  sha256Hex,
  shortId,
  truncate,
  boolToInt,
  intToBool,
} from './util.mjs';
import {
  LIKE_ESCAPE,
  duplicateError,
  escapeLike,
  isUniqueConstraintError,
  normalizeBlock,
  normalizeEmail,
  normalizeEnum,
  normalizeEnvName,
  normalizeId,
  normalizeInt,
  normalizeLine,
  normalizeLimit,
  normalizeOffset,
  normalizeOptionalInt,
  normalizeUrl,
  sqlIdent,
} from './guard.mjs';
import { getDialect } from './store/dialect.mjs';
import { withTransaction } from './db.mjs';
import {
  addSample,
  emptyHistogram,
  histogramQuantile,
  parseHistogram,
  serializeHistogram,
} from './observability/histogram.mjs';



/** 体验分析支持的维度 → request_logs 列 */
const EXPERIENCE_DIMENSION_COLUMNS = {
  server: 'server_id',
  tenant: 'tenant_id',
  user: 'user_id',
  business: 'business_id',
  model: 'model_id',
  service: 'service_id',
  endpoint: 'endpoint_id',
  deployment: 'deployment_mode',
};

export const EXPERIENCE_DIMENSIONS = Object.keys(EXPERIENCE_DIMENSION_COLUMNS);

/** 参与分位计算的时延列（顺序即前端列顺序） */
const EXPERIENCE_METRIC_COLUMNS = [
  'ttft_ms',
  'ttfb_ms',
  'itl_mean_ms',
  'latency_ms',
  'client_ttfb_ms',
  'client_total_ms',
];

/** 最近秩分位：与 SQL `order by col limit 1 offset floor((n-1)*p)` 完全一致 */
function quantileOfSorted(sorted, p) {
  if (!sorted || sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return Math.round(sorted[index] * 100) / 100;
}

function pickMetric(metrics, column) {
  const stat = metrics[column] || { p50: null, p95: null, min: null, max: null, n: 0 };
  return { p50: stat.p50, p95: stat.p95, min: stat.min, max: stat.max, n: stat.n };
}

/** 把 ISO 时间戳对齐到步长的桶起点（自定义粒度用） */
function bucketStartIso(iso, seconds) {
  const ms = Date.parse(iso);
  const step = Math.max(60, Number(seconds) || 0) * 1000;
  if (!Number.isFinite(ms) || step <= 0) return String(iso);
  return new Date(Math.floor(ms / step) * step).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function emptySeriesRow(bucket) {
  const empty = { p50: null, p95: null, min: null, max: null, n: 0 };
  return {
    bucket,
    requests: 0,
    successes: 0,
    failures: 0,
    cancelled: 0,
    successRate: null,
    outputTokens: 0,
    ttft: { ...empty },
    itl: { ...empty },
    e2e: { ...empty },
    clientTtfb: { ...empty },
  };
}

/**
 * 补齐空桶：自定义粒度下时间轴必须连续，否则折线会把两段隔开几小时的数据连成一条直线。
 * 桶数超过 400 就不补（避免响应体膨胀），前端会按实际点绘制。
 *
 * makeEmpty 让调用方决定空桶的形状：用量报表的空桶带 input/output Token，
 * 体验报表的空桶带六个分位指标，两者不能共用同一个空壳。
 */
function fillSeriesBuckets(series, from, to, seconds, makeEmpty = emptySeriesRow) {
  const step = Math.max(60, Number(seconds) || 0) * 1000;
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || step <= 0 || toMs <= fromMs) return series;
  const count = Math.ceil((toMs - fromMs) / step);
  if (count <= 0 || count > 400) return series;
  const byBucket = new Map(series.map((row) => [row.bucket, row]));
  const out = [];
  for (let t = Math.floor(fromMs / step) * step; t < toMs; t += step) {
    const key = new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
    out.push(byBucket.get(key) || makeEmpty(key));
  }
  return out;
}

/** 用量曲线的空桶：字段与有数据的桶完全一致，前端不用写两套渲染 */
function emptyUsageSeriesRow(bucket) {
  return {
    bucket,
    requests: 0,
    successes: 0,
    failures: 0,
    cancelled: 0,
    successRate: null,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    avgTtftMs: null,
    avgLatencyMs: null,
    avgTokensPerRequest: null,
  };
}

/**
 * 用量报表的聚合列。口径与 usageBreakdown 完全一致（成功率、失败包含哪些状态、
 * Token 是 sum 而不是 count），这样"表格某一行"和"合计"永远对得上。
 */
const USAGE_SUM_COLUMNS = `count(*) as requests,
  sum(case when status = 'success' then 1 else 0 end) as successes,
  sum(case when status in ('error','timeout','upstream_error') then 1 else 0 end) as failures,
  sum(case when status = 'cancelled' then 1 else 0 end) as cancelled,
  coalesce(sum(input_tokens), 0) as input_tokens,
  coalesce(sum(output_tokens), 0) as output_tokens,
  coalesce(sum(cached_tokens), 0) as cached_tokens,
  sum(case when (coalesce(input_tokens, 0) + coalesce(output_tokens, 0)) > 0 then 1 else 0 end) as token_rows,
  coalesce(sum(cost_usd), 0) as cost_usd,
  avg(ttft_ms) as avg_ttft,
  avg(latency_ms) as avg_latency`;

function round2(value) {
  return value === null || value === undefined ? null : Math.round(value * 100) / 100;
}

/** SQL 聚合行 → 用量行（合计 / 分组 / 时间桶共用一种形状） */
function mapUsageAggregate(row, { bucket = null, key = null, name = null } = {}) {
  const requests = Number(row?.requests) || 0;
  const successes = Number(row?.successes) || 0;
  const inputTokens = Number(row?.input_tokens) || 0;
  const outputTokens = Number(row?.output_tokens) || 0;
  const totalTokens = inputTokens + outputTokens;
  const item = {
    requests,
    successes,
    failures: Number(row?.failures) || 0,
    cancelled: Number(row?.cancelled) || 0,
    successRate: requests ? Math.round((successes / requests) * 10000) / 10000 : null,
    inputTokens,
    outputTokens,
    cachedTokens: Number(row?.cached_tokens) || 0,
    totalTokens,
    tokenRows: Number(row?.token_rows) || 0,
    costUsd: Math.round((Number(row?.cost_usd) || 0) * 1e6) / 1e6,
    avgTtftMs: round2(row?.avg_ttft),
    avgLatencyMs: round2(row?.avg_latency),
    avgTokensPerRequest: requests ? Math.round((totalTokens / requests) * 100) / 100 : null,
  };
  if (bucket !== null) item.bucket = bucket;
  if (key !== null) {
    item.key = key;
    item.name = name || key;
  }
  return item;
}

/** SQLite 的 epoch 秒 → 与库里一致的 ISO 文本（秒级、带 Z） */
function epochToIso(epoch) {
  return new Date(Number(epoch) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function emptyExperienceAcc(key) {
  return {
    key,
    requests: 0,
    successes: 0,
    failures: 0,
    cancelled: 0,
    streams: 0,
    outputTokens: 0,
    samples: Object.fromEntries(EXPERIENCE_METRIC_COLUMNS.map((column) => [column, []])),
  };
}


function mapModel(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id ?? null,
    backendModel: row.backend_model,
    protocol: row.protocol,
    engine: row.engine,
    hardware: row.hardware,
    description: row.description,
    aliases: parseJson(row.aliases, []),
    enabled: intToBool(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEndpoint(row) {
  if (!row) return null;
  return {
    id: row.id,
    modelId: row.model_id,
    baseUrl: row.base_url,
    protocol: row.protocol,
    hasApiKey: Boolean(row.api_key),
    weight: row.weight,
    metricsEndpoint: row.metrics_endpoint,
    serverId: row.server_id ?? null,
    deploymentMode: row.deployment_mode || 'unknown',
    lbVip: row.lb_vip ?? null,
    engine: row.engine,
    hardware: row.hardware,
    health: row.health,
    consecutiveFailures: row.consecutive_failures,
    lastCheckedAt: row.last_checked_at,
    lastError: row.last_error,
    lastUsedAt: row.last_used_at,
    enabled: intToBool(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTenant(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    contact: row.contact,
    allowSuperKey: Boolean(row.allow_super_key),
    note: row.note,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    role: row.role,
    email: row.email,
    allowGlobalKey: Boolean(row.allow_global_key),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapBusiness(row) {
  if (!row) return null;
  return {
    allowSelfIssue: Boolean(row.allow_self_issue),
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    ownerUserId: row.owner_user_id,
    description: row.description,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 密钥列表统一带出归属名称，避免看板为每行再查一次租户/用户/业务 */
const KEY_SELECT = `select k.*, t.name as tenant_name, u.name as user_name, b.name as business_name
  from api_keys k
  left join tenants t on t.id = k.tenant_id
  left join users u on u.id = k.user_id
  left join businesses b on b.id = k.business_id`;

/**
 * 密钥是否过期：
 *   1) 有精确 expires_at（如邀请码）时以精确时间为准；
 *   2) 否则按"有效日期 expires_on"判断——网关当天 > 有效日期才失效，到期日当天仍可用。
 */
function isKeyExpired(row, clock = null) {
  const today = clock?.today || gatewayDate();
  const now = clock?.now || isoNow();
  if (row.expires_at && row.expires_at <= now) return true;
  if (row.expires_on && row.expires_on < today) return true;
  return false;
}

function mapKey(row, clock = null) {
  if (!row) return null;
  const expiresAt = row.expires_at || null;
  const expiresOn = row.expires_on || null;
  const today = clock?.today || gatewayDate();
  const expired = isKeyExpired(row, clock);
  return {
    scope: row.scope,
    id: row.id,
    tenantId: row.tenant_id,
    tenantName: row.tenant_name ?? null,
    userId: row.user_id,
    userName: row.user_name ?? null,
    businessId: row.business_id,
    businessName: row.business_name ?? null,
    label: row.label,
    maskedKey: row.masked_key,
    status: row.status,
    expired,
    expiresAt,
    expiresOn,
    remainingDays: expiresOn && !expired ? dateDiffDays(today, expiresOn) : null,
    lastUsedAt: row.last_used_at,
    requestCount: row.request_count,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    pausedAt: row.paused_at ?? null,
    pauseReason: row.pause_reason ?? null,
    deletedAt: row.deleted_at ?? null,
    debugEnabled: intToBool(row.debug_enabled),
  };
}

function mapDebugRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    scenarioId: row.scenario_id,
    scenarioTitle: row.scenario_title ?? null,
    scenarioGroup: row.scenario_group ?? null,
    status: row.status,
    actor: row.actor ?? null,
    actorRole: row.actor_role ?? null,
    actorScope: row.actor_scope ?? null,
    via: row.via ?? null,
    tenantId: row.tenant_id ?? null,
    userId: row.user_id ?? null,
    businessId: row.business_id ?? null,
    apiKeyId: row.api_key_id ?? null,
    modelId: row.model_id ?? null,
    actualModelId: row.actual_model_id ?? null,
    endpointId: row.endpoint_id ?? null,
    serverId: row.server_id ?? null,
    stream: intToBool(row.stream),
    protocol: row.protocol ?? null,
    upstreamProtocol: row.upstream_protocol ?? null,
    params: parseJson(row.params, null),
    output: parseJson(row.output, null),
    trace: parseJson(row.trace, []),
    perf: parseJson(row.perf, null),
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    ttftMs: row.ttft_ms ?? null,
    ttfbMs: row.ttfb_ms ?? null,
    latencyMs: row.latency_ms ?? null,
    inputTokens: row.input_tokens ?? null,
    outputTokens: row.output_tokens ?? null,
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? null,
    dataSource: row.data_source || 'debug',
  };
}

function mapService(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id ?? null,
    name: row.name,
    baseUrl: row.base_url,
    protocol: row.protocol,
    hasApiKey: Boolean(row.api_key),
    allowPaths: parseJson(row.allow_paths, []),
    enabled: intToBool(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapServer(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    host: row.host,
    region: row.region,
    zone: row.zone,
    npuModel: row.npu_model,
    npuCount: row.npu_count,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEmergencyContact(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    tenantId: row.tenant_id,
    userId: row.user_id,
    businessId: row.business_id,
    enabled: intToBool(row.enabled),
    note: row.note,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEmergencyEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    severity: row.severity,
    status: row.status,
    triggerSource: row.trigger_source,
    dedupeKey: row.dedupe_key,
    summary: row.summary,
    detail: parseJson(row.detail, null),
    recipients: row.recipients,
    delivered: row.delivered,
    failed: row.failed,
    transport: row.transport,
    owner: row.owner,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ackedAt: row.acked_at,
    ackedBy: row.acked_by,
    extra: parseJson(row.extra, null),
  };
}

function mapEmergencyDelivery(row) {
  if (!row) return null;
  return {
    id: row.id,
    eventId: row.event_id,
    contactId: row.contact_id,
    recipient: row.recipient,
    role: row.role,
    transport: row.transport,
    status: row.status,
    attempts: row.attempts,
    httpStatus: row.http_status,
    providerId: row.provider_id,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEmergencyLease(row) {
  if (!row) return null;
  return {
    name: row.name,
    owner: row.owner,
    epoch: row.epoch,
    networkOk: intToBool(row.network_ok),
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

function mapLog(row) {
  if (!row) return null;
  return {
    id: row.id,
    requestId: row.request_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    businessId: row.business_id,
    apiKeyId: row.api_key_id,
    modelId: row.model_id,
    actualModelId: row.actual_model_id,
    endpointId: row.endpoint_id,
    serviceId: row.service_id,
    protocol: row.protocol,
    upstreamProtocol: row.upstream_protocol,
    stream: intToBool(row.stream),
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedTokens: row.cached_tokens,
    reasoningTokens: row.reasoning_tokens,
    usageSource: row.usage_source,
    ttftMs: row.ttft_ms,
    tpotMs: row.tpot_ms,
    latencyMs: row.latency_ms,
    status: row.status,
    errorCode: row.error_code,
    httpStatus: row.http_status,
    clientIp: row.client_ip,
    userAgent: row.user_agent,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    costUsd: row.cost_usd,
    dataSource: row.data_source,
    serverId: row.server_id ?? null,
    deploymentMode: row.deployment_mode ?? null,
    ttfbMs: row.ttfb_ms ?? null,
    itlMeanMs: row.itl_mean_ms ?? null,
    itlP50Ms: row.itl_p50_ms ?? null,
    itlP95Ms: row.itl_p95_ms ?? null,
    itlMaxMs: row.itl_max_ms ?? null,
    chunkCount: row.chunk_count ?? null,
    clientDnsMs: row.client_dns_ms ?? null,
    clientConnectMs: row.client_connect_ms ?? null,
    clientTtfbMs: row.client_ttfb_ms ?? null,
    clientTotalMs: row.client_total_ms ?? null,
    clientSpeedBps: row.client_speed_bps ?? null,
    timingSource: row.timing_source ?? null,
  };
}

function isAlignedWindow(from, to, bucketMs) {
  const start = Date.parse(from);
  const end = Date.parse(to);
  return Number.isFinite(start) && Number.isFinite(end)
    && start % bucketMs === 0 && end % bucketMs === 0;
}

export class Store {
  constructor(db, config, dialect = null) {
    this.db = db;
    this.config = config;
    this.dialect = dialect || getDialect('sqlite');
    this.statements = new Map();
    this.rrState = new Map();
  }

  /* ----------------------------- 基础工具 ----------------------------- */

  stmt(sql) {
    let cached = this.statements.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.statements.set(sql, cached);
    }
    return cached;
  }

  run(sql, ...params) {
    return this.stmt(sql).run(...params);
  }

  get(sql, ...params) {
    return this.stmt(sql).get(...params);
  }

  all(sql, ...params) {
    return this.stmt(sql).all(...params);
  }

  transaction(fn) {
    return withTransaction(this.db, fn);
  }

  /* ----------------------------- 租户 / 用户 / 业务 ----------------------------- */

  listTenants() {
    return this.all('select * from tenants order by id').map(mapTenant);
  }

  getTenant(id) {
    return mapTenant(this.get('select * from tenants where id = ?', id));
  }

  /* ----------------------------- 写入护栏 ----------------------------- */

  /**
   * 决定写入用的主键：
   *   * 调用方给了 ID   → 必须通过字符集校验（这是服务端唯一可信的入口）
   *   * 调用方没给 ID   → 生成短 ID
   *
   * 注意：生成出来的 ID 如果撞上已有记录，insert 会命中主键约束，
   * 由 insertOr409 转成 409 报错 —— 绝不会像以前那样被 on conflict 静默覆盖。
   */
  resolveWriteId({ id, kind }) {
    const value = id === null || id === undefined ? '' : String(id).trim();
    if (value) return normalizeId(value, kind);
    const prefix = {
      tenant: 't', user: 'u', business: 'b', model: 'm',
      endpoint: 'ep', service: 'svc', server: 'srv', sla: 'sla', key: 'key',
    }[kind] || 'x';
    return shortId(prefix, 4);
  }

  /**
   * 执行 insert；命中唯一约束说明主键已被占用。
   * 这里转成 409 而不是 500，也绝不改成 upsert —— 静默覆盖正是要消除的问题。
   */
  insertOr409(label, id, fn) {
    try {
      fn();
    } catch (e) {
      if (isUniqueConstraintError(e)) throw duplicateError(label, id);
      throw e;
    }
  }

  /** 更新前确认目标存在：不存在就 404，避免 update 静默影响 0 行 */
  requireRow(table, id, kind, { code, label }) {
    const value = normalizeId(id, kind);
    if (!this.get(`select 1 as hit from ${sqlIdent(table)} where id = ?`, value)) {
      throw new GatewayError(code, `${label}不存在: ${value}`, 404);
    }
    return value;
  }

  /** 身份对象换租户：已有有效密钥时拒绝，避免"钥匙还在旧租户、身份已经搬走" */
  assertTenantMove({ table, id, fromTenantId, toTenantId }) {
    if (!fromTenantId || fromTenantId === toTenantId) return;
    const column = table === 'users' ? 'user_id' : 'business_id';
    const keys = this.get(
      `select count(*) as c from api_keys where ${sqlIdent(column)} = ? and status in ('active','paused')`,
      id,
    )?.c || 0;
    if (keys > 0) {
      throw new GatewayError(
        'identity_has_keys',
        `该对象仍有 ${keys} 个有效密钥，不能跨租户迁移；请先吊销或删除这些密钥`,
        409,
      );
    }
  }

  /* ----------------------------- 租户 / 用户 / 业务 ----------------------------- */

  listUsers({ tenantId } = {}) {
    const rows = tenantId
      ? this.all('select * from users where tenant_id = ? order by id', tenantId)
      : this.all('select * from users order by tenant_id, id');
    return rows.map(mapUser);
  }

  getUser(id) {
    return mapUser(this.get('select * from users where id = ?', id));
  }

  listBusinesses({ tenantId } = {}) {
    const rows = tenantId
      ? this.all('select * from businesses where tenant_id = ? order by id', tenantId)
      : this.all('select * from businesses order by tenant_id, id');
    return rows.map(mapBusiness);
  }

  getBusiness(id) {
    return mapBusiness(this.get('select * from businesses where id = ?', id));
  }

  tenantRecord({ name, contact = null, note = null, status = 'active' }) {
    return {
      name: normalizeLine(name, { field: '租户名称', max: 120, required: true }),
      contact: normalizeLine(contact, { field: '联系人', max: 200 }),
      note: normalizeBlock(note, { field: '备注', max: 2000 }),
      status: normalizeEnum(status, { field: '租户状态', allowed: ['active', 'disabled'], fallback: 'active' }),
    };
  }

  userRecord({ tenantId, name, role = 'member', email = null, status = 'active' }) {
    return {
      tenantId: normalizeId(tenantId, 'tenant'),
      name: normalizeLine(name, { field: '用户名称', max: 120, required: true }),
      role: normalizeEnum(role, { field: '用户角色', allowed: ['member', 'admin', 'service'], fallback: 'member' }),
      email: normalizeEmail(email, { field: '邮箱' }),
      status: normalizeEnum(status, { field: '用户状态', allowed: ['active', 'disabled'], fallback: 'active' }),
    };
  }

  businessRecord({ tenantId, name, ownerUserId = null, description = null, status = 'active' }) {
    return {
      tenantId: normalizeId(tenantId, 'tenant'),
      name: normalizeLine(name, { field: '业务名称', max: 120, required: true }),
      ownerUserId: ownerUserId ? normalizeId(ownerUserId, 'user') : null,
      description: normalizeBlock(description, { field: '业务描述', max: 2000 }),
      status: normalizeEnum(status, { field: '业务状态', allowed: ['active', 'disabled'], fallback: 'active' }),
    };
  }

  /** 新建租户：ID 重复一律 409，不覆盖 */
  createTenant(input = {}) {
    const id = this.resolveWriteId({ id: input.id, kind: 'tenant' });
    const row = this.tenantRecord(input);
    const ts = isoNow();
    this.insertOr409('租户', id, () => this.run(
      `insert into tenants (id, name, contact, note, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?)`,
      id, row.name, row.contact, row.note, row.status, ts, ts,
    ));
    return this.getTenant(id);
  }

  updateTenant(id, patch = {}) {
    const tid = this.requireRow('tenants', id, 'tenant', { code: 'tenant_not_found', label: '租户' });
    const row = this.tenantRecord({ ...this.getTenant(tid), ...patch, id: tid });
    this.run(
      `update tenants set name = ?, contact = ?, note = ?, status = ?, updated_at = ? where id = ?`,
      row.name, row.contact, row.note, row.status, isoNow(), tid,
    );
    return this.getTenant(tid);
  }

  upsertTenant({ id, name, contact = null, note = null, status = 'active' } = {}) {
    const tid = this.resolveWriteId({ id, kind: 'tenant' });
    const row = this.tenantRecord({ name, contact, note, status });
    const ts = isoNow();
    this.run(
      `insert into tenants (id, name, contact, note, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set name = excluded.name, contact = excluded.contact,
         note = excluded.note, status = excluded.status, updated_at = excluded.updated_at`,
      tid, row.name, row.contact, row.note, row.status, ts, ts,
    );
    return this.getTenant(tid);
  }

  /** 新建用户：ID 重复、跨租户 ID 冲突都直接 409 */
  createUser(input = {}) {
    const id = this.resolveWriteId({ id: input.id, kind: 'user' });
    const row = this.userRecord(input);
    this.requireRow('tenants', row.tenantId, 'tenant', { code: 'tenant_not_found', label: '租户' });
    const ts = isoNow();
    this.insertOr409('用户', id, () => this.run(
      `insert into users (id, tenant_id, name, role, email, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
      id, row.tenantId, row.name, row.role, row.email, row.status, ts, ts,
    ));
    return this.getUser(id);
  }

  updateUser(id, patch = {}) {
    const uid = this.requireRow('users', id, 'user', { code: 'user_not_found', label: '用户' });
    const current = this.getUser(uid);
    const row = this.userRecord({ ...current, ...patch });
    this.requireRow('tenants', row.tenantId, 'tenant', { code: 'tenant_not_found', label: '租户' });
    this.assertTenantMove({ table: 'users', id: uid, fromTenantId: current.tenantId, toTenantId: row.tenantId });
    this.run(
      `update users set tenant_id = ?, name = ?, role = ?, email = ?, status = ?, updated_at = ? where id = ?`,
      row.tenantId, row.name, row.role, row.email, row.status, isoNow(), uid,
    );
    return this.getUser(uid);
  }

  upsertUser({ id, tenantId, name, role = 'member', email = null, status = 'active' }) {
    if (!tenantId || !this.getTenant(tenantId)) {
      throw new GatewayError('tenant_not_found', `租户不存在: ${tenantId}`, 404);
    }
    const uid = this.resolveWriteId({ id, kind: 'user' });
    const row = this.userRecord({ tenantId, name, role, email, status });
    const ts = isoNow();
    this.run(
      `insert into users (id, tenant_id, name, role, email, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set tenant_id = excluded.tenant_id, name = excluded.name,
         role = excluded.role, email = excluded.email, status = excluded.status, updated_at = excluded.updated_at`,
      uid, row.tenantId, row.name, row.role, row.email, row.status, ts, ts,
    );
    return this.getUser(uid);
  }

  /** 新建业务：负责人必须属于同一租户，避免跨租户挂接 */
  createBusiness(input = {}) {
    const id = this.resolveWriteId({ id: input.id, kind: 'business' });
    const row = this.businessRecord(input);
    this.requireRow('tenants', row.tenantId, 'tenant', { code: 'tenant_not_found', label: '租户' });
    this.assertOwnerInTenant(row.ownerUserId, row.tenantId);
    const ts = isoNow();
    this.insertOr409('业务', id, () => this.run(
      `insert into businesses (id, tenant_id, name, owner_user_id, description, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
      id, row.tenantId, row.name, row.ownerUserId, row.description, row.status, ts, ts,
    ));
    return this.getBusiness(id);
  }

  updateBusiness(id, patch = {}) {
    const bid = this.requireRow('businesses', id, 'business', { code: 'business_not_found', label: '业务' });
    const current = this.getBusiness(bid);
    const row = this.businessRecord({ ...current, ...patch });
    this.requireRow('tenants', row.tenantId, 'tenant', { code: 'tenant_not_found', label: '租户' });
    this.assertTenantMove({ table: 'businesses', id: bid, fromTenantId: current.tenantId, toTenantId: row.tenantId });
    this.assertOwnerInTenant(row.ownerUserId, row.tenantId);
    this.run(
      `update businesses set tenant_id = ?, name = ?, owner_user_id = ?, description = ?, status = ?, updated_at = ? where id = ?`,
      row.tenantId, row.name, row.ownerUserId, row.description, row.status, isoNow(), bid,
    );
    return this.getBusiness(bid);
  }

  assertOwnerInTenant(ownerUserId, tenantId) {
    if (!ownerUserId) return;
    const owner = this.getUser(ownerUserId);
    if (!owner || owner.tenantId !== tenantId) {
      throw new GatewayError('user_not_found', `负责人不存在或不属于该租户: ${ownerUserId}`, 404);
    }
  }

  upsertBusiness({ id, tenantId, name, ownerUserId = null, description = null, status = 'active' }) {
    if (!tenantId || !this.getTenant(tenantId)) {
      throw new GatewayError('tenant_not_found', `租户不存在: ${tenantId}`, 404);
    }
    const bid = this.resolveWriteId({ id, kind: 'business' });
    const row = this.businessRecord({ tenantId, name, ownerUserId, description, status });
    const ts = isoNow();
    this.run(
      `insert into businesses (id, tenant_id, name, owner_user_id, description, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set tenant_id = excluded.tenant_id, name = excluded.name,
         owner_user_id = excluded.owner_user_id, description = excluded.description,
         status = excluded.status, updated_at = excluded.updated_at`,
      bid, row.tenantId, row.name, row.ownerUserId, row.description, row.status, ts, ts,
    );
    return this.getBusiness(bid);
  }

  /* ----------------------------- API Key ----------------------------- */

  setKeyPolicy(kind, id, enabled) {
    const policies = new Map([
      ['tenant', ['tenants', 'allow_super_key', 'tenant_id', 'tenant']],
      ['user', ['users', 'allow_global_key', 'user_id', 'global']],
      ['business', ['businesses', 'allow_self_issue', 'business_id', 'invite']],
    ]);
    if (!policies.has(kind) || typeof enabled !== 'boolean' || typeof id !== 'string') {
      throw new GatewayError('invalid_policy', '权限类型、对象或开关无效', 400);
    }
    const [table, column, owner, scope] = policies.get(kind);
    this.transaction(() => {
      if (!this.run(`update ${table} set ${column}=? where id=?`, Number(enabled), id).changes) {
        throw new GatewayError('not_found', '权限对象不存在', 404);
      }
      if (!enabled) this.run(`update api_keys set status='revoked', revoked_at=? where ${owner}=? and scope=? and status in ('active','paused')`, isoNow(), id, scope);
      this.appendAudit({ actor: 'admin', action: 'key.policy', targetType: kind, targetId: id, detail: { enabled } });
    });
  }

  createApiKey({ tenantId, userId, businessId, label = null, expiresAt = null, expiresOn = null, validForDays = null, scope = 'project', debugEnabled = false }) {
    const tenant = this.getTenant(tenantId);
    if (!tenant) throw new GatewayError('tenant_not_found', `租户不存在: ${tenantId}`, 404);
    const user = this.getUser(userId);
    if (!user || user.tenantId !== tenantId) {
      throw new GatewayError('user_not_found', `用户不存在或不属于该租户: ${userId}`, 404);
    }
    const business = this.getBusiness(businessId);
    if (!business || business.tenantId !== tenantId) {
      throw new GatewayError('business_not_found', `业务不存在或不属于该租户: ${businessId}`, 404);
    }
    if (!['project', 'tenant', 'global', 'invite'].includes(scope)) throw new GatewayError('invalid_scope', '未知密钥范围', 400);
    if ([tenant, user, business].some(entity => entity.status !== 'active')) {
      throw new GatewayError('identity_disabled', '所属租户、用户或业务已停用', 403);
    }
    if ((scope === 'tenant' && !tenant.allowSuperKey) || (scope === 'global' && !user.allowGlobalKey) ||
        (scope === 'invite' && !business.allowSelfIssue)) {
      throw new GatewayError('scope_denied', '当前授权策略不允许签发该类型的凭据', 403);
    }

    // 有效期：临时密钥只存"有效日期"（YYYY-MM-DD），鉴权时比较网关当天即可；
    // 邀请码例外——必须精确 24 小时一次性，继续用 expires_at 时间戳。
    const clock = this.clock();
    let expiresOnValue = null;
    let expiresAtValue = expiresAt || null;
    if (scope === 'invite') {
      expiresAtValue = isoFromMs(Date.now() + 86_400_000);
      expiresOnValue = null;
    } else if (expiresOn || validForDays !== null && validForDays !== undefined) {
      if (expiresOn) {
        const trimmed = String(expiresOn).trim();
        if (!isValidDateString(trimmed)) {
          throw new GatewayError('invalid_expiry', '有效日期格式必须是 YYYY-MM-DD', 400);
        }
        expiresOnValue = trimmed;
      } else {
        const days = Number(validForDays);
        if (!Number.isInteger(days) || days < 1 || days > 3650) {
          throw new GatewayError('invalid_expiry', '有效期天数需为 1–3650 的整数；永久有效请不要传有效期', 400);
        }
        expiresOnValue = addDaysToDate(clock.today, days);
      }
      if (expiresOnValue < clock.today) {
        throw new GatewayError('invalid_expiry', `有效日期不能早于网关当天（${clock.today}）`, 400);
      }
      expiresAtValue = null;
    } else if (expiresAtValue) {
      // 兼容旧调用方：仍接受精确时间，但额外记录日期，鉴权优先级为精确时间 > 日期
      const parsed = Date.parse(expiresAtValue);
      if (!Number.isFinite(parsed)) throw new GatewayError('invalid_expiry', 'expires_at 不是合法时间', 400);
      expiresAtValue = isoFromMs(parsed);
      expiresOnValue = gatewayDate(parsed, clock.offsetMinutes);
    }

    // 三段式明文 `租户-用户-业务-secret` 必须可解析：身份 ID 里一旦出现 '-'、空白或控制字符，
    // 签出来的密钥既无法稳定识别，也无法生成合法的邀请码。写入实体时已拦一次，这里再校验一次。
    if (this.config.security.strictKeyFormat) {
      normalizeId(tenantId, 'tenant');
      normalizeId(userId, 'user');
      normalizeId(businessId, 'business');
    }

    const secret = randomToken(32);
    const plaintext = scope === 'project' ? `${tenantId}-${userId}-${businessId}-${secret}` : `sg:${scope}:${secret}`;
    const hash = sha256Hex(plaintext);
    const namespace = scope === 'project' ? 'lookup' : 'scoped';
    const lookup = sha256Hex(`${namespace}:${plaintext}`).slice(0, 32);
    const masked = `${plaintext.slice(0, -secret.length)}${secret.slice(0, 4)}…${secret.slice(-2)}`;
    const id = shortId('key', 6);
    const ts = isoNow();
    this.run(
      `insert into api_keys (id, tenant_id, user_id, business_id, label, key_lookup, key_hash,
        masked_key, status, expires_at, expires_on, created_at, scope, debug_enabled)
       values (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      id, tenantId, userId, businessId, label, lookup, hash, masked,
      expiresAtValue, expiresOnValue, ts, scope, boolToInt(debugEnabled),
    );
    return { ...this.getApiKey(id), plaintext };
  }

  listApiKeys({ tenantId, userId, businessId, status, scope, search, debug, includeDeleted = false, limit = 500 } = {}) {
    const where = [];
    const params = [];
    if (tenantId) {
      where.push('k.tenant_id = ?');
      params.push(tenantId);
    }
    if (userId) {
      where.push('k.user_id = ?');
      params.push(userId);
    }
    if (businessId) {
      where.push('k.business_id = ?');
      params.push(businessId);
    }
    if (scope) {
      where.push('k.scope = ?');
      params.push(scope);
    }
    if (status) {
      where.push('k.status = ?');
      params.push(status);
    } else if (!includeDeleted) {
      // 已删除密钥默认不出现在列表里，避免看板被历史记录淹没
      where.push("k.status <> 'deleted'");
    }
    if (debug === true) where.push('k.debug_enabled = 1');
    else if (debug === false) where.push('k.debug_enabled = 0');
    if (search) {
      // 转义 LIKE 通配符，配合 escape '!' 使用：否则搜索一个 "%" 就让查询退化成全表扫描，
      // "_" 则会静默改变匹配语义。
      const like = `%${escapeLike(search)}%`;
      where.push(`(k.id like ?${LIKE_ESCAPE} or k.label like ?${LIKE_ESCAPE} or k.masked_key like ?${LIKE_ESCAPE}
        or k.tenant_id like ?${LIKE_ESCAPE} or k.user_id like ?${LIKE_ESCAPE} or k.business_id like ?${LIKE_ESCAPE})`);
      params.push(like, like, like, like, like, like);
    }
    const effectiveLimit = limit === undefined ? 500 : limit;
    const bounded = Number.isFinite(Number(effectiveLimit)) && Number(effectiveLimit) > 0;
    const sql = `${KEY_SELECT} ${where.length ? `where ${where.join(' and ')}` : ''}
      order by k.created_at desc${bounded ? ' limit ?' : ''}`;
    if (bounded) params.push(Math.floor(Number(effectiveLimit)));
    const clock = this.clock();
    return this.all(sql, ...params).map((row) => mapKey(row, clock));
  }

  getApiKey(id) {
    return mapKey(this.get(`${KEY_SELECT} where k.id = ?`, id), this.clock());
  }

  /**
   * 暂停密钥：保留记录与历史用量，只让认证立即失效，用于"先停一下，稍后恢复"。
   * 与吊销的区别是不可逆性——暂停可以恢复，吊销不能。
   */
  pauseApiKey(id, { reason = null } = {}) {
    const row = this.get('select * from api_keys where id = ?', id);
    if (!row) throw new GatewayError('key_not_found', `API Key 不存在: ${id}`, 404);
    if (row.status === 'paused') return this.getApiKey(id);
    if (row.status !== 'active') {
      throw new GatewayError('key_not_pausable', `当前状态（${row.status}）的密钥不能暂停，请先重新签发`, 409);
    }
    const note = reason ? String(reason).trim().slice(0, 200) || null : null;
    this.run(
      "update api_keys set status = 'paused', paused_at = ?, pause_reason = ? where id = ? and status = 'active'",
      isoNow(), note, id,
    );
    return this.getApiKey(id);
  }

  /** 恢复被暂停的密钥；已吊销/已删除的不能恢复。 */
  resumeApiKey(id) {
    const row = this.get('select * from api_keys where id = ?', id);
    if (!row) throw new GatewayError('key_not_found', `API Key 不存在: ${id}`, 404);
    if (row.status === 'active') return this.getApiKey(id);
    if (row.status !== 'paused') {
      throw new GatewayError('key_not_resumable', `当前状态（${row.status}）的密钥不能恢复；吊销与删除不可逆`, 409);
    }
    this.run("update api_keys set status = 'active', paused_at = null, pause_reason = null where id = ? and status = 'paused'", id);
    return this.getApiKey(id);
  }

  /**
   * 删除密钥。
   * 默认软删除（status='deleted'）：立即失效、从列表隐藏，但保留流水与审计以便对账；
   * purge=true 时物理删除，只允许删除"从未被调用过"的密钥，避免账目出现无主流水。
   */
  deleteApiKey(id, { purge = false } = {}) {
    const row = this.get('select * from api_keys where id = ?', id);
    if (!row) throw new GatewayError('key_not_found', `API Key 不存在: ${id}`, 404);
    if (purge) {
      const logs = this.get('select count(*) as c from request_logs where api_key_id = ?', id)?.c || 0;
      if (Number(row.request_count) > 0 || logs > 0) {
        throw new GatewayError(
          'key_has_traffic',
          '该密钥已产生调用流水，为保留对账依据不能物理删除；请使用普通删除（软删除）',
          409,
        );
      }
      this.run('delete from api_keys where id = ?', id);
      return { key: { ...mapKey(row), status: 'deleted', deletedAt: isoNow() }, purged: true };
    }
    if (row.status !== 'deleted') {
      const ts = isoNow();
      this.run(
        "update api_keys set status = 'deleted', deleted_at = ?, revoked_at = coalesce(revoked_at, ?) where id = ?",
        ts, ts, id,
      );
    }
    return { key: this.getApiKey(id), purged: false };
  }

  revokeApiKey(id) {
    const row = this.get('select * from api_keys where id = ?', id);
    if (!row) throw new GatewayError('key_not_found', `API Key 不存在: ${id}`, 404);
    if (row.status === 'revoked' || row.status === 'deleted') return this.getApiKey(id);
    this.run(
      "update api_keys set status = 'revoked', revoked_at = ? where id = ? and status in ('active','paused')",
      isoNow(), id,
    );
    return this.getApiKey(id);
  }

  /**
   * 调测授权：允许某个 API Key 走 /admin/api/debug/*（"授权用户"）。
   * 与密钥本身的业务权限相互独立——调测只能模拟它所属租户的身份。
   */
  setKeyDebug(id, enabled) {
    const row = this.get('select * from api_keys where id = ?', id);
    if (!row) throw new GatewayError('key_not_found', `API Key 不存在: ${id}`, 404);
    if (row.status === 'deleted') throw new GatewayError('key_revoked', '已删除的密钥不能授权调测', 409);
    this.run('update api_keys set debug_enabled = ? where id = ?', boolToInt(enabled), id);
    return this.getApiKey(id);
  }

  /**
   * 校验客户端令牌。
   * 返回值区分失败原因，便于调用方给出 401/403 的准确语义。
   */
  redeemInvitation(token) {
    return this.transaction(() => {
      const auth = this.authenticateKey(token, { invitation: true });
      if (!auth.ok) throw new GatewayError('invalid_invitation', '邀请码无效、过期或已使用', 403);
      const issued = this.createApiKey({ tenantId: auth.tenantId, userId: auth.userId, businessId: auth.businessId, label: '项目自助签发' });
      this.revokeApiKey(auth.keyId);
      this.appendAudit({ actor: auth.userId, action: 'key.redeem', targetType: 'api_key', targetId: issued.id, detail: { invitationId: auth.keyId, businessId: auth.businessId } });
      return issued;
    });
  }

  authenticateKey(token, { invitation = false, targetBusiness } = {}) {
    if (!token || typeof token !== 'string') {
      return { ok: false, code: 'missing_credentials', message: '缺少 API Key' };
    }
    const namespace = /^sg:(invite|tenant|global):[A-Za-z0-9_-]{43}$/.test(token) ? 'scoped' : 'lookup';
    const lookup = sha256Hex(`${namespace}:${token}`).slice(0, 32);
    const row = this.get('select * from api_keys where key_lookup = ?', lookup);
    if (!row) return { ok: false, code: 'invalid_api_key', message: 'API Key 无效' };
    if (!safeEqualHex(row.key_hash, sha256Hex(token))) {
      return { ok: false, code: 'invalid_api_key', message: 'API Key 无效' };
    }
    if (row.status === 'paused') return { ok: false, code: 'key_paused', message: '该 API Key 已被暂停，请联系管理员恢复' };
    if (row.status === 'deleted') return { ok: false, code: 'key_revoked', message: '该 API Key 已被删除' };
    if (row.status !== 'active') return { ok: false, code: 'key_revoked', message: '该 API Key 已被吊销' };
    const clock = this.clock();
    if (row.expires_at && row.expires_at <= clock.now) {
      return { ok: false, code: 'key_expired', message: '该 API Key 已过期' };
    }
    if (row.expires_on && row.expires_on < clock.today) {
      return { ok: false, code: 'key_expired', message: `该 API Key 已过期（有效日期 ${row.expires_on}）` };
    }
    const tenant = this.getTenant(row.tenant_id);
    if (!tenant || tenant.status !== 'active') {
      return { ok: false, code: 'tenant_disabled', message: '所属租户已停用' };
    }
    const user = this.getUser(row.user_id);
    if (!user || user.status !== 'active' || user.tenantId !== tenant.id) {
      return { ok: false, code: 'user_disabled', message: '用户已停用' };
    }
    const business = this.getBusiness(row.business_id);
    if (!business || business.status !== 'active' || business.tenantId !== tenant.id) {
      return { ok: false, code: 'business_disabled', message: '业务已停用' };
    }
    if ((row.scope === 'invite') !== invitation ||
        (row.scope === 'invite' && !business.allowSelfIssue) ||
        (row.scope === 'global' && !user.allowGlobalKey) ||
        (row.scope === 'tenant' && !tenant.allowSuperKey)) {
      return { ok: false, code: 'scope_denied', message: '凭据权限不适用于此操作' };
    }
    let effectiveBusiness = business;
    let effectiveTenant = tenant;
    if (targetBusiness !== undefined && targetBusiness !== business.id) {
      const target = typeof targetBusiness === 'string' && row.scope !== 'project' && !invitation
        ? this.getBusiness(targetBusiness) : null;
      if (!target || target.status !== 'active' || (row.scope !== 'global' && target.tenantId !== tenant.id)) {
        return { ok: false, code: 'scope_denied', message: '目标项目超出授权范围或已停用' };
      }
      effectiveTenant = this.getTenant(target.tenantId);
      if (effectiveTenant?.status !== 'active') return { ok: false, code: 'scope_denied', message: '目标租户已停用' };
      effectiveBusiness = target;
    }
    return {
      ok: true,
      keyId: row.id,
      scope: row.scope,
      tenantId: effectiveTenant.id,
      userId: row.user_id,
      businessId: effectiveBusiness.id,
      tenant: effectiveTenant,
      user,
      business: effectiveBusiness,
      expiresAt: row.expires_at,
      expiresOn: row.expires_on || null,
      debugEnabled: intToBool(row.debug_enabled),
    };
  }

  touchApiKey(id) {
    this.run('update api_keys set last_used_at = ?, request_count = request_count + 1 where id = ?', isoNow(), id);
  }

  /* ----------------------------- 密钥用量 ----------------------------- */

  /**
   * 按密钥聚合窗口内调用情况，一次查询覆盖列表页所有密钥。
   * 返回 Map<keyId, usage>；窗口内没有调用的密钥不会出现在 Map 里。
   */
  keyUsage({ from, to, keyIds = null } = {}) {
    const where = ['api_key_id is not null'];
    const params = [];
    if (from) {
      where.push('created_at >= ?');
      params.push(from);
    }
    if (to) {
      where.push('created_at < ?');
      params.push(to);
    }
    if (Array.isArray(keyIds)) {
      const ids = keyIds.filter(Boolean);
      if (ids.length === 0) return new Map();
      where.push(`api_key_id in (${ids.map(() => '?').join(',')})`);
      params.push(...ids);
    }
    const rows = this.all(
      `select api_key_id,
         count(*) as requests,
         sum(case when status = 'success' then 1 else 0 end) as successes,
         sum(case when status in ('error','timeout','upstream_error') then 1 else 0 end) as failures,
         sum(case when status = 'cancelled' then 1 else 0 end) as cancelled,
         coalesce(sum(input_tokens), 0) as input_tokens,
         coalesce(sum(output_tokens), 0) as output_tokens,
         coalesce(sum(cached_tokens), 0) as cached_tokens,
         max(created_at) as last_seen_at,
         avg(latency_ms) as avg_latency_ms
       from request_logs
       where ${where.join(' and ')}
       group by api_key_id`,
      ...params,
    );
    const out = new Map();
    for (const row of rows) {
      const requests = Number(row.requests) || 0;
      const successes = Number(row.successes) || 0;
      const inputTokens = Number(row.input_tokens) || 0;
      const outputTokens = Number(row.output_tokens) || 0;
      out.set(row.api_key_id, {
        requests,
        successes,
        failures: Number(row.failures) || 0,
        cancelled: Number(row.cancelled) || 0,
        successRate: requests > 0 ? successes / requests : null,
        inputTokens,
        outputTokens,
        cachedTokens: Number(row.cached_tokens) || 0,
        totalTokens: inputTokens + outputTokens,
        lastSeenAt: row.last_seen_at || null,
        avgLatencyMs: row.avg_latency_ms ?? null,
      });
    }
    return out;
  }

  /** 单个密钥的窗口趋势：小时或天桶 */
  keyUsageSeries({ keyId, from, to, bucket = 'hour' } = {}) {
    const rows = this.all(
      `select ${this.dialect.timeBucket('created_at', bucket === 'day' ? 'day' : 'hour')} as bucket,
         count(*) as requests,
         sum(case when status = 'success' then 1 else 0 end) as successes,
         coalesce(sum(input_tokens), 0) as input_tokens,
         coalesce(sum(output_tokens), 0) as output_tokens
       from request_logs
       where api_key_id = ? and created_at >= ? and created_at < ?
       group by bucket order by bucket`,
      keyId, from, to,
    );
    return rows.map((row) => {
      const inputTokens = Number(row.input_tokens) || 0;
      const outputTokens = Number(row.output_tokens) || 0;
      return {
        bucket: row.bucket,
        requests: Number(row.requests) || 0,
        successes: Number(row.successes) || 0,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      };
    });
  }

  /** 单个密钥的窗口分组（模型 / 状态 / 业务 / 端点），按调用量倒序 */
  keyUsageBreakdown({ keyId, from, to, groupBy = 'model', limit = 8 } = {}) {
    const column = {
      model: 'model_id',
      status: 'status',
      business: 'business_id',
      endpoint: 'endpoint_id',
    }[groupBy];
    if (!column) throw new GatewayError('invalid_request', `不支持的分组维度: ${groupBy}`, 400);
    const rows = this.all(
      `select ${column} as name,
         count(*) as requests,
         sum(case when status = 'success' then 1 else 0 end) as successes,
         coalesce(sum(input_tokens), 0) as input_tokens,
         coalesce(sum(output_tokens), 0) as output_tokens,
         avg(latency_ms) as avg_latency_ms
       from request_logs
       where api_key_id = ? and created_at >= ? and created_at < ?
       group by ${column} order by requests desc limit ?`,
      keyId, from, to, Math.min(Math.max(Number(limit) || 8, 1), 50),
    );
    return rows.map((row) => {
      const requests = Number(row.requests) || 0;
      const successes = Number(row.successes) || 0;
      const inputTokens = Number(row.input_tokens) || 0;
      const outputTokens = Number(row.output_tokens) || 0;
      return {
        name: row.name ?? '',
        requests,
        successes,
        successRate: requests > 0 ? successes / requests : null,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        avgLatencyMs: row.avg_latency_ms ?? null,
      };
    });
  }

  /* ----------------------------- 权限边界 ----------------------------- */

  /**
   * 模型访问边界：
   *   global  —— 平台级密钥，可访问所有模型
   *   tenant  —— 租户超级密钥，可访问本租户模型 + 公共模型
   *   project —— 项目密钥，可访问本租户模型 + 公共模型（业务归属固定）
   * 模型的 tenant_id 为空表示公共模型（所有有效密钥可用）。
   */
  assertModelAccess(auth, model) {
    if (!auth || !model) return;
    if (this.canAccessModel(auth, model)) return;
    throw new GatewayError(
      'scope_denied',
      `当前密钥无权调用模型 ${model.id}（该模型属于租户 ${model.tenantId}）`,
      403,
    );
  }

  assertServiceAccess(auth, service) {
    if (!auth || !service) return;
    if (this.canAccessService(auth, service)) return;
    throw new GatewayError(
      'scope_denied',
      `当前密钥无权访问服务 ${service.id}（该服务属于租户 ${service.tenantId}）`,
      403,
    );
  }

  canAccessModel(auth, model) {
    if (!auth || !model) return false;
    if (auth.scope === 'global') return true;
    if (!model.tenantId) return true;
    return model.tenantId === auth.tenantId;
  }

  canAccessService(auth, service) {
    if (!auth || !service) return false;
    if (auth.scope === 'global') return true;
    if (!service.tenantId) return true;
    return service.tenantId === auth.tenantId;
  }

  /* ----------------------------- 模型 / 端点 ----------------------------- */

  listModels({ enabledOnly = false } = {}) {
    const rows = enabledOnly
      ? this.all('select * from models where enabled = 1 order by id')
      : this.all('select * from models order by id');
    return rows.map((row) => ({ ...mapModel(row), endpoints: this.listEndpoints({ modelId: row.id }) }));
  }

  getModel(id) {
    const row = this.get('select * from models where id = ?', id);
    if (!row) return null;
    return { ...mapModel(row), endpoints: this.listEndpoints({ modelId: id }) };
  }

  /** 按对外逻辑 ID 或别名解析模型 */
  resolveModel(requested) {
    if (!requested) return null;
    const direct = this.getModel(requested);
    if (direct) return direct;
    const row = this.get(
      `select * from models
        where enabled = 1 and ${this.dialect.jsonArrayContains('models.aliases')}
        limit 1`,
      requested,
    );
    if (!row) return null;
    return { ...mapModel(row), endpoints: this.listEndpoints({ modelId: row.id }) };
  }

  modelRecord(model, id) {
    const aliases = [];
    const seen = new Set();
    for (const raw of Array.isArray(model.aliases) ? model.aliases : []) {
      const alias = normalizeLine(raw, { field: '模型别名', max: 64 });
      if (!alias || alias === id || seen.has(alias)) continue;
      seen.add(alias);
      aliases.push(alias);
    }
    return {
      tenantId: model.tenantId ? normalizeId(model.tenantId, 'tenant') : null,
      backendModel: normalizeLine(model.backendModel, { field: '后端模型名', max: 128 }) || id,
      protocol: normalizeEnum(model.protocol, { field: '协议', allowed: ['openai', 'anthropic'], fallback: 'openai' }),
      engine: normalizeLine(model.engine, { field: '推理引擎', max: 64 }),
      hardware: normalizeLine(model.hardware, { field: '硬件型号', max: 64 }),
      description: normalizeBlock(model.description, { field: '模型说明', max: 2000 }),
      aliases,
      enabled: model.enabled !== false,
    };
  }

  /**
   * 别名冲突检查：别名同样可以"劫持"一个模型。
   * 若别名等于另一个模型的 ID 或别名，请求会被路由到意料之外的模型，因此直接 409。
   */
  assertAliasesAvailable(aliases, modelId) {
    for (const alias of aliases) {
      if (alias === modelId) continue;
      const clash = this.get(
        `select id from models
          where id = ? or ${this.dialect.jsonArrayContains('models.aliases')}
          limit 1`,
        alias, alias,
      );
      if (clash && clash.id !== modelId) {
        throw new GatewayError('alias_conflict', `模型别名 ${alias} 已被模型 ${clash.id} 占用`, 409);
      }
    }
  }

  createModel(model = {}) {
    const id = this.resolveWriteId({ id: model.id, kind: 'model' });
    const row = this.modelRecord({ ...model, id }, id);
    this.assertAliasesAvailable(row.aliases, id);
    const ts = isoNow();
    this.insertOr409('模型', id, () => this.run(
      `insert into models (id, tenant_id, backend_model, protocol, engine, hardware, description, aliases, enabled, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, row.tenantId, row.backendModel, row.protocol, row.engine, row.hardware,
      row.description, JSON.stringify(row.aliases), boolToInt(row.enabled), ts, ts,
    ));
    return this.getModel(id);
  }

  updateModel(id, patch = {}) {
    const mid = this.requireRow('models', id, 'model', { code: 'model_not_found', label: '模型' });
    const row = this.modelRecord({ ...this.getModel(mid), ...patch }, mid);
    this.assertAliasesAvailable(row.aliases, mid);
    this.run(
      `update models set tenant_id = ?, backend_model = ?, protocol = ?, engine = ?, hardware = ?,
         description = ?, aliases = ?, enabled = ?, updated_at = ? where id = ?`,
      row.tenantId, row.backendModel, row.protocol, row.engine, row.hardware,
      row.description, JSON.stringify(row.aliases), boolToInt(row.enabled), isoNow(), mid,
    );
    return this.getModel(mid);
  }

  upsertModel(model) {
    const ts = isoNow();
    const id = this.resolveWriteId({ id: model.id, kind: 'model' });
    const row = this.modelRecord(model, id);
    this.run(
      `insert into models (id, tenant_id, backend_model, protocol, engine, hardware, description, aliases, enabled, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set tenant_id = excluded.tenant_id,
         backend_model = excluded.backend_model, protocol = excluded.protocol,
         engine = excluded.engine, hardware = excluded.hardware, description = excluded.description,
         aliases = excluded.aliases, enabled = excluded.enabled, updated_at = excluded.updated_at`,
      id,
      row.tenantId,
      row.backendModel,
      row.protocol,
      row.engine,
      row.hardware,
      row.description,
      JSON.stringify(row.aliases),
      boolToInt(row.enabled),
      ts,
      ts,
    );
    return this.getModel(id);
  }

  deleteModel(id) {
    this.run('delete from models where id = ?', id);
  }

  listEndpoints({ modelId } = {}) {
    const rows = modelId
      ? this.all('select * from endpoints where model_id = ? order by weight desc, id', modelId)
      : this.all('select * from endpoints order by model_id, weight desc');
    return rows.map(mapEndpoint);
  }

  getEndpoint(id) {
    return mapEndpoint(this.get('select * from endpoints where id = ?', id));
  }

  endpointRecord(endpoint) {
    return {
      modelId: normalizeId(endpoint.modelId, 'model'),
      baseUrl: normalizeUrl(endpoint.baseUrl, { field: '端点地址', max: 2048 }),
      protocol: normalizeEnum(endpoint.protocol, { field: '协议', allowed: ['openai', 'anthropic'], fallback: 'openai' }),
      apiKey: normalizeLine(endpoint.apiKey, { field: '上游密钥', max: 512 }),
      apiKeyEnv: normalizeEnvName(endpoint.apiKeyEnv, { field: '密钥环境变量名' }),
      weight: normalizeInt(endpoint.weight ?? 100, { field: '权重', min: 0, max: 10000, fallback: 100 }),
      metricsEndpoint: normalizeUrl(endpoint.metricsEndpoint, { field: '指标地址', max: 2048, required: false }),
      serverId: endpoint.serverId ? normalizeId(endpoint.serverId, 'server') : null,
      deploymentMode: normalizeEnum(endpoint.deploymentMode, {
        field: '部署形态',
        allowed: ['baremetal', 'loadbalancer', 'k8s', 'cloud', 'unknown'],
        fallback: 'unknown',
      }),
      lbVip: normalizeLine(endpoint.lbVip, { field: '负载均衡 VIP', max: 128 }),
      engine: normalizeLine(endpoint.engine, { field: '推理引擎', max: 64 }),
      hardware: normalizeLine(endpoint.hardware, { field: '硬件型号', max: 64 }),
      enabled: endpoint.enabled !== false,
    };
  }

  /** 模型存在性：端点挂在模型下，模型不存在时外键会报 500，这里提前给 404 */
  requireModel(modelId) {
    if (!this.get('select 1 as hit from models where id = ?', modelId)) {
      throw new GatewayError('model_not_found', `模型不存在: ${modelId}`, 404);
    }
  }

  createEndpoint(endpoint = {}) {
    const id = this.resolveWriteId({ id: endpoint.id, kind: 'endpoint' });
    const row = this.endpointRecord(endpoint);
    this.requireModel(row.modelId);
    const ts = isoNow();
    this.insertOr409('端点', id, () => this.run(
      `insert into endpoints (id, model_id, base_url, protocol, api_key, api_key_env, weight,
        metrics_endpoint, server_id, deployment_mode, lb_vip, engine, hardware, health, enabled, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?)`,
      id, row.modelId, row.baseUrl, row.protocol, row.apiKey, row.apiKeyEnv, row.weight,
      row.metricsEndpoint, row.serverId, row.deploymentMode, row.lbVip, row.engine, row.hardware,
      boolToInt(row.enabled), ts, ts,
    ));
    return this.getEndpoint(id);
  }

  updateEndpoint(id, patch = {}) {
    const eid = this.requireRow('endpoints', id, 'endpoint', { code: 'endpoint_not_found', label: '端点' });
    const current = this.getEndpoint(eid);
    const merged = { ...current, ...patch, id: eid };
    const row = this.endpointRecord(merged);
    this.requireModel(row.modelId);
    this.run(
      `update endpoints set model_id = ?, base_url = ?, protocol = ?, api_key_env = ?, weight = ?,
         metrics_endpoint = ?, server_id = ?, deployment_mode = ?, lb_vip = ?, engine = ?, hardware = ?,
         enabled = ?, updated_at = ? where id = ?`,
      row.modelId, row.baseUrl, row.protocol, row.apiKeyEnv, row.weight,
      row.metricsEndpoint, row.serverId, row.deploymentMode, row.lbVip, row.engine, row.hardware,
      boolToInt(row.enabled), isoNow(), eid,
    );
    // 上游密钥语义：默认"不传就不改"；显式 clearApiKey 才清空
    if (patch.apiKeyClear) this.run('update endpoints set api_key = null where id = ?', eid);
    else if (row.apiKey) this.run('update endpoints set api_key = ? where id = ?', row.apiKey, eid);
    return this.getEndpoint(eid);
  }

  upsertEndpoint(endpoint) {
    const ts = isoNow();
    const id = this.resolveWriteId({ id: endpoint.id, kind: 'endpoint' });
    const row = this.endpointRecord(endpoint);
    this.requireModel(row.modelId);
    const existing = this.get('select * from endpoints where id = ?', id);
    this.run(
      `insert into endpoints (id, model_id, base_url, protocol, api_key, api_key_env, weight,
        metrics_endpoint, server_id, deployment_mode, lb_vip, engine, hardware, health, enabled, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?)
       on conflict(id) do update set model_id = excluded.model_id, base_url = excluded.base_url,
         protocol = excluded.protocol, api_key = coalesce(excluded.api_key, endpoints.api_key),
         api_key_env = excluded.api_key_env, weight = excluded.weight,
         metrics_endpoint = excluded.metrics_endpoint, server_id = excluded.server_id,
         deployment_mode = excluded.deployment_mode, lb_vip = excluded.lb_vip,
         engine = excluded.engine,
         hardware = excluded.hardware, enabled = excluded.enabled, updated_at = excluded.updated_at`,
      id,
      row.modelId,
      row.baseUrl,
      row.protocol,
      row.apiKey,
      row.apiKeyEnv,
      row.weight,
      row.metricsEndpoint,
      row.serverId,
      row.deploymentMode,
      row.lbVip,
      row.engine,
      row.hardware,
      boolToInt(row.enabled),
      existing?.created_at || ts,
      ts,
    );
    if (endpoint.apiKeyClear) this.run('update endpoints set api_key = null where id = ?', id);
    return this.getEndpoint(id);
  }

  deleteEndpoint(id) {
    this.run('delete from endpoints where id = ?', id);
  }

  /** 解析端点实际使用的上游密钥（支持环境变量引用） */
  endpointApiKey(endpoint) {
    if (!endpoint) return '';
    if (endpoint.apiKeyEnv && process.env[endpoint.apiKeyEnv]) return process.env[endpoint.apiKeyEnv];
    const row = this.get('select api_key from endpoints where id = ?', endpoint.id);
    if (row?.api_key) return row.api_key;
    return '';
  }

  /**
   * 平滑加权轮询：在健康端点之间分配流量。
   *
   * 调测场景需要两种额外能力，因此加了选项（默认行为与生产路径完全一致）：
   *   dryRun=true      —— 只算"下一次会命中谁"，不写 last_used_at、不消费轮询状态；
   *   endpointId=xxx   —— 指定端点，用于复现"必须命中某个后端"的问题。
   */
  pickEndpoint(modelId, { dryRun = false, endpointId = null } = {}) {
    const endpoints = this.listEndpoints({ modelId }).filter((ep) => ep.enabled && ep.health !== 'down');
    if (endpoints.length === 0) return null;
    let selected = null;
    if (endpointId) {
      selected = endpoints.find((ep) => ep.id === endpointId) || null;
      if (!selected) return null;
      if (!dryRun) this.run('update endpoints set last_used_at = ? where id = ?', isoNow(), selected.id);
      return selected;
    }
    if (endpoints.length === 1) {
      if (!dryRun) this.run('update endpoints set last_used_at = ? where id = ?', isoNow(), endpoints[0].id);
      return endpoints[0];
    }
    // 预演用状态副本：算出来的结果与真实路径一致，但不会把状态往前推一格
    const state = dryRun
      ? new Map([...(this.rrState.get(modelId) || new Map())].map(([key, value]) => [key, value]))
      : (this.rrState.get(modelId) || new Map());
    let total = 0;
    let best = null;
    for (const ep of endpoints) {
      const weight = Math.max(1, ep.weight || 1);
      total += weight;
      const next = (state.get(ep.id) || 0) + weight;
      state.set(ep.id, next);
      if (!best || next > state.get(best.id)) best = ep;
    }
    state.set(best.id, state.get(best.id) - total);
    if (!dryRun) {
      this.rrState.set(modelId, state);
      this.run('update endpoints set last_used_at = ? where id = ?', isoNow(), best.id);
    }
    return best;
  }

  recordEndpointResult(endpointId, { ok, error = null, health = null }) {
    const ts = isoNow();
    if (ok) {
      this.run(
        "update endpoints set health = 'healthy', consecutive_failures = 0, last_checked_at = ?, last_error = null where id = ?",
        ts, endpointId,
      );
      return;
    }
    const row = this.get('select consecutive_failures from endpoints where id = ?', endpointId);
    const failures = (row?.consecutive_failures || 0) + 1;
    const nextHealth = health || (failures >= 3 ? 'down' : 'degraded');
    this.run(
      'update endpoints set health = ?, consecutive_failures = ?, last_checked_at = ?, last_error = ? where id = ?',
      nextHealth, failures, ts, truncate(error, 500), endpointId,
    );
  }

  resetEndpointHealth(endpointId) {
    this.run(
      "update endpoints set health = 'unknown', consecutive_failures = 0, last_error = null, last_checked_at = ? where id = ?",
      isoNow(), endpointId,
    );
  }

  /* ----------------------------- 服务（通用 HTTP 转发） ----------------------------- */

  listServices() {
    return this.all('select * from services order by id').map(mapService);
  }

  getService(id) {
    return mapService(this.get('select * from services where id = ?', id));
  }

  serviceApiKey(id) {
    const row = this.get('select api_key from services where id = ?', id);
    return row?.api_key || '';
  }

  serviceRecord(service) {
    const paths = [];
    for (const raw of Array.isArray(service.allowPaths) ? service.allowPaths : []) {
      const path = normalizeLine(raw, { field: '白名单路径', max: 256 });
      if (!path) continue;
      // 白名单本身是 SSRF 防线，路径必须是从根开始的绝对路径且不能含穿越片段
      if (!path.startsWith('/') || path.includes('..')) {
        throw new GatewayError(
          'invalid_request',
          `白名单路径必须从 / 开始且不能包含 ..：${path.slice(0, 64)}`,
          400,
          { param: 'allowPaths' },
        );
      }
      paths.push(path);
    }
    return {
      id: normalizeId(service.id, 'service'),
      tenantId: service.tenantId ? normalizeId(service.tenantId, 'tenant') : null,
      name: normalizeLine(service.name, { field: '服务名称', max: 120 }),
      baseUrl: normalizeUrl(service.baseUrl, { field: '服务地址', max: 2048 }),
      protocol: (normalizeLine(service.protocol, { field: '服务协议', max: 32 }) || 'http').toLowerCase(),
      apiKey: normalizeLine(service.apiKey, { field: '上游密钥', max: 512 }),
      allowPaths: paths,
      enabled: service.enabled !== false,
    };
  }

  createService(service = {}) {
    const row = this.serviceRecord(service);
    const ts = isoNow();
    this.insertOr409('服务', row.id, () => this.run(
      `insert into services (id, tenant_id, name, base_url, protocol, api_key, allow_paths, enabled, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id, row.tenantId, row.name || row.id, row.baseUrl, row.protocol,
      row.apiKey, JSON.stringify(row.allowPaths), boolToInt(row.enabled), ts, ts,
    ));
    return this.getService(row.id);
  }

  updateService(id, patch = {}) {
    const sid = this.requireRow('services', id, 'service', { code: 'service_not_found', label: '服务' });
    const row = this.serviceRecord({ ...this.getService(sid), ...patch, id: sid });
    this.run(
      `update services set tenant_id = ?, name = ?, base_url = ?, protocol = ?, api_key = coalesce(?, api_key),
         allow_paths = ?, enabled = ?, updated_at = ? where id = ?`,
      row.tenantId, row.name || sid, row.baseUrl, row.protocol, row.apiKey,
      JSON.stringify(row.allowPaths), boolToInt(row.enabled), isoNow(), sid,
    );
    return this.getService(sid);
  }

  upsertService(service) {
    const ts = isoNow();
    const row = this.serviceRecord(service);
    this.run(
      `insert into services (id, tenant_id, name, base_url, protocol, api_key, allow_paths, enabled, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set tenant_id = excluded.tenant_id, name = excluded.name, base_url = excluded.base_url,
         protocol = excluded.protocol, api_key = coalesce(excluded.api_key, services.api_key),
         allow_paths = excluded.allow_paths, enabled = excluded.enabled, updated_at = excluded.updated_at`,
      row.id,
      row.tenantId,
      row.name || row.id,
      row.baseUrl,
      row.protocol,
      row.apiKey,
      JSON.stringify(row.allowPaths),
      boolToInt(row.enabled),
      ts,
      ts,
    );
    return this.getService(row.id);
  }

  deleteService(id) {
    this.run('delete from services where id = ?', id);
  }

  /* ----------------------------- 服务器（裸金属 / 虚拟机 / K8s / 云） ----------------------------- */

  listServers() {
    return this.all('select * from servers order by id').map(mapServer);
  }

  getServer(id) {
    return mapServer(this.get('select * from servers where id = ?', id));
  }

  serverRecord({ id, name, kind = 'baremetal', host = null, region = null, zone = null, npuModel = null, npuCount = null, note = null }) {
    return {
      id: normalizeId(id, 'server'),
      name: normalizeLine(name, { field: '服务器名称', max: 120 }) || normalizeId(id, 'server'),
      kind: normalizeEnum(kind, {
        field: '服务器类型',
        allowed: ['baremetal', 'vm', 'k8s', 'cloud', 'unknown'],
        fallback: 'baremetal',
      }),
      host: normalizeLine(host, { field: '主机地址', max: 255 }),
      region: normalizeLine(region, { field: '区域', max: 64 }),
      zone: normalizeLine(zone, { field: '可用区', max: 64 }),
      npuModel: normalizeLine(npuModel, { field: 'NPU 型号', max: 120 }),
      npuCount: normalizeOptionalInt(npuCount, { field: 'NPU 数量', min: 0, max: 100_000 }),
      note: normalizeBlock(note, { field: '备注', max: 2000 }),
    };
  }

  createServer(server = {}) {
    const row = this.serverRecord(server);
    const ts = isoNow();
    this.insertOr409('服务器', row.id, () => this.run(
      `insert into servers (id, name, kind, host, region, zone, npu_model, npu_count, note, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id, row.name, row.kind, row.host, row.region, row.zone, row.npuModel, row.npuCount, row.note, ts, ts,
    ));
    return this.getServer(row.id);
  }

  updateServer(id, patch = {}) {
    const sid = this.requireRow('servers', id, 'server', { code: 'server_not_found', label: '服务器' });
    const row = this.serverRecord({ ...this.getServer(sid), ...patch, id: sid });
    this.run(
      `update servers set name = ?, kind = ?, host = ?, region = ?, zone = ?, npu_model = ?, npu_count = ?,
         note = ?, updated_at = ? where id = ?`,
      row.name, row.kind, row.host, row.region, row.zone, row.npuModel, row.npuCount, row.note, isoNow(), sid,
    );
    return this.getServer(sid);
  }

  upsertServer({ id, name, kind = 'baremetal', host = null, region = null, zone = null, npuModel = null, npuCount = null, note = null }) {
    const sid = normalizeId(id, 'server');
    const row = this.serverRecord({ id: sid, name, kind, host, region, zone, npuModel, npuCount, note });
    const ts = isoNow();
    this.run(
      `insert into servers (id, name, kind, host, region, zone, npu_model, npu_count, note, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set name = excluded.name, kind = excluded.kind, host = excluded.host,
         region = excluded.region, zone = excluded.zone, npu_model = excluded.npu_model,
         npu_count = excluded.npu_count, note = excluded.note, updated_at = excluded.updated_at`,
      sid, row.name, row.kind, row.host, row.region, row.zone, row.npuModel, row.npuCount, row.note, ts, ts,
    );
    return this.getServer(sid);
  }

  deleteServer(id) {
    this.run('update endpoints set server_id = null where server_id = ?', id);
    this.run('delete from servers where id = ?', id);
  }

  /* ----------------------------- 请求流水 ----------------------------- */

  insertRequestLog(entry) {
    // 返回自增主键：出站补投用它作为游标，重启后据此从流水表继续补齐
    const result = this.run(
      `insert into request_logs (request_id, tenant_id, user_id, business_id, api_key_id, model_id,
        actual_model_id, endpoint_id, service_id, protocol, upstream_protocol, stream,
        input_tokens, output_tokens, cached_tokens, reasoning_tokens, usage_source,
        ttft_ms, tpot_ms, latency_ms, status, error_code, http_status, client_ip, user_agent,
        created_at, completed_at, cost_usd, data_source, request_body, response_body,
        server_id, deployment_mode, ttfb_ms, itl_mean_ms, itl_p50_ms, itl_p95_ms, itl_max_ms,
        chunk_count, client_dns_ms, client_connect_ms, client_ttfb_ms, client_total_ms,
        client_speed_bps, timing_source)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.requestId,
      entry.tenantId ?? null,
      entry.userId ?? null,
      entry.businessId ?? null,
      entry.apiKeyId ?? null,
      entry.modelId ?? null,
      entry.actualModelId ?? null,
      entry.endpointId ?? null,
      entry.serviceId ?? null,
      entry.protocol ?? null,
      entry.upstreamProtocol ?? null,
      boolToInt(entry.stream),
      entry.inputTokens ?? null,
      entry.outputTokens ?? null,
      entry.cachedTokens ?? null,
      entry.reasoningTokens ?? null,
      entry.usageSource || 'unknown',
      entry.ttftMs ?? null,
      entry.tpotMs ?? null,
      entry.latencyMs ?? null,
      entry.status || 'unknown',
      entry.errorCode ?? null,
      entry.httpStatus ?? null,
      entry.clientIp ?? null,
      this.config.metering.recordUserAgent ? truncate(entry.userAgent, 256) : null,
      entry.createdAt || isoNow(),
      entry.completedAt || isoNow(),
      entry.costUsd ?? null,
      entry.dataSource || 'live',
      entry.requestBody ?? null,
      entry.responseBody ?? null,
      entry.serverId ?? null,
      entry.deploymentMode ?? null,
      entry.ttfbMs ?? null,
      entry.itlMeanMs ?? null,
      entry.itlP50Ms ?? null,
      entry.itlP95Ms ?? null,
      entry.itlMaxMs ?? null,
      entry.chunkCount ?? null,
      entry.clientDnsMs ?? null,
      entry.clientConnectMs ?? null,
      entry.clientTtfbMs ?? null,
      entry.clientTotalMs ?? null,
      entry.clientSpeedBps ?? null,
      entry.timingSource ?? null,
    );
    return Number(result.lastInsertRowid) || 0;
  }

  updateRequestLog(requestId, patch) {
    const fields = [];
    const params = [];
    for (const [key, column] of Object.entries({
      outputTokens: 'output_tokens',
      status: 'status',
      errorCode: 'error_code',
      httpStatus: 'http_status',
      latencyMs: 'latency_ms',
      tpotMs: 'tpot_ms',
      completedAt: 'completed_at',
    })) {
      if (patch[key] !== undefined) {
        fields.push(`${column} = ?`);
        params.push(patch[key]);
      }
    }
    if (fields.length === 0) return;
    params.push(requestId);
    this.run(`update request_logs set ${fields.join(', ')} where request_id = ?`, ...params);
  }

  buildLogFilters({ from, to, tenantId, userId, businessId, modelId, apiKeyId, status, stream, requestId, search, dataSource } = {}) {
    const where = [];
    const params = [];
    const push = (clause, ...values) => {
      where.push(clause);
      params.push(...values);
    };
    if (from) push('created_at >= ?', from);
    if (to) push('created_at < ?', to);
    if (tenantId) push('tenant_id = ?', tenantId);
    if (userId) push('user_id = ?', userId);
    if (businessId) push('business_id = ?', businessId);
    if (modelId) push('model_id = ?', modelId);
    if (apiKeyId) push('api_key_id = ?', apiKeyId);
    if (status) push('status = ?', status);
    if (stream !== undefined && stream !== null && stream !== '') push('stream = ?', boolToInt(stream === true || stream === 'true' || stream === 1 || stream === '1'));
    if (requestId) push('request_id = ?', requestId);
    if (dataSource) push('data_source = ?', dataSource);
    if (search) {
      // 同样的 LIKE 转义：请求流水搜索是管理端最容易被人手工构造参数的地方
      const like = `%${escapeLike(search)}%`;
      push(
        `(request_id like ?${LIKE_ESCAPE} or model_id like ?${LIKE_ESCAPE} or business_id like ?${LIKE_ESCAPE})`,
        like, like, like,
      );
    }
    return { clause: where.length ? `where ${where.join(' and ')}` : '', params };
  }

  listRequestLogs(filters = {}, { limit = 50, offset = 0 } = {}) {
    const { clause, params } = this.buildLogFilters(filters);
    const rows = this.all(
      `select * from request_logs ${clause} order by id desc limit ? offset ?`,
      ...params, normalizeLimit(limit, { fallback: 50, max: 500 }), normalizeOffset(offset),
    );
    return rows.map(mapLog);
  }

  latestSampleTime() {
    return this.get("select created_at from request_logs where data_source = 'seed' order by created_at desc limit 1")?.created_at;
  }

  countRequestLogs(filters = {}) {
    const { clause, params } = this.buildLogFilters(filters);
    return this.get(`select count(*) as c from request_logs ${clause}`, ...params)?.c || 0;
  }

  getRequestLog(requestId) {
    return mapLog(this.get('select * from request_logs where request_id = ?', requestId));
  }

  /* ----------------------------- 出站补投游标 ----------------------------- */

  /**
   * 某个 sink 的投递游标（= 已投递到的 request_logs.id 水位）。
   * 游标存在本地库，进程重启后据此续投：主库挂多久，只要本地保留期够，就能补回多久。
   */
  getSinkCursor(sinkId) {
    const row = this.get('select cursor from sink_cursors where sink_id = ?', String(sinkId));
    return Number(row?.cursor || 0);
  }

  setSinkCursor(sinkId, cursor) {
    const n = Number(cursor);
    const value = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
    this.run(
      `insert into sink_cursors (sink_id, cursor, updated_at) values (?, ?, ?)
       on conflict(sink_id) do update set cursor = excluded.cursor, updated_at = excluded.updated_at`,
      String(sinkId), value, isoNow(),
    );
    return value;
  }

  /**
   * 游标之后、且需要补投的流水。
   * 演示数据（data_source='seed'）不参与补投：它不是真实业务流量，推到主库只会污染对账。
   */
  listUndeliveredLogs({ afterId = 0, limit = 500 } = {}) {
    const rows = this.all(
      `select * from request_logs
        where id > ? and data_source <> 'seed'
        order by id
        limit ?`,
      Math.max(0, Number(afterId) || 0),
      normalizeLimit(limit, { fallback: 500, max: 5000 }),
    );
    return rows.map(mapLog);
  }

  /* ----------------------------- 聚合 ----------------------------- */

  /** 把一条已完成流水累加到小时/天聚合表 */
  accumulateUsage(entry) {
    if (!this.config.aggregation.incremental) return;
    const created = entry.createdAt || isoNow();
    const keys = [
      entry.tenantId || '',
      entry.userId || '',
      entry.businessId || '',
      entry.modelId || '',
    ];
    const requests = 1;
    const successes = entry.status === 'success' ? 1 : 0;
    const failures = ['error', 'timeout', 'upstream_error'].includes(entry.status) ? 1 : 0;
    const cancelled = entry.status === 'cancelled' ? 1 : 0;
    const inputTokens = entry.inputTokens || 0;
    const outputTokens = entry.outputTokens || 0;
    const cachedTokens = entry.cachedTokens || 0;
    const ttftSum = entry.ttftMs || 0;
    const ttftCount = entry.ttftMs == null ? 0 : 1;
    const latencySum = entry.latencyMs || 0;
    const latencyCount = entry.latencyMs == null ? 0 : 1;

    const upsert = (table, bucket) => {
      this.run(
        `insert into ${table} (bucket, tenant_id, user_id, business_id, model_id,
           requests, successes, failures, cancelled, input_tokens, output_tokens, cached_tokens,
           ttft_sum, ttft_count, latency_sum, latency_count)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(bucket, tenant_id, user_id, business_id, model_id) do update set
           requests = requests + excluded.requests,
           successes = successes + excluded.successes,
           failures = failures + excluded.failures,
           cancelled = cancelled + excluded.cancelled,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cached_tokens = cached_tokens + excluded.cached_tokens,
           ttft_sum = ttft_sum + excluded.ttft_sum,
           ttft_count = ttft_count + excluded.ttft_count,
           latency_sum = latency_sum + excluded.latency_sum,
           latency_count = latency_count + excluded.latency_count`,
        bucket, ...keys, requests, successes, failures, cancelled,
        inputTokens, outputTokens, cachedTokens, ttftSum, ttftCount, latencySum, latencyCount,
      );
    };
    upsert('usage_hourly', hourBucket(created));
    upsert('usage_daily', dayBucket(created));
    this.accumulateExperience(entry, created);
  }

  /**
   * 小时级体验聚合：按租户/用户/业务/模型/服务器保存计数与直方图。
   * 直方图让不同维度合并后仍能算 p50/p95，平均值做不到。
   */
  accumulateExperience(entry, created) {
    if (!this.config.aggregation.incremental) return;
    const bucket = hourBucket(created);
    const keys = [
      entry.tenantId || '',
      entry.userId || '',
      entry.businessId || '',
      entry.modelId || '',
      entry.serverId || '',
    ];
    const where = 'bucket = ? and tenant_id = ? and user_id = ? and business_id = ? and model_id = ? and server_id = ?';
    const existing = this.get(`select ttft_hist, itl_hist from experience_hourly where ${where}`, bucket, ...keys);
    const ttftHist = parseHistogram(existing?.ttft_hist);
    const itlHist = parseHistogram(existing?.itl_hist);
    if (entry.ttftMs != null && entry.status === 'success') addSample(ttftHist, entry.ttftMs);
    if (entry.itlMeanMs != null && entry.status === 'success') addSample(itlHist, entry.itlMeanMs);

    const successes = entry.status === 'success' ? 1 : 0;
    const failures = ['error', 'timeout', 'upstream_error'].includes(entry.status) ? 1 : 0;
    const cancelled = entry.status === 'cancelled' ? 1 : 0;
    const num = (v) => (v == null ? 0 : Number(v));
    const cnt = (v) => (v == null ? 0 : 1);

    this.run(
      `insert into experience_hourly (bucket, tenant_id, user_id, business_id, model_id, server_id,
         deployment_mode, requests, successes, failures, cancelled,
         ttft_sum, ttft_count, ttfb_sum, ttfb_count, itl_sum, itl_count,
         e2e_sum, e2e_count, client_ttfb_sum, client_ttfb_count, ttft_hist, itl_hist)
       values (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(bucket, tenant_id, user_id, business_id, model_id, server_id) do update set
         deployment_mode = excluded.deployment_mode,
         requests = requests + 1,
         successes = successes + excluded.successes,
         failures = failures + excluded.failures,
         cancelled = cancelled + excluded.cancelled,
         ttft_sum = ttft_sum + excluded.ttft_sum,
         ttft_count = ttft_count + excluded.ttft_count,
         ttfb_sum = ttfb_sum + excluded.ttfb_sum,
         ttfb_count = ttfb_count + excluded.ttfb_count,
         itl_sum = itl_sum + excluded.itl_sum,
         itl_count = itl_count + excluded.itl_count,
         e2e_sum = e2e_sum + excluded.e2e_sum,
         e2e_count = e2e_count + excluded.e2e_count,
         client_ttfb_sum = client_ttfb_sum + excluded.client_ttfb_sum,
         client_ttfb_count = client_ttfb_count + excluded.client_ttfb_count,
         ttft_hist = excluded.ttft_hist,
         itl_hist = excluded.itl_hist`,
      bucket, ...keys,
      entry.deploymentMode || 'unknown',
      successes, failures, cancelled,
      num(entry.ttftMs), cnt(entry.ttftMs),
      num(entry.ttfbMs), cnt(entry.ttfbMs),
      num(entry.itlMeanMs), cnt(entry.itlMeanMs),
      num(entry.latencyMs), cnt(entry.latencyMs),
      num(entry.clientTtfbMs), cnt(entry.clientTtfbMs),
      serializeHistogram(ttftHist),
      serializeHistogram(itlHist),
    );
  }

  /** 按小时或天返回趋势数据 */
  usageSeries({ from, to, bucket = 'hour', tenantId, businessId, modelId, serviceId, serverId, userId, fallbackToRaw = true } = {}) {
    // Bucket tables store complete UTC hours/days. A partial edge bucket cannot
    // be clipped after aggregation, so use the exact request log window.
    if (!isAlignedWindow(from, to, bucket === 'day' ? 86_400_000 : 3_600_000)) {
      return this.usageSeriesRaw({ from, to, bucket, tenantId, userId, businessId, modelId, serviceId, serverId });
    }
    const table = bucket === 'day' ? 'usage_daily' : 'usage_hourly';
    const where = ['bucket >= ?', 'bucket < ?'];
    const params = [from, to];
    if (tenantId) {
      where.push('tenant_id = ?');
      params.push(tenantId);
    }
    if (businessId) {
      where.push('business_id = ?');
      params.push(businessId);
    }
    if (modelId) {
      where.push('model_id = ?');
      params.push(modelId);
    }
    if (userId) {
      where.push('user_id = ?');
      params.push(userId);
    }
    // usage_hourly 没有服务/服务器列：有这两个过滤时自动回落到原始流水（见 usageSeriesRaw）
    if (serviceId || serverId) return this.usageSeriesRaw({ from, to, bucket, tenantId, userId, businessId, modelId, serviceId, serverId });
    const rows = this.all(
      `select bucket,
              sum(requests) as requests,
              sum(successes) as successes,
              sum(failures) as failures,
              sum(cancelled) as cancelled,
              sum(input_tokens) as input_tokens,
              sum(output_tokens) as output_tokens,
              sum(cached_tokens) as cached_tokens,
              sum(ttft_sum) as ttft_sum,
              sum(ttft_count) as ttft_count
         from ${table}
        where ${where.join(' and ')}
        group by bucket
        order by bucket`,
      ...params,
    );
    /**
     * 聚合表可能缺行：数据来自恢复的备份、压测导入、data pipeline 同步时，
     * usage_hourly / usage_daily 不会自动补齐。此时宁可多扫一次原始流水，
     * 也不能让看板画出"窗口内有流水却没有曲线"的空图。
     *
     * `fallbackToRaw: false` 用于显式要求"只看聚合表"的场景（用量分析的
     * path=aggregate），避免把两条取数路径的数字悄悄混在一起。
     */
    if (rows.length === 0 && fallbackToRaw) {
      const hasLogs = this.get(
        'select 1 as hit from request_logs where created_at >= ? and created_at < ? limit 1',
        from, to,
      );
      if (hasLogs) {
        return this.usageSeriesRaw({ from, to, bucket, tenantId, userId, businessId, modelId, serviceId, serverId });
      }
    }
    return rows.map((r) => ({
      bucket: r.bucket,
      requests: r.requests || 0,
      successes: r.successes || 0,
      failures: r.failures || 0,
      cancelled: r.cancelled || 0,
      inputTokens: r.input_tokens || 0,
      outputTokens: r.output_tokens || 0,
      cachedTokens: r.cached_tokens || 0,
      avgTtftMs: r.ttft_count ? Math.round((r.ttft_sum / r.ttft_count) * 100) / 100 : null,
    }));
  }

  /** 原始流水版用量趋势：支持服务 / 服务器 / 端点过滤（聚合表没有这些列） */
  usageSeriesRaw({ from, to, bucket = 'hour', ...filters }) {
    const expr = bucket === 'day' ? 'substr(created_at, 1, 10)' : "substr(created_at, 1, 13) || ':00:00Z'";
    const { where, params } = this.logFilter({ from, to, ...filters });
    const rows = this.all(
      `select ${expr} as bucket,
              count(*) as requests,
              sum(case when status = 'success' then 1 else 0 end) as successes,
              sum(case when status in ('error','timeout','upstream_error') then 1 else 0 end) as failures,
              sum(case when status = 'cancelled' then 1 else 0 end) as cancelled,
              coalesce(sum(input_tokens), 0) as input_tokens,
              coalesce(sum(output_tokens), 0) as output_tokens,
              coalesce(sum(cached_tokens), 0) as cached_tokens,
              avg(ttft_ms) as avg_ttft
         from request_logs
        where ${where.join(' and ')}
        group by bucket
        order by bucket`,
      ...params,
    );
    return rows.map((r) => ({
      bucket: r.bucket,
      requests: r.requests || 0,
      successes: r.successes || 0,
      failures: r.failures || 0,
      cancelled: r.cancelled || 0,
      inputTokens: r.input_tokens || 0,
      outputTokens: r.output_tokens || 0,
      cachedTokens: r.cached_tokens || 0,
      avgTtftMs: r.avg_ttft == null ? null : Math.round(r.avg_ttft * 100) / 100,
    }));
  }

  /** 分组汇总：business / model / tenant / user */
  usageBreakdown({ from, to, groupBy = 'business', limit = 20, ...filters } = {}) {
    const columnMap = {
      business: 'business_id',
      model: 'model_id',
      tenant: 'tenant_id',
      user: 'user_id',
      service: 'service_id',
      server: 'server_id',
      endpoint: 'endpoint_id',
    };
    const column = columnMap[groupBy];
    if (!column) throw new GatewayError('invalid_group_by', `不支持的维度: ${groupBy}`, 400);
    const { where, params } = this.logFilter({ from, to, ...filters });
    const rows = this.all(
      `select coalesce(nullif(${column}, ''), 'unknown') as key,
              count(*) as requests,
              sum(case when status = 'success' then 1 else 0 end) as successes,
              sum(case when status in ('error','timeout','upstream_error') then 1 else 0 end) as failures,
              sum(case when status = 'cancelled' then 1 else 0 end) as cancelled,
              coalesce(sum(input_tokens), 0) as input_tokens,
              coalesce(sum(output_tokens), 0) as output_tokens,
              coalesce(sum(cached_tokens), 0) as cached_tokens,
              avg(ttft_ms) as avg_ttft,
              avg(latency_ms) as avg_latency
         from request_logs
        where ${where.join(' and ')}
        group by key
        order by requests desc
        limit ?`,
      ...params, Number(limit) || 20,
    );
    const nameMap = this.nameLookup(groupBy);
    return rows.map((r) => ({
      key: r.key,
      name: nameMap.get(r.key) || (r.key === 'unknown' ? '未认证 / 未知' : r.key),
      requests: r.requests,
      successes: r.successes,
      failures: r.failures,
      cancelled: r.cancelled,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      totalTokens: (r.input_tokens || 0) + (r.output_tokens || 0),
      cachedTokens: r.cached_tokens,
      avgTtftMs: r.avg_ttft == null ? null : Math.round(r.avg_ttft * 100) / 100,
      avgLatencyMs: r.avg_latency == null ? null : Math.round(r.avg_latency * 100) / 100,
    }));
  }

  /**
   * 用量报表（V0.13.3）：窗口合计 + 分组明细 + 时间曲线，全部直接来自 request_logs。
   *
   * 为什么不再依赖 usage_hourly / usage_daily：
   *   聚合表只在网关写流水时增量维护。一旦数据来自别处（恢复的备份、压测导入、
   *   data pipeline 同步、只读挂载的另一个库），聚合表就可能缺行；看板读到的会变成
   *   "页面正常、数字对不上"。request_logs 是唯一事实来源：请求流水、体验分析都读它，
   *   用量分析读同一张表，三个页面的数字才对得上。
   *
   * 一次 SQL 聚合出三份结果（不再按维度数 × 指标数反复全表扫描）：
   *   totals —— 整个窗口的精确合计（不受 Top N 截断影响）
   *   series —— 任意粒度（秒级步长）的时间曲线，一次 group by 完成
   *   rows   —— 按维度汇总、按 Token 消耗排序的 Top N
   *
   * @returns {{groupBy, bucketSeconds, rows, series, totals, coverage, buckets}}
   */
  usageReport({
    from, to, groupBy = 'business', bucketSeconds = 3600, limit = 20, includePercentiles = true, sortBy = 'tokens', ...filters
  } = {}) {
    const column = EXPERIENCE_DIMENSION_COLUMNS[groupBy];
    if (!column) throw new GatewayError('invalid_group_by', `不支持的维度: ${groupBy}`, 400);
    const step = Math.max(60, Math.floor(Number(bucketSeconds) || 3600));
    const { where, params } = this.logFilter({ from, to, ...filters });
    const whereSql = where.join(' and ');
    const maxRows = Math.min(Math.max(Number(limit) || 20, 1), 500);
    const tokenSum = '(coalesce(sum(input_tokens), 0) + coalesce(sum(output_tokens), 0))';
    // 排序口径跟看板上的"按 Token / 按请求数"开关一致：Top N 必须是当前指标的前 N，
    // 否则切到"按请求数"只会把 Token 前 N 重新排一遍，请求量大的分组反而看不到。
    const orderBy = sortBy === 'requests'
      ? `count(*) desc, ${tokenSum} desc`
      : `${tokenSum} desc, count(*) desc`;

    const totalsRow = this.get(`select ${USAGE_SUM_COLUMNS} from request_logs where ${whereSql}`, ...params);
    const seriesRows = this.all(
      // 注意：SQLite 的 `/` 只在两个操作数都是整数时才做整除，绑定参数默认是 REAL，
      // 所以这里必须显式 cast，否则桶起点不会被对齐到步长。
      `select (cast(strftime('%s', created_at) as integer) / cast(? as integer)) * cast(? as integer) as epoch,
              ${USAGE_SUM_COLUMNS}
         from request_logs
        where ${whereSql}
        group by epoch
        order by epoch`,
      step, step, ...params,
    );
    const groupRows = this.all(
      `select coalesce(nullif(${column}, ''), 'unknown') as k, ${USAGE_SUM_COLUMNS}
         from request_logs
        where ${whereSql}
        group by k
        order by ${orderBy}
        limit ?`,
      ...params, maxRows,
    );

    const names = this.nameLookup(groupBy);
    const rows = groupRows.map((row) => {
      const key = row.k || 'unknown';
      return mapUsageAggregate(row, {
        key,
        name: names.get(key) || (key === 'unknown' ? '未归属 / 未知' : key),
      });
    });
    const series = seriesRows.length === 0
      ? []
      : fillSeriesBuckets(
        seriesRows.map((row) => mapUsageAggregate(row, { bucket: epochToIso(row.epoch) })),
        from,
        to,
        step,
        emptyUsageSeriesRow,
      );
    const totals = mapUsageAggregate(totalsRow);
    const percentiles = includePercentiles ? this.usagePercentiles({ from, to, ...filters }) : null;

    return {
      groupBy,
      bucketSeconds: step,
      rows,
      series,
      totals: { ...totals, ...(percentiles || {}) },
      coverage: {
        requests: totals.requests,
        ttft: percentiles ? percentiles.ttft.n : 0,
        latency: percentiles ? percentiles.latency.n : 0,
        tokens: totals.tokenRows,
      },
      buckets: series.length,
    };
  }

  /**
   * 窗口级分位（一次扫描算完 TTFT 与端到端两列）。
   *
   * SQLite 没有 percentile；`count(*) + order by ... offset` 的写法每个指标要扫两次，
   * 两个指标就是四次全表扫描。这里按窗口一次取两列，在内存里做最近秩分位。
   */
  usagePercentiles({ from, to, ...filters } = {}) {
    const { where, params } = this.logFilter({ from, to, ...filters });
    const rows = this.all(
      `select ttft_ms, latency_ms from request_logs
        where ${where.join(' and ')} and (ttft_ms is not null or latency_ms is not null)`,
      ...params,
    );
    const ttft = [];
    const latency = [];
    for (const row of rows) {
      if (row.ttft_ms !== null && row.ttft_ms !== undefined) ttft.push(row.ttft_ms);
      if (row.latency_ms !== null && row.latency_ms !== undefined) latency.push(row.latency_ms);
    }
    ttft.sort((a, b) => a - b);
    latency.sort((a, b) => a - b);
    return {
      ttft: { p50: quantileOfSorted(ttft, 0.5), p95: quantileOfSorted(ttft, 0.95), n: ttft.length },
      latency: { p50: quantileOfSorted(latency, 0.5), p95: quantileOfSorted(latency, 0.95), n: latency.length },
    };
  }

  nameLookup(dimension) {
    const map = new Map();
    switch (dimension) {
      case 'business':
        for (const b of this.listBusinesses()) map.set(b.id, b.name);
        break;
      case 'tenant':
        for (const t of this.listTenants()) map.set(t.id, t.name);
        break;
      case 'user':
        for (const u of this.listUsers()) map.set(u.id, u.name);
        break;
      case 'model':
        for (const m of this.listModels()) map.set(m.id, m.id);
        break;
      case 'server':
        for (const s of this.listServers()) map.set(s.id, s.name);
        break;
      case 'service':
        for (const s of this.listServices()) map.set(s.id, s.name || s.id);
        break;
      case 'endpoint':
        for (const e of this.listEndpoints()) map.set(e.id, `${e.id} · ${e.baseUrl}`);
        break;
      case 'deployment':
        map.set('baremetal', '裸金属');
        map.set('loadbalancer', '负载均衡后端');
        map.set('k8s', 'Kubernetes');
        map.set('cloud', '云服务');
        map.set('unknown', '未标注');
        break;
      default:
        break;
    }
    return map;
  }

  /** 单次查询取出窗口内的核心 KPI（支持租户/用户/业务/模型/服务过滤） */
  overview({ from, to, tenantId, userId, businessId, modelId, serviceId, serverId } = {}) {
    const base = this.logFilter({ from, to, tenantId, userId, businessId, modelId, serviceId, serverId });
    const where = base.where;
    const params = base.params;
    const extraWhere = where.slice(2).join(' and ');
    const filterParams = params.slice(2);

    const row = this.get(
      `select count(*) as requests,
              sum(case when status = 'success' then 1 else 0 end) as successes,
              sum(case when status in ('error','timeout','upstream_error') then 1 else 0 end) as failures,
              sum(case when status = 'cancelled' then 1 else 0 end) as cancelled,
              coalesce(sum(input_tokens), 0) as input_tokens,
              coalesce(sum(output_tokens), 0) as output_tokens,
              coalesce(sum(cached_tokens), 0) as cached_tokens,
              coalesce(sum(cost_usd), 0) as cost_usd,
              avg(ttft_ms) as avg_ttft,
              avg(tpot_ms) as avg_tpot,
              avg(latency_ms) as avg_latency
         from request_logs
        where ${where.join(' and ')}`,
      ...params,
    );
    const requests = row?.requests || 0;
    return {
      requests,
      successes: row?.successes || 0,
      failures: row?.failures || 0,
      cancelled: row?.cancelled || 0,
      successRate: requests ? Math.round(((row.successes || 0) / requests) * 10000) / 10000 : null,
      inputTokens: row?.input_tokens || 0,
      outputTokens: row?.output_tokens || 0,
      totalTokens: (row?.input_tokens || 0) + (row?.output_tokens || 0),
      cachedTokens: row?.cached_tokens || 0,
      costUsd: Math.round((row?.cost_usd || 0) * 1e6) / 1e6,
      avgTtftMs: row?.avg_ttft == null ? null : Math.round(row.avg_ttft * 100) / 100,
      avgTpotMs: row?.avg_tpot == null ? null : Math.round(row.avg_tpot * 100) / 100,
      avgLatencyMs: row?.avg_latency == null ? null : Math.round(row.avg_latency * 100) / 100,
      p95TtftMs: this.percentile({ from, to, column: 'ttft_ms', p: 0.95, extraWhere, extraParams: filterParams }),
      p95TpotMs: this.percentile({ from, to, column: 'tpot_ms', p: 0.95, extraWhere, extraParams: filterParams }),
      p95LatencyMs: this.percentile({ from, to, column: 'latency_ms', p: 0.95, extraWhere, extraParams: filterParams }),
    };
  }

  percentile({ from, to, column, p = 0.95, extraWhere = '', extraParams = [] }) {
    const allowed = new Set([
      'ttft_ms', 'tpot_ms', 'latency_ms', 'ttfb_ms', 'itl_mean_ms', 'itl_p95_ms',
      'client_ttfb_ms', 'client_total_ms', 'client_connect_ms', 'chunk_count',
    ]);
    if (!allowed.has(column)) throw new GatewayError('invalid_column', `不支持的列: ${column}`, 400);
    const where = [`created_at >= ?`, `created_at < ?`, `${column} is not null`];
    if (extraWhere) where.push(extraWhere);
    const params = [from, to, ...extraParams];
    const total = this.get(`select count(*) as c from request_logs where ${where.join(' and ')}`, ...params)?.c || 0;
    if (total === 0) return null;
    const offset = Math.min(total - 1, Math.max(0, Math.floor((total - 1) * p)));
    const row = this.get(
      `select ${column} as v from request_logs where ${where.join(' and ')} order by ${column} limit 1 offset ?`,
      ...params, offset,
    );
    return row?.v == null ? null : Math.round(row.v * 100) / 100;
  }

  /** 模型服务状态表（模型维度 + 端点健康） */
  modelStatus({ from, to }) {
    const rows = this.all(
      `select model_id,
              count(*) as requests,
              sum(case when status = 'success' then 1 else 0 end) as successes,
              avg(ttft_ms) as avg_ttft,
              max(created_at) as last_seen
         from request_logs
        where created_at >= ? and created_at < ? and model_id is not null
        group by model_id`,
      from, to,
    );
    const byModel = new Map(rows.map((r) => [r.model_id, r]));
    return this.listModels().map((model) => {
      const stat = byModel.get(model.id);
      const p95 = this.percentile({
        from, to, column: 'ttft_ms', p: 0.95, extraWhere: 'model_id = ?', extraParams: [model.id],
      });
      const successRate = stat?.requests ? stat.successes / stat.requests : null;
      return {
        ...model,
        requests: stat?.requests || 0,
        successRate: successRate == null ? null : Math.round(successRate * 10000) / 10000,
        p95TtftMs: p95,
        lastSeenAt: stat?.last_seen || null,
        health: worstHealth(model.endpoints),
      };
    });
  }

  /* ----------------------------- SLA ----------------------------- */

  listSlaPolicies() {
    return this.all('select * from sla_policies order by scope_type, scope_id').map((r) => ({
      id: r.id,
      scopeType: r.scope_type,
      scopeId: r.scope_id,
      name: r.name,
      targetSuccessRate: r.target_success_rate,
      targetTtftP95Ms: r.target_ttft_p95_ms,
      targetTpotP95Ms: r.target_tpot_p95_ms,
      enabled: intToBool(r.enabled),
    }));
  }

  upsertSlaPolicy(policy) {
    const ts = isoNow();
    const id = policy.id || shortId('sla', 5);
    this.run(
      `insert into sla_policies (id, scope_type, scope_id, name, target_success_rate,
         target_ttft_p95_ms, target_tpot_p95_ms, enabled, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(scope_type, scope_id) do update set name = excluded.name,
         target_success_rate = excluded.target_success_rate, target_ttft_p95_ms = excluded.target_ttft_p95_ms,
         target_tpot_p95_ms = excluded.target_tpot_p95_ms, enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
      id,
      policy.scopeType || 'global',
      policy.scopeId || '*',
      policy.name || 'SLA',
      Number(policy.targetSuccessRate ?? 0.99),
      Number(policy.targetTtftP95Ms ?? 2000),
      policy.targetTpotP95Ms == null ? null : Number(policy.targetTpotP95Ms),
      boolToInt(policy.enabled !== false),
      ts,
      ts,
    );
    return this.listSlaPolicies().find((p) => p.scopeType === (policy.scopeType || 'global') && p.scopeId === (policy.scopeId || '*'));
  }

  deleteSlaPolicy(id) {
    this.run('delete from sla_policies where id = ?', id);
  }

  evaluateSla({ from, to }) {
    return this.listSlaPolicies()
      .filter((p) => p.enabled)
      .map((policy) => {
        let extraWhere = '';
        let extraParams = [];
        if (policy.scopeType === 'tenant') {
          extraWhere = 'tenant_id = ?';
          extraParams = [policy.scopeId];
        } else if (policy.scopeType === 'business') {
          extraWhere = 'business_id = ?';
          extraParams = [policy.scopeId];
        }
        const where = ['created_at >= ?', 'created_at < ?'];
        const params = [from, to];
        if (extraWhere) {
          where.push(extraWhere);
          params.push(...extraParams);
        }
        const row = this.get(
          `select count(*) as requests,
                  sum(case when status = 'success' then 1 else 0 end) as successes
             from request_logs where ${where.join(' and ')}`,
          ...params,
        );
        const requests = row?.requests || 0;
        const successRate = requests ? row.successes / requests : null;
        const p95Ttft = requests
          ? this.percentile({ from, to, column: 'ttft_ms', p: 0.95, extraWhere, extraParams })
          : null;
        const p95Tpot = requests
          ? this.percentile({ from, to, column: 'tpot_ms', p: 0.95, extraWhere, extraParams })
          : null;
        const checks = [];
        if (requests > 0) {
          checks.push({
            metric: 'success_rate',
            target: policy.targetSuccessRate,
            actual: successRate == null ? null : Math.round(successRate * 10000) / 10000,
            ok: successRate == null ? null : successRate >= policy.targetSuccessRate,
          });
          if (p95Ttft != null) {
            checks.push({
              metric: 'ttft_p95_ms',
              target: policy.targetTtftP95Ms,
              actual: p95Ttft,
              ok: p95Ttft <= policy.targetTtftP95Ms,
            });
          }
          if (policy.targetTpotP95Ms != null && p95Tpot != null) {
            checks.push({
              metric: 'tpot_p95_ms',
              target: policy.targetTpotP95Ms,
              actual: p95Tpot,
              ok: p95Tpot <= policy.targetTpotP95Ms,
            });
          }
        }
        const failing = checks.filter((c) => c.ok === false);
        return {
          ...policy,
          requests,
          successRate: successRate == null ? null : Math.round(successRate * 10000) / 10000,
          p95TtftMs: p95Ttft,
          p95TpotMs: p95Tpot,
          checks,
          status: requests === 0 ? 'no_data' : failing.length === 0 ? 'met' : 'breached',
        };
      });
  }

  /* ----------------------------- 审计 ----------------------------- */

  appendAudit({ actor, action, targetType = null, targetId = null, detail = null, clientIp = null }) {
    this.run(
      'insert into audit_logs (actor, action, target_type, target_id, detail, client_ip, created_at) values (?, ?, ?, ?, ?, ?, ?)',
      String(actor), String(action), targetType, targetId,
      detail == null ? null : truncate(typeof detail === 'string' ? detail : JSON.stringify(detail), 2000),
      clientIp, isoNow(),
    );
  }

  listAudit({ limit = 50, offset = 0 } = {}) {
    return this.all('select * from audit_logs order by id desc limit ? offset ?', normalizeLimit(limit, { fallback: 50, max: 500 }), normalizeOffset(offset)).map((r) => ({
      id: r.id,
      actor: r.actor,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      detail: r.detail,
      clientIp: r.client_ip,
      createdAt: r.created_at,
    }));
  }

  /* ----------------------------- 应急密钥（Break-glass） -----------------------------
   *
   * 这组方法刻意不依赖任何内存状态：外部看门狗（scripts/emergency-watch.mjs）
   * 在网关进程已经挂掉时，也能直接打开数据库完成"选主 → 取联系人 → 记账 → 投递"。
   */

  listEmergencyContacts({ role, enabled, limit = 500 } = {}) {
    const where = [];
    const params = [];
    if (role) {
      where.push('role = ?');
      params.push(String(role));
    }
    if (enabled !== undefined) {
      where.push('enabled = ?');
      params.push(boolToInt(enabled));
    }
    const sql = `select * from emergency_contacts
      ${where.length ? `where ${where.join(' and ')}` : ''}
      order by case role when 'admin' then 0 when 'oncall' then 1 else 2 end, id
      limit ?`;
    return this.all(sql, ...params, normalizeLimit(limit, { fallback: 500, max: 5000 })).map(mapEmergencyContact);
  }

  getEmergencyContact(id) {
    return mapEmergencyContact(this.get('select * from emergency_contacts where id = ?', String(id)));
  }

  getEmergencyContactByEmail(email) {
    return mapEmergencyContact(
      this.get('select * from emergency_contacts where lower(email) = lower(?)', String(email || '')),
    );
  }

  upsertEmergencyContact(input = {}) {
    const email = normalizeEmail(input.email, { field: '联系人邮箱' });
    if (!email) throw new GatewayError('invalid_request', '联系人邮箱不能为空', 400);
    const name = normalizeLine(input.name || email.split('@')[0], { field: '联系人姓名', max: 80, required: true });
    const role = normalizeEnum(input.role || 'key_user', {
      field: '联系人角色',
      allowed: ['admin', 'key_user', 'oncall'],
      fallback: 'key_user',
    });
    const now = isoNow();
    const tenantId = input.tenantId ?? input.tenant_id ?? null;
    const userId = input.userId ?? input.user_id ?? null;
    const businessId = input.businessId ?? input.business_id ?? null;
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    const note = input.note === undefined || input.note === null
      ? null
      : normalizeBlock(input.note, { field: '联系人备注', max: 500 });
    const source = String(input.source || 'manual').slice(0, 32);

    // ID 优先；没有 ID 时按邮箱去重（邮箱是唯一索引），避免弹窗与 CSV 各建一份
    const existing = (input.id ? this.getEmergencyContact(input.id) : null)
      || this.getEmergencyContactByEmail(email);

    if (existing) {
      this.run(
        `update emergency_contacts
            set name = ?, email = ?, role = ?, tenant_id = ?, user_id = ?, business_id = ?,
                enabled = ?, note = ?, source = ?, updated_at = ?
          where id = ?`,
        name, email, role, tenantId, userId, businessId, boolToInt(enabled), note, source, now, existing.id,
      );
      return this.getEmergencyContact(existing.id);
    }

    const id = input.id || shortId('ec', 6);
    try {
      this.run(
        `insert into emergency_contacts
          (id, name, email, role, tenant_id, user_id, business_id, enabled, note, source, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, name, email, role, tenantId, userId, businessId, boolToInt(enabled), note, source, now, now,
      );
    } catch (e) {
      if (isUniqueConstraintError(e)) {
        throw duplicateError('联系人邮箱', email);
      }
      throw e;
    }
    return this.getEmergencyContact(id);
  }

  deleteEmergencyContact(id) {
    return this.run('delete from emergency_contacts where id = ?', String(id)).changes > 0;
  }

  countEmergencyContacts() {
    const row = this.get('select count(*) as total, sum(case when enabled = 1 then 1 else 0 end) as enabled from emergency_contacts');
    return { total: Number(row?.total || 0), enabled: Number(row?.enabled || 0) };
  }

  createEmergencyEvent({
    kind = 'incident',
    severity = 'critical',
    status = 'pending',
    triggerSource = 'manual',
    dedupeKey = null,
    summary = null,
    detail = null,
    recipients = 0,
    owner = null,
    extra = null,
  } = {}) {
    const id = shortId('evt', 8);
    const now = isoNow();
    this.run(
      `insert into emergency_events
        (id, kind, severity, status, trigger_source, dedupe_key, summary, detail, recipients,
         delivered, failed, transport, owner, started_at, extra)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, null, ?, ?, ?)`,
      id, String(kind), String(severity), String(status), String(triggerSource), dedupeKey,
      summary === null ? null : truncate(summary, 300),
      detail === null ? null : truncate(typeof detail === 'string' ? detail : JSON.stringify(detail), 4000),
      Number(recipients) || 0, owner, now,
      extra === null ? null : truncate(typeof extra === 'string' ? extra : JSON.stringify(extra), 4000),
    );
    return this.getEmergencyEvent(id);
  }

  updateEmergencyEvent(id, patch = {}) {
    const columns = {
      status: 'status',
      severity: 'severity',
      delivered: 'delivered',
      failed: 'failed',
      recipients: 'recipients',
      transport: 'transport',
      owner: 'owner',
      summary: 'summary',
      finishedAt: 'finished_at',
      ackedAt: 'acked_at',
      ackedBy: 'acked_by',
      detail: 'detail',
      extra: 'extra',
    };
    const sets = [];
    const params = [];
    for (const [key, column] of Object.entries(columns)) {
      if (patch[key] === undefined) continue;
      let value = patch[key];
      if (key === 'detail' || key === 'extra') {
        value = value === null ? null : truncate(typeof value === 'string' ? value : JSON.stringify(value), 4000);
      } else if (key === 'summary') {
        value = value === null ? null : truncate(value, 300);
      }
      sets.push(`${column} = ?`);
      params.push(value);
    }
    if (sets.length === 0) return this.getEmergencyEvent(id);
    this.run(`update emergency_events set ${sets.join(', ')} where id = ?`, ...params, String(id));
    return this.getEmergencyEvent(id);
  }

  getEmergencyEvent(id) {
    return mapEmergencyEvent(this.get('select * from emergency_events where id = ?', String(id)));
  }

  listEmergencyEvents({ status, kind, limit = 50, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (status) {
      const list = Array.isArray(status) ? status : [status];
      where.push(`status in (${list.map(() => '?').join(',')})`);
      params.push(...list);
    }
    if (kind) {
      where.push('kind = ?');
      params.push(String(kind));
    }
    return this.all(
      `select * from emergency_events ${where.length ? `where ${where.join(' and ')}` : ''}
       order by started_at desc, id desc limit ? offset ?`,
      ...params,
      normalizeLimit(limit, { fallback: 50, max: 500 }),
      normalizeOffset(offset),
    ).map(mapEmergencyEvent);
  }

  findRecentEmergencyEvent({ dedupeKey, sinceIso, statuses } = {}) {
    if (!dedupeKey) return null;
    const list = Array.isArray(statuses) ? statuses.filter(Boolean) : [];
    const extra = list.length ? `and status in (${list.map(() => '?').join(',')})` : '';
    return mapEmergencyEvent(
      this.get(
        `select * from emergency_events
          where dedupe_key = ? and started_at >= ? ${extra}
          order by started_at desc limit 1`,
        String(dedupeKey),
        String(sinceIso),
        ...list,
      ),
    );
  }

  /** 认领一个待投递事件（多节点并发时只有一个节点能认领成功） */
  claimEmergencyEvent(id, owner) {
    return this.run(
      `update emergency_events set status = 'sending', owner = ?
        where id = ? and status in ('pending', 'delegated')`,
      owner,
      String(id),
    ).changes > 0;
  }

  pendingEmergencyEvents({ limit = 20 } = {}) {
    return this.all(
      `select * from emergency_events where status in ('pending', 'delegated')
        order by started_at limit ?`,
      normalizeLimit(limit, { fallback: 20, max: 100 }),
    ).map(mapEmergencyEvent);
  }

  insertEmergencyDelivery({
    eventId,
    contactId = null,
    recipient,
    role = null,
    transport,
    status,
    attempts = 0,
    httpStatus = null,
    providerId = null,
    error = null,
  }) {
    const now = isoNow();
    const result = this.run(
      `insert into emergency_deliveries
        (event_id, contact_id, recipient, role, transport, status, attempts, http_status, provider_id, error, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      String(eventId), contactId, String(recipient), role, String(transport), String(status),
      Number(attempts) || 0, httpStatus, providerId,
      error === null ? null : truncate(error, 500), now, now,
    );
    return Number(result.lastInsertRowid);
  }

  listEmergencyDeliveries(eventId, { limit = 200 } = {}) {
    return this.all(
      'select * from emergency_deliveries where event_id = ? order by id limit ?',
      String(eventId),
      normalizeLimit(limit, { fallback: 200, max: 1000 }),
    ).map(mapEmergencyDelivery);
  }

  /** 集群租约：抢到的人负责发信；租约过期或原主让位后，其他节点可接管 */
  acquireEmergencyLease({ name = 'emergency-dispatch', owner, ttlSeconds = 120, networkOk = true, now = Date.now() } = {}) {
    const nowIso = isoFromMs(now);
    const expiresAt = isoFromMs(now + Math.max(10, Number(ttlSeconds) || 120) * 1000);
    this.run(
      `insert into emergency_leases (name, owner, epoch, network_ok, expires_at, updated_at)
       values (?, ?, 1, ?, ?, ?)
       on conflict(name) do update set
         owner = excluded.owner,
         epoch = emergency_leases.epoch + 1,
         network_ok = excluded.network_ok,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at
       where emergency_leases.expires_at < excluded.updated_at
          or emergency_leases.owner = excluded.owner`,
      String(name), String(owner), boolToInt(networkOk), expiresAt, nowIso,
    );
    const lease = mapEmergencyLease(this.get('select * from emergency_leases where name = ?', String(name)));
    return { acquired: Boolean(lease && lease.owner === String(owner)), lease };
  }

  renewEmergencyLease({ name = 'emergency-dispatch', owner, ttlSeconds = 120, networkOk = true, now = Date.now() } = {}) {
    const expiresAt = isoFromMs(now + Math.max(10, Number(ttlSeconds) || 120) * 1000);
    return this.run(
      `update emergency_leases set expires_at = ?, network_ok = ?, updated_at = ?
        where name = ? and owner = ?`,
      expiresAt, boolToInt(networkOk), isoFromMs(now), String(name), String(owner),
    ).changes > 0;
  }

  releaseEmergencyLease({ name = 'emergency-dispatch', owner } = {}) {
    return this.run('delete from emergency_leases where name = ? and owner = ?', String(name), String(owner)).changes > 0;
  }

  listEmergencyLeases() {
    return this.all('select * from emergency_leases order by name').map(mapEmergencyLease);
  }

  /** 近 N 分钟请求量与失败量：看门狗判断"业务是否已经不可用"的依据之一 */
  emergencyHealthStats({ from, to } = {}) {
    const row = this.get(
      `select count(*) as requests,
              sum(case when status = 'success' then 1 else 0 end) as successes,
              sum(case when status <> 'success' then 1 else 0 end) as failures
         from request_logs where created_at >= ? and created_at < ?`,
      from, to,
    );
    return {
      requests: Number(row?.requests || 0),
      successes: Number(row?.successes || 0),
      failures: Number(row?.failures || 0),
    };
  }

  /* ----------------------------- 指标采样（L1/L2） ----------------------------- */

  insertMetricSample({ source, targetId, metric, value, labels, capturedAt }) {
    this.run(
      'insert into metric_samples (source, target_id, metric, value, labels, captured_at) values (?, ?, ?, ?, ?, ?)',
      source, targetId || null, metric, value ?? null, labels ? JSON.stringify(labels) : null, capturedAt || isoNow(),
    );
  }

  latestMetrics({ source, sinceMinutes = 15 } = {}) {
    const since = new Date(Date.now() - sinceMinutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const rows = source
      ? this.all('select * from metric_samples where source = ? and captured_at >= ? order by id desc limit 2000', source, since)
      : this.all('select * from metric_samples where captured_at >= ? order by id desc limit 2000', since);
    return rows.map((r) => ({
      source: r.source,
      targetId: r.target_id,
      metric: r.metric,
      value: r.value,
      labels: parseJson(r.labels, null),
      capturedAt: r.captured_at,
    }));
  }

  pruneMetricSamples({ keepHours = 24 } = {}) {
    const cutoff = new Date(Date.now() - keepHours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    this.run('delete from metric_samples where captured_at < ?', cutoff);
  }

  /* ----------------------------- 设置 ----------------------------- */

  /**
   * 网关时钟偏差修正（分钟）。
   * 真实服务器时钟可能与"当天"不一致，离线局点也无法校时，所以在设置页给出可调偏差，
   * 所有密钥有效期判断都使用"修正后的网关日期"。
   */
  clockOffsetMinutes() {
    if (this._clockOffset !== undefined) return this._clockOffset;
    const raw = this.getSetting('clock.offset_minutes', '0');
    const n = Number(raw);
    const value = Number.isFinite(n) ? Math.max(-527_040, Math.min(527_040, Math.trunc(n))) : 0;
    this._clockOffset = value;
    return value;
  }

  clock() {
    const offsetMinutes = this.clockOffsetMinutes();
    const baseMs = Date.now();
    const nowMs = baseMs + offsetMinutes * 60_000;
    return {
      offsetMinutes,
      nowMs,
      now: isoFromMs(nowMs),
      today: gatewayDate(baseMs, offsetMinutes),
    };
  }

  getSetting(key, fallback = null) {
    const row = this.get('select value from settings where key = ?', key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this.run(
      `insert into settings (key, value, updated_at) values (?, ?, ?)
       on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      key, value == null ? null : String(value), isoNow(),
    );
    // 时钟偏差改了要立刻生效，不能等重启
    if (key === 'clock.offset_minutes') this._clockOffset = undefined;
  }

  allSettings() {
    const out = {};
    for (const row of this.all('select key, value from settings')) out[row.key] = row.value;
    return out;
  }

  /* ----------------------------- 体验（按维度） ----------------------------- */

  /**
   * 体验数据按维度聚合。
   *   groupBy: server | tenant | user | model | business | deployment
   *   source : raw（窗口不太长，逐条算分位，最准）| aggregate（小时聚合表，适合 7d+）
   */
  experienceBreakdown({ from, to, groupBy = 'server', source = 'raw', limit = 50, ...filters } = {}) {
    const column = EXPERIENCE_DIMENSION_COLUMNS[groupBy];
    if (!column) throw new GatewayError('invalid_group_by', `不支持的体验维度: ${groupBy}`, 400);

    if (source === 'aggregate' && isAlignedWindow(from, to, 3_600_000)) {
      return this.experienceFromAggregates({ from, to, groupBy, limit, filters });
    }

    // 一次扫描同时拿到"计数 + 六类时延样本"，比按维度逐列求分位少两个数量级的查询
    const scanned = this.scanExperience({ from, to, dimColumn: column, filters });
    const names = this.nameLookup(groupBy);
    const engines = groupBy === 'server' ? this.latestEngineSnapshots() : new Map();
    return [...scanned.values()]
      .map((acc) => this.toExperienceRow(acc, groupBy, names, engines))
      .sort((a, b) => b.requests - a.requests)
      .slice(0, Number(limit) || 50);
  }

  /** 从小时聚合表合并直方图（窗口较长时用） */
  experienceFromAggregates({ from, to, groupBy, limit = 50, filters = {} } = {}) {
    const column = EXPERIENCE_DIMENSION_COLUMNS[groupBy];
    if (!column) throw new GatewayError('invalid_group_by', `不支持的体验维度: ${groupBy}`, 400);
    const tables = {
      tenant: 'tenant_id', user: 'user_id', business: 'business_id',
      model: 'model_id', server: 'server_id', deployment: 'deployment_mode',
    };
    const unsupported = ['serviceId', 'endpointId'].filter((key) => filters[key]);
    if (unsupported.length > 0) {
      throw new GatewayError(
        'aggregate_filter_unsupported',
        '小时聚合表不区分服务/端点维度，请改用 source=raw',
        400,
      );
    }
    const where = ['bucket >= ?', 'bucket < ?'];
    const params = [from.slice(0, 13) + ':00:00Z', to.slice(0, 13) + ':00:00Z'];
    for (const [key, col] of Object.entries(tables)) {
      const value = filters[`${key}Id`];
      if (value) {
        where.push(`${col} = ?`);
        params.push(value);
      }
    }
    const rows = this.all(
      `select * from experience_hourly
        where ${where.join(' and ')}
        order by bucket`,
      ...params,
    );
    const merged = new Map();
    for (const row of rows) {
      const key = row[column] || 'unknown';
      const acc = merged.get(key) || {
        requests: 0, successes: 0, failures: 0, cancelled: 0,
        ttftSum: 0, ttftCount: 0, ttfbSum: 0, ttfbCount: 0,
        itlSum: 0, itlCount: 0, e2eSum: 0, e2eCount: 0,
        clientSum: 0, clientCount: 0,
        ttftHist: emptyHistogram(), itlHist: emptyHistogram(),
      };
      acc.requests += row.requests;
      acc.successes += row.successes;
      acc.failures += row.failures;
      acc.cancelled += row.cancelled;
      acc.ttftSum += row.ttft_sum;
      acc.ttftCount += row.ttft_count;
      acc.ttfbSum += row.ttfb_sum;
      acc.ttfbCount += row.ttfb_count;
      acc.itlSum += row.itl_sum;
      acc.itlCount += row.itl_count;
      acc.e2eSum += row.e2e_sum;
      acc.e2eCount += row.e2e_count;
      acc.clientSum += row.client_ttfb_sum;
      acc.clientCount += row.client_ttfb_count;
      const th = parseHistogram(row.ttft_hist);
      const ih = parseHistogram(row.itl_hist);
      for (let i = 0; i < th.length; i += 1) acc.ttftHist[i] += th[i];
      for (let i = 0; i < ih.length; i += 1) acc.itlHist[i] += ih[i];
      merged.set(key, acc);
    }
    const names = this.nameLookup(groupBy);
    const engines = groupBy === 'server' ? this.latestEngineSnapshots() : new Map();
    return [...merged.entries()]
      .sort((a, b) => b[1].requests - a[1].requests)
      .slice(0, limit)
      .map(([key, acc]) => ({
        key,
        name: names.get(key) || (key === 'unknown' ? '未归属 / 未知' : key),
        requests: acc.requests,
        successes: acc.successes,
        failures: acc.failures,
        cancelled: acc.cancelled,
        successRate: acc.requests ? Math.round((acc.successes / acc.requests) * 10000) / 10000 : null,
        streams: acc.requests,
        outputTokens: 0,
        ttft: {
          p50: histogramQuantile(acc.ttftHist, 0.5),
          p95: histogramQuantile(acc.ttftHist, 0.95),
          n: acc.ttftCount,
        },
        ttfb: { p50: null, p95: null, n: acc.ttfbCount },
        itl: {
          p50: histogramQuantile(acc.itlHist, 0.5),
          p95: histogramQuantile(acc.itlHist, 0.95),
          n: acc.itlCount,
        },
        e2e: { p50: null, p95: null, n: acc.e2eCount },
        clientTtfb: { p50: null, p95: null, n: acc.clientCount },
        clientTotal: { p50: null, p95: null, n: 0 },
        engine: engines.get(key) || null,
        approximate: true,
      }));
  }

  /* --------------------- 体验细颗粒度（用户 × 时间 × 服务 × 模型） --------------------- */

  /**
   * 取数公共过滤条件。空值表示不过滤，因此"用户 A 在时间 T 用模型 M"这类查询
   * 只需要传需要的维度，其余留空即可。
   */
  logFilter({
    from, to, tenantId, userId, businessId, modelId, serviceId, serverId, endpointId, apiKeyId, status,
  } = {}) {
    const where = ['created_at >= ?', 'created_at < ?'];
    const params = [from, to];
    const columns = [
      ['tenant_id', tenantId],
      ['user_id', userId],
      ['business_id', businessId],
      ['model_id', modelId],
      ['service_id', serviceId],
      ['server_id', serverId],
      ['endpoint_id', endpointId],
      ['api_key_id', apiKeyId],
      ['status', status],
    ];
    for (const [column, value] of columns) {
      if (value !== undefined && value !== null && value !== '') {
        where.push(`${column} = ?`);
        params.push(value);
      }
    }
    return { where, params };
  }

  /**
   * 一次扫描算出"按 key 分组的计数 + 六类时延的全部样本"。
   *
   * 为什么不用 SQL 求分位：SQLite 没有原生 percentile，逐列 + 逐分组 order by ... offset
   * 会产生 (维度数 × 指标数) 次全表扫描；这里只扫一遍，把样本收进数组后在 JS 里做最近秩分位，
   * 60 个分组 × 6 个指标也只是一次 IO。
   */
  scanExperience({ from, to, dimColumn = null, bucketExpr = null, bucketSeconds = 0, filters = {} } = {}) {
    // 自定义粒度（5m / 15m / 2h / 1d）在 JS 里分桶：SQLite 没有 floor(时间/步长) 的便捷写法，
    // 而这里本来就整窗扫描，多一次 Date.parse 换来任意粒度是划算的。
    const keyExpr = bucketSeconds > 0 ? 'created_at' : bucketExpr || dimColumn;
    const { where, params } = this.logFilter({ from, to, ...filters });
    const select = [
      keyExpr ? `${keyExpr} as k` : "'' as k",
      'status',
      'stream',
      'output_tokens',
      ...EXPERIENCE_METRIC_COLUMNS,
    ];
    const rows = this.all(
      `select ${select.join(', ')} from request_logs where ${where.join(' and ')}`,
      ...params,
    );
    const scanned = new Map();
    for (const row of rows) {
      const key = bucketSeconds > 0 ? bucketStartIso(row.k, bucketSeconds) : String(row.k ?? '');
      let acc = scanned.get(key);
      if (!acc) {
        acc = {
          key,
          requests: 0,
          successes: 0,
          failures: 0,
          cancelled: 0,
          streams: 0,
          outputTokens: 0,
          samples: Object.fromEntries(EXPERIENCE_METRIC_COLUMNS.map((column) => [column, []])),
        };
        scanned.set(key, acc);
      }
      acc.requests += 1;
      if (row.status === 'success') acc.successes += 1;
      else if (row.status === 'cancelled') acc.cancelled += 1;
      else acc.failures += 1;
      if (row.stream) acc.streams += 1;
      acc.outputTokens += row.output_tokens || 0;
      for (const column of EXPERIENCE_METRIC_COLUMNS) {
        const value = row[column];
        if (value !== null && value !== undefined) acc.samples[column].push(value);
      }
    }
    return scanned;
  }

  /** 扫描结果 → 前端可直接渲染的一行（分位 + 样本数，样本数为 0 时前端显示"无数据"） */
  toExperienceRow(acc, groupBy, names, engines) {
    const metrics = {};
    for (const column of EXPERIENCE_METRIC_COLUMNS) {
      const values = acc.samples[column];
      values.sort((a, b) => a - b);
      metrics[column] = {
        p50: quantileOfSorted(values, 0.5),
        p95: quantileOfSorted(values, 0.95),
        min: values.length ? Math.round(values[0] * 100) / 100 : null,
        max: values.length ? Math.round(values[values.length - 1] * 100) / 100 : null,
        n: values.length,
      };
    }
    const requests = acc.requests;
    const key = acc.key || 'unknown';
    return {
      key,
      name: names.get(key) || (key === 'unknown' ? '未归属 / 未知' : key),
      requests,
      successes: acc.successes,
      failures: acc.failures,
      cancelled: acc.cancelled,
      successRate: requests ? Math.round((acc.successes / requests) * 10000) / 10000 : null,
      streams: acc.streams,
      outputTokens: acc.outputTokens,
      ttft: pickMetric(metrics, 'ttft_ms'),
      ttfb: pickMetric(metrics, 'ttfb_ms'),
      itl: pickMetric(metrics, 'itl_mean_ms'),
      e2e: pickMetric(metrics, 'latency_ms'),
      clientTtfb: pickMetric(metrics, 'client_ttfb_ms'),
      clientTotal: pickMetric(metrics, 'client_total_ms'),
      engine: engines.get(key) || null,
    };
  }

  /**
   * 细颗粒度体验：整体 + 时间曲线 + 任意维度拆解。
   * 所有查询共享同一组过滤条件，因此"某用户在某时间段用某服务/模型的性能"是一次一致快照。
   */
  experienceDetail({
    from, to, bucket = '1h', bucketSeconds = 0, dimensions = [], limit = 20, ...filters
  } = {}) {
    const seconds = Number(bucketSeconds) > 0 ? Number(bucketSeconds) : 0;
    const bucketExpr = bucket === 'day' || bucket === '1d'
      ? 'substr(created_at, 1, 10)'
      : "substr(created_at, 1, 13) || ':00:00Z'";

    const totalScanned = this.scanExperience({ from, to, filters });
    const totals = totalScanned.get('') || emptyExperienceAcc('');
    const summary = this.toExperienceRow(totals, 'total', new Map(), new Map());
    summary.name = '合计';

    const serieScanned = this.scanExperience({
      from, to, bucketExpr, bucketSeconds: seconds, filters,
    });
    const series = [...serieScanned.values()]
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((acc) => {
        const row = this.toExperienceRow(acc, 'bucket', new Map(), new Map());
        return {
          bucket: acc.key,
          requests: row.requests,
          successes: row.successes,
          failures: row.failures,
          cancelled: row.cancelled,
          successRate: row.successRate,
          outputTokens: row.outputTokens,
          ttft: row.ttft,
          itl: row.itl,
          e2e: row.e2e,
          clientTtfb: row.clientTtfb,
        };
      });

    const breakdowns = {};
    for (const dimension of dimensions) {
      const column = EXPERIENCE_DIMENSION_COLUMNS[dimension];
      if (!column) continue;
      const scanned = this.scanExperience({ from, to, dimColumn: column, filters });
      const names = this.nameLookup(dimension);
      const engines = dimension === 'server' ? this.latestEngineSnapshots() : new Map();
      breakdowns[dimension] = [...scanned.values()]
        .map((acc) => this.toExperienceRow(acc, dimension, names, engines))
        .sort((a, b) => b.requests - a.requests)
        .slice(0, Number(limit) || 20);
    }

    return {
      bucket,
      bucketSeconds: seconds || (bucket === 'day' || bucket === '1d' ? 86400 : 3600),
      summary,
      series: seconds > 0 && summary.requests > 0 ? fillSeriesBuckets(series, from, to, seconds) : series,
      breakdowns,
      coverage: {
        ttft: summary.ttft.n,
        ttfb: summary.ttfb.n,
        itl: summary.itl.n,
        e2e: summary.e2e.n,
        clientTtfb: summary.clientTtfb.n,
        clientTotal: summary.clientTotal.n,
      },
    };
  }

  /* ----------------------------- 引擎指标快照 ----------------------------- */

  insertEngineSnapshot(snapshot) {
    this.run(
      `insert into engine_snapshots (endpoint_id, server_id, captured_at, ttft_p50_ms, ttft_p95_ms,
         itl_p50_ms, itl_p95_ms, running, waiting, kv_cache_pct, prefill_active, decode_active, raw)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      snapshot.endpointId,
      snapshot.serverId || null,
      snapshot.capturedAt || isoNow(),
      snapshot.ttftP50Ms ?? null,
      snapshot.ttftP95Ms ?? null,
      snapshot.itlP50Ms ?? null,
      snapshot.itlP95Ms ?? null,
      snapshot.running ?? null,
      snapshot.waiting ?? null,
      snapshot.kvCachePct ?? null,
      snapshot.prefillActive ?? null,
      snapshot.decodeActive ?? null,
      snapshot.raw ? truncate(snapshot.raw, 2000) : null,
    );
  }

  /** 每个端点最新一条快照，返回 Map<serverId, snapshot>（serverId 为空时为 ''） */
  latestEngineSnapshots({ withinMinutes = 30 } = {}) {
    const since = new Date(Date.now() - withinMinutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const rows = this.all(
      `select e.* from engine_snapshots e
        join (select endpoint_id, max(captured_at) as t from engine_snapshots
               where captured_at >= ? group by endpoint_id) latest
          on latest.endpoint_id = e.endpoint_id and latest.t = e.captured_at
        order by e.captured_at desc`,
      since,
    );
    const map = new Map();
    for (const row of rows) {
      const key = row.server_id || '';
      if (!map.has(key)) {
        map.set(key, {
          endpointId: row.endpoint_id,
          capturedAt: row.captured_at,
          ttftP50Ms: row.ttft_p50_ms,
          ttftP95Ms: row.ttft_p95_ms,
          itlP50Ms: row.itl_p50_ms,
          itlP95Ms: row.itl_p95_ms,
          running: row.running,
          waiting: row.waiting,
          kvCachePct: row.kv_cache_pct,
          prefillActive: row.prefill_active,
          decodeActive: row.decode_active,
        });
      }
    }
    return map;
  }

  pruneEngineSnapshots({ keepHours = 72 } = {}) {
    const cutoff = new Date(Date.now() - keepHours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    this.run('delete from engine_snapshots where captured_at < ?', cutoff);
  }

  /* ----------------------------- 调测沙盒 ----------------------------- */
  //
  // 调测运行记录与业务流水完全隔离：不进 request_logs，也不进任何聚合表。
  // 正文/轨迹/性能都以 JSON 文本保存，便于"复现上一次问题"和前后对比。

  insertDebugRun(run = {}) {
    this.run(
      `insert into debug_runs (id, scenario_id, scenario_title, scenario_group, status,
        actor, actor_role, actor_scope, via, tenant_id, user_id, business_id, api_key_id,
        model_id, actual_model_id, endpoint_id, server_id, stream, protocol, upstream_protocol,
        params, output, trace, perf, error_code, error_message,
        ttft_ms, ttfb_ms, latency_ms, input_tokens, output_tokens,
        created_at, finished_at, data_source)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.id,
      run.scenarioId,
      run.scenarioTitle ?? null,
      run.scenarioGroup ?? null,
      run.status || 'success',
      run.actor ?? null,
      run.actorRole ?? null,
      run.actorScope ?? null,
      run.via ?? null,
      run.tenantId ?? null,
      run.userId ?? null,
      run.businessId ?? null,
      run.apiKeyId ?? null,
      run.modelId ?? null,
      run.actualModelId ?? null,
      run.endpointId ?? null,
      run.serverId ?? null,
      boolToInt(run.stream),
      run.protocol ?? null,
      run.upstreamProtocol ?? null,
      run.params == null ? null : JSON.stringify(run.params),
      run.output == null ? null : JSON.stringify(run.output),
      run.trace == null ? null : JSON.stringify(run.trace),
      run.perf == null ? null : JSON.stringify(run.perf),
      run.errorCode ?? null,
      truncate(run.errorMessage, 2000),
      run.ttftMs ?? null,
      run.ttfbMs ?? null,
      run.latencyMs ?? null,
      run.inputTokens ?? null,
      run.outputTokens ?? null,
      run.createdAt || isoNow(),
      run.finishedAt || isoNow(),
      run.dataSource || 'debug',
    );
    return run.id;
  }

  getDebugRun(id) {
    const row = this.get('select * from debug_runs where id = ?', id);
    return row ? mapDebugRun(row) : null;
  }

  listDebugRuns({ scenarioId, status, tenantId, modelId, limit = 50, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (scenarioId) {
      where.push('scenario_id = ?');
      params.push(scenarioId);
    }
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (tenantId) {
      where.push('tenant_id = ?');
      params.push(tenantId);
    }
    if (modelId) {
      where.push('model_id = ?');
      params.push(modelId);
    }
    const sql = `select * from debug_runs ${where.length ? `where ${where.join(' and ')}` : ''}
      order by created_at desc, rowid desc limit ? offset ?`;
    params.push(Math.min(Math.max(Number(limit) || 50, 1), 500), Math.max(Number(offset) || 0, 0));
    return this.all(sql, ...params).map(mapDebugRun);
  }

  countDebugRuns({ scenarioId, status, tenantId } = {}) {
    const where = [];
    const params = [];
    if (scenarioId) {
      where.push('scenario_id = ?');
      params.push(scenarioId);
    }
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (tenantId) {
      where.push('tenant_id = ?');
      params.push(tenantId);
    }
    const row = this.get(
      `select count(*) as c from debug_runs ${where.length ? `where ${where.join(' and ')}` : ''}`,
      ...params,
    );
    return Number(row?.c) || 0;
  }

  deleteDebugRun(id) {
    const result = this.run('delete from debug_runs where id = ?', id);
    return (result.changes || 0) > 0;
  }

  /** 清空调测历史（管理端"清空历史"用） */
  clearDebugRuns({ scenarioId = null } = {}) {
    const result = scenarioId
      ? this.run('delete from debug_runs where scenario_id = ?', scenarioId)
      : this.run('delete from debug_runs');
    return result.changes || 0;
  }

  pruneDebugRuns({ retentionDays = 30 } = {}) {
    const cutoff = new Date(Date.now() - Math.max(1, retentionDays) * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const result = this.run('delete from debug_runs where created_at < ?', cutoff);
    return result.changes || 0;
  }

  /** 调测面板顶部统计：近 N 天的运行数、成功率与最慢的 TTFT（用于发现"调测本身变慢"） */
  debugRunStats({ sinceDays = 7, tenantId = null } = {}) {
    const since = new Date(Date.now() - Math.max(1, sinceDays) * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const where = tenantId ? 'created_at >= ? and tenant_id = ?' : 'created_at >= ?';
    const params = tenantId ? [since, tenantId] : [since];
    const row = this.get(
      `select count(*) as total,
         sum(case when status = 'success' then 1 else 0 end) as successes,
         avg(ttft_ms) as avg_ttft,
         max(ttft_ms) as max_ttft,
         avg(latency_ms) as avg_latency
       from debug_runs where ${where}`,
      ...params,
    );
    const total = Number(row?.total) || 0;
    const successes = Number(row?.successes) || 0;
    const byScenario = this.all(
      `select scenario_id as scenario_id, count(*) as runs, max(created_at) as last_at
       from debug_runs where ${where} group by scenario_id order by runs desc`,
      ...params,
    ).map((item) => ({ scenarioId: item.scenario_id, runs: Number(item.runs) || 0, lastAt: item.last_at }));
    return {
      sinceDays,
      total,
      successes,
      successRate: total > 0 ? successes / total : null,
      avgTtftMs: row?.avg_ttft ?? null,
      maxTtftMs: row?.max_ttft ?? null,
      avgLatencyMs: row?.avg_latency ?? null,
      byScenario,
    };
  }

  /* ----------------------------- 概览 ----------------------------- */

  entityCounts() {
    return {
      tenants: this.get('select count(*) as c from tenants')?.c || 0,
      users: this.get('select count(*) as c from users')?.c || 0,
      businesses: this.get('select count(*) as c from businesses')?.c || 0,
      keys: this.get("select count(*) as c from api_keys where status = 'active'")?.c || 0,
      keysPaused: this.get("select count(*) as c from api_keys where status = 'paused'")?.c || 0,
      models: this.get('select count(*) as c from models')?.c || 0,
      endpoints: this.get('select count(*) as c from endpoints')?.c || 0,
      services: this.get('select count(*) as c from services')?.c || 0,
      logs: this.get('select count(*) as c from request_logs')?.c || 0,
    };
  }

  /** 数据保留清理 */
  pruneOldData({ logRetentionDays, aggregationRetentionDays }) {
    const logCutoff = new Date(Date.now() - logRetentionDays * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const aggCutoff = new Date(Date.now() - aggregationRetentionDays * 86_400_000).toISOString().slice(0, 10);
    const logs = this.run('delete from request_logs where created_at < ?', logCutoff);
    const daily = this.run('delete from usage_daily where bucket < ?', aggCutoff);
    return { logs: logs.changes || 0, daily: daily.changes || 0 };
  }
}

function worstHealth(endpoints) {
  if (!endpoints || endpoints.length === 0) return 'unconfigured';
  const enabled = endpoints.filter((e) => e.enabled);
  if (enabled.length === 0) return 'disabled';
  if (enabled.some((e) => e.health === 'healthy')) return 'healthy';
  if (enabled.some((e) => e.health === 'degraded')) return 'degraded';
  if (enabled.every((e) => e.health === 'down')) return 'down';
  return 'unknown';
}

export { mapModel, mapEndpoint, mapLog, mapKey, mapDebugRun };
