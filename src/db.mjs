/**
 * SQLite 存储层：连接、PRAGMA 调优、迁移、事务与语句缓存。
 *
 * V0.1 选择 SQLite 的理由写在设计文档里：单节点、零外部依赖、WAL 下读写互不阻塞。
 * 数据访问全部收敛在 repo.mjs，未来切换到 PostgreSQL/MySQL 时只需替换这一层。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { log } from './log.mjs';

const MIGRATIONS = [
  // v1 —— 初始 schema
  `
  create table tenants (
    id text primary key,
    name text not null,
    contact text,
    note text,
    status text not null default 'active',
    created_at text not null,
    updated_at text not null
  );

  create table users (
    id text primary key,
    tenant_id text not null references tenants(id) on delete cascade,
    name text not null,
    role text not null default 'member',
    email text,
    status text not null default 'active',
    created_at text not null,
    updated_at text not null
  );
  create index idx_users_tenant on users(tenant_id);

  create table businesses (
    id text primary key,
    tenant_id text not null references tenants(id) on delete cascade,
    name text not null,
    owner_user_id text,
    description text,
    status text not null default 'active',
    created_at text not null,
    updated_at text not null
  );
  create index idx_businesses_tenant on businesses(tenant_id);

  create table api_keys (
    id text primary key,
    tenant_id text not null,
    user_id text not null,
    business_id text not null,
    label text,
    key_lookup text not null unique,
    key_hash text not null,
    masked_key text not null,
    status text not null default 'active',
    expires_at text,
    last_used_at text,
    request_count integer not null default 0,
    created_at text not null,
    revoked_at text
  );
  create index idx_api_keys_tenant on api_keys(tenant_id);
  create index idx_api_keys_business on api_keys(business_id);

  create table models (
    id text primary key,
    backend_model text not null,
    protocol text not null default 'openai',
    engine text,
    hardware text,
    description text,
    aliases text not null default '[]',
    enabled integer not null default 1,
    created_at text not null,
    updated_at text not null
  );

  create table endpoints (
    id text primary key,
    model_id text not null references models(id) on delete cascade,
    base_url text not null,
    protocol text not null default 'openai',
    api_key text,
    api_key_env text,
    weight integer not null default 100,
    metrics_endpoint text,
    engine text,
    hardware text,
    health text not null default 'unknown',
    consecutive_failures integer not null default 0,
    last_checked_at text,
    last_error text,
    last_used_at text,
    enabled integer not null default 1,
    created_at text not null,
    updated_at text not null
  );
  create index idx_endpoints_model on endpoints(model_id);

  create table services (
    id text primary key,
    name text not null,
    base_url text not null,
    protocol text not null default 'http',
    api_key text,
    allow_paths text not null default '[]',
    enabled integer not null default 1,
    created_at text not null,
    updated_at text not null
  );

  create table request_logs (
    id integer primary key autoincrement,
    request_id text not null unique,
    tenant_id text,
    user_id text,
    business_id text,
    api_key_id text,
    model_id text,
    actual_model_id text,
    endpoint_id text,
    service_id text,
    protocol text,
    upstream_protocol text,
    stream integer not null default 0,
    input_tokens integer,
    output_tokens integer,
    cached_tokens integer,
    reasoning_tokens integer,
    usage_source text not null default 'unknown',
    ttft_ms real,
    tpot_ms real,
    latency_ms real,
    status text not null,
    error_code text,
    http_status integer,
    client_ip text,
    user_agent text,
    created_at text not null,
    completed_at text,
    cost_usd real,
    data_source text not null default 'live',
    request_body text,
    response_body text
  );
  create index idx_logs_created on request_logs(created_at);
  create index idx_logs_tenant_created on request_logs(tenant_id, created_at);
  create index idx_logs_business_created on request_logs(business_id, created_at);
  create index idx_logs_model_created on request_logs(model_id, created_at);
  create index idx_logs_status_created on request_logs(status, created_at);

  create table usage_hourly (
    bucket text not null,
    tenant_id text not null,
    user_id text not null,
    business_id text not null,
    model_id text not null,
    requests integer not null default 0,
    successes integer not null default 0,
    failures integer not null default 0,
    cancelled integer not null default 0,
    input_tokens integer not null default 0,
    output_tokens integer not null default 0,
    cached_tokens integer not null default 0,
    ttft_sum real not null default 0,
    ttft_count integer not null default 0,
    latency_sum real not null default 0,
    latency_count integer not null default 0,
    primary key (bucket, tenant_id, user_id, business_id, model_id)
  );
  create index idx_hourly_bucket on usage_hourly(bucket);

  create table usage_daily (
    bucket text not null,
    tenant_id text not null,
    user_id text not null,
    business_id text not null,
    model_id text not null,
    requests integer not null default 0,
    successes integer not null default 0,
    failures integer not null default 0,
    cancelled integer not null default 0,
    input_tokens integer not null default 0,
    output_tokens integer not null default 0,
    cached_tokens integer not null default 0,
    ttft_sum real not null default 0,
    ttft_count integer not null default 0,
    latency_sum real not null default 0,
    latency_count integer not null default 0,
    primary key (bucket, tenant_id, user_id, business_id, model_id)
  );
  create index idx_daily_bucket on usage_daily(bucket);

  create table sla_policies (
    id text primary key,
    scope_type text not null default 'global',
    scope_id text not null default '*',
    name text not null,
    target_success_rate real not null default 0.99,
    target_ttft_p95_ms real not null default 2000,
    target_tpot_p95_ms real,
    enabled integer not null default 1,
    created_at text not null,
    updated_at text not null
  );
  create unique index idx_sla_scope on sla_policies(scope_type, scope_id);

  create table audit_logs (
    id integer primary key autoincrement,
    actor text not null,
    action text not null,
    target_type text,
    target_id text,
    detail text,
    client_ip text,
    created_at text not null
  );
  create index idx_audit_created on audit_logs(created_at);

  create table metric_samples (
    id integer primary key autoincrement,
    source text not null,
    target_id text,
    metric text not null,
    value real,
    labels text,
    captured_at text not null
  );
  create index idx_metrics_captured on metric_samples(captured_at);
  create index idx_metrics_metric on metric_samples(metric, captured_at);

  create table settings (
    key text primary key,
    value text,
    updated_at text
  );
  `,
  `
  alter table tenants add column allow_super_key integer not null default 0;
  alter table users add column allow_global_key integer not null default 0;
  alter table businesses add column allow_self_issue integer not null default 0;
  alter table api_keys add column scope text not null default 'project'
    check(scope in ('project','tenant','global','invite'));
  `,
  // v3 —— 模型/服务归属租户，用于执行 scope 的访问边界
  `
  alter table models add column tenant_id text;
  alter table services add column tenant_id text;
  create index if not exists idx_models_tenant on models(tenant_id);
  `,
  // v4 —— 体验数据颗粒度：服务器元数据、请求级时延分解、小时聚合与引擎快照
  `
  create table servers (
    id text primary key,
    name text not null,
    kind text not null default 'baremetal'
      check(kind in ('baremetal','vm','k8s','cloud','unknown')),
    host text,
    region text,
    zone text,
    npu_model text,
    npu_count integer,
    note text,
    created_at text not null,
    updated_at text not null
  );

  alter table endpoints add column server_id text;
  alter table endpoints add column deployment_mode text not null default 'unknown'
    check(deployment_mode in ('baremetal','loadbalancer','k8s','cloud','unknown'));
  alter table endpoints add column lb_vip text;

  alter table request_logs add column server_id text;
  alter table request_logs add column deployment_mode text;
  alter table request_logs add column ttfb_ms real;
  alter table request_logs add column itl_mean_ms real;
  alter table request_logs add column itl_p50_ms real;
  alter table request_logs add column itl_p95_ms real;
  alter table request_logs add column itl_max_ms real;
  alter table request_logs add column chunk_count integer;
  alter table request_logs add column client_dns_ms real;
  alter table request_logs add column client_connect_ms real;
  alter table request_logs add column client_ttfb_ms real;
  alter table request_logs add column client_total_ms real;
  alter table request_logs add column client_speed_bps real;
  alter table request_logs add column timing_source text;

  create index if not exists idx_logs_server_created on request_logs(server_id, created_at);

  create table experience_hourly (
    bucket text not null,
    tenant_id text not null,
    user_id text not null,
    business_id text not null,
    model_id text not null,
    server_id text not null default '',
    deployment_mode text not null default 'unknown',
    requests integer not null default 0,
    successes integer not null default 0,
    failures integer not null default 0,
    cancelled integer not null default 0,
    ttft_sum real not null default 0,
    ttft_count integer not null default 0,
    ttfb_sum real not null default 0,
    ttfb_count integer not null default 0,
    itl_sum real not null default 0,
    itl_count integer not null default 0,
    e2e_sum real not null default 0,
    e2e_count integer not null default 0,
    client_ttfb_sum real not null default 0,
    client_ttfb_count integer not null default 0,
    ttft_hist text not null default '[]',
    itl_hist text not null default '[]',
    primary key (bucket, tenant_id, user_id, business_id, model_id, server_id)
  );
  create index if not exists idx_experience_bucket on experience_hourly(bucket);

  create table engine_snapshots (
    id integer primary key autoincrement,
    endpoint_id text not null,
    server_id text,
    captured_at text not null,
    ttft_p50_ms real,
    ttft_p95_ms real,
    itl_p50_ms real,
    itl_p95_ms real,
    running integer,
    waiting integer,
    kv_cache_pct real,
    prefill_active integer,
    decode_active integer,
    raw text
  );
  create index if not exists idx_engine_endpoint_time on engine_snapshots(endpoint_id, captured_at);
  `,
  // v5 —— API Key 生命周期治理：暂停 / 删除 / 按密钥查用量
  `
  alter table api_keys add column paused_at text;
  alter table api_keys add column pause_reason text;
  alter table api_keys add column deleted_at text;
  create index if not exists idx_logs_key_created on request_logs(api_key_id, created_at);
  `,
  // v6 —— 出站补投游标：本地库既是流水存放处，也是主库不可达时的缓冲
  `
  create table if not exists sink_cursors (
    sink_id text primary key,
    cursor integer not null default 0,
    updated_at text not null
  );
  `,
  // v7 —— 密钥有效期按"日期"存储：比较网关当天日期即可，避免时区/时刻误差
  `
  alter table api_keys add column expires_on text;
  update api_keys set expires_on = substr(expires_at, 1, 10)
    where expires_at is not null and expires_on is null;
  `,
  // v8 —— 应急密钥（Break-glass）：告警联系人、事件、投递明细与集群选主租约
  //
  // 应急通道必须能在"业务进程已经挂掉"时仍然工作，所以这些表不依赖任何内存状态：
  //   emergency_contacts  收件人（平台管理员 + 策略指定关键用户），支持 CSV 批量导入
  //   emergency_events    一次应急触发的完整生命周期（pending → sent/partial/failed → acked）
  //   emergency_deliveries 每个收件人每一跳的投递结果，用于排障与合规审计
  //   emergency_leases    集群里"哪台机器负责发信"的租约，避免多节点重复发信
  `
  create table if not exists emergency_contacts (
    id text primary key,
    name text not null,
    email text not null,
    role text not null default 'key_user'
      check(role in ('admin','key_user','oncall')),
    tenant_id text,
    user_id text,
    business_id text,
    enabled integer not null default 1,
    note text,
    source text not null default 'manual',
    created_at text not null,
    updated_at text not null
  );
  create unique index if not exists idx_emergency_contacts_email on emergency_contacts(lower(email));
  create index if not exists idx_emergency_contacts_role on emergency_contacts(role, enabled);

  create table if not exists emergency_events (
    id text primary key,
    kind text not null,
    severity text not null default 'critical',
    status text not null default 'pending'
      check(status in ('pending','delegated','sending','sent','partial','failed','suppressed','acked','network_unavailable')),
    trigger_source text not null default 'manual',
    dedupe_key text,
    summary text,
    detail text,
    recipients integer not null default 0,
    delivered integer not null default 0,
    failed integer not null default 0,
    transport text,
    owner text,
    started_at text not null,
    finished_at text,
    acked_at text,
    acked_by text,
    extra text
  );
  create index if not exists idx_emergency_events_started on emergency_events(started_at);
  create index if not exists idx_emergency_events_status on emergency_events(status, started_at);
  create index if not exists idx_emergency_events_dedupe on emergency_events(dedupe_key, started_at);

  create table if not exists emergency_deliveries (
    id integer primary key autoincrement,
    event_id text not null,
    contact_id text,
    recipient text not null,
    role text,
    transport text not null,
    status text not null,
    attempts integer not null default 0,
    http_status integer,
    provider_id text,
    error text,
    created_at text not null,
    updated_at text not null
  );
  create index if not exists idx_emergency_deliveries_event on emergency_deliveries(event_id);

  create table if not exists emergency_leases (
    name text primary key,
    owner text not null,
    epoch integer not null default 0,
    network_ok integer not null default 0,
    expires_at text not null,
    updated_at text not null
  );
  `,
  // v9 —— 调测沙盒：场景运行记录 + API Key 调测授权
  //
  // 调测请求是"真实的上游调用"，但不是业务流水：它不进 request_logs / 聚合表，
  // 否则一次压测式调测就能污染成功率与分位时延。运行记录独立成表，按保留期清理。
  //   debug_runs   一次调测的入参、结果、耗时轨迹与性能指标（JSON 文本）
  //   api_keys.debug_enabled  允许"授权用户"用自己的 Key 走调测接口（默认关闭）
  `
  alter table api_keys add column debug_enabled integer not null default 0;
  create index if not exists idx_keys_debug on api_keys(debug_enabled);

  create table if not exists debug_runs (
    id text primary key,
    scenario_id text not null,
    scenario_title text,
    scenario_group text,
    status text not null default 'success',
    actor text,
    actor_role text,
    actor_scope text,
    via text,
    tenant_id text,
    user_id text,
    business_id text,
    api_key_id text,
    model_id text,
    actual_model_id text,
    endpoint_id text,
    server_id text,
    stream integer not null default 0,
    protocol text,
    upstream_protocol text,
    params text,
    output text,
    trace text,
    perf text,
    error_code text,
    error_message text,
    ttft_ms real,
    ttfb_ms real,
    latency_ms real,
    input_tokens integer,
    output_tokens integer,
    created_at text not null,
    finished_at text,
    data_source text not null default 'debug'
  );
  create index if not exists idx_debug_runs_created on debug_runs(created_at);
  create index if not exists idx_debug_runs_scenario on debug_runs(scenario_id, created_at);
  create index if not exists idx_debug_runs_tenant on debug_runs(tenant_id, created_at);
  `,
];

function currentVersion(db) {
  const row = db.prepare('pragma user_version').get();
  return Number(row?.user_version || 0);
}

function migrate(db) {
  const version = currentVersion(db);
  if (version >= MIGRATIONS.length) return version;
  for (let v = version; v < MIGRATIONS.length; v += 1) {
    const sql = MIGRATIONS[v];
    db.exec('begin');
    try {
      db.exec(sql);
      db.exec(`pragma user_version = ${v + 1}`);
      db.exec('commit');
      log.info('数据库迁移完成', { version: v + 1 });
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
  }
  return MIGRATIONS.length;
}

/**
 * 打开数据库并完成迁移。
 * @param {{path: string, journalMode?: string, busyTimeoutMs?: number}} options
 */
export function openDatabase({ file, journalMode = 'WAL', busyTimeoutMs = 5000 }) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('pragma foreign_keys = on');
    db.exec(`pragma busy_timeout = ${Number(busyTimeoutMs) || 5000}`);
    db.exec('pragma synchronous = normal');
    if (journalMode === 'WAL') db.exec('pragma journal_mode = wal');
    db.exec('pragma temp_store = memory');
    // 本地库同时充当主库不可达时的缓冲：给 WAL 一个硬上限，积压再大也不会把磁盘吃满
    db.exec('pragma journal_size_limit = 67108864');
    migrate(db);
  } catch (e) {
    log.error('数据库初始化失败', { file, error: e.message });
    throw e;
  }
  return db;
}

/** 在事务中执行；异常自动回滚 */
export function withTransaction(db, fn) {
  db.exec('begin immediate');
  try {
    const result = fn();
    db.exec('commit');
    return result;
  } catch (e) {
    try {
      db.exec('rollback');
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export function closeDatabase(db) {
  try {
    db.exec('pragma optimize');
  } catch {
    /* ignore */
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }
}

export const SCHEMA_VERSION = MIGRATIONS.length;
