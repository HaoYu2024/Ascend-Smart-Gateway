/**
 * 管理端 REST API（看板与运维脚本共用）。
 * 所有写操作都会写入 audit_logs，便于后续合规审计。
 */
import { existsSync, statSync } from 'node:fs';
import {
  GatewayError,
  dayBucket,
  isoFromDate,
  isoNow,
  resolveWindow,
  toCsv,
} from '../util.mjs';
import {
  readJson,
  readOptionalJson,
  requireAdminActor,
  sendError,
  sendJson,
  sendText,
} from './common.mjs';
import { normalizeId, normalizeLimit, normalizeOffset } from '../guard.mjs';
import { log } from '../log.mjs';
import { flattenExperienceDetail } from '../data/queries.mjs';
import { handleEmergencyRoutes } from './emergency.mjs';
import { handleDebugRoutes } from './debug.mjs';
import { importKeyConfigs } from './key-import.mjs';

const APP_VERSION = '0.14.0';
const startedAt = Date.now();

/** 租户管理者（tenant 作用域令牌）的路由白名单：只允许本租户的密钥治理与只读身份查询 */
const TENANT_ADMIN_ROUTES = [
  { re: /^\/whoami$/, methods: ['GET'] },
  { re: /^\/keys$/, methods: ['GET', 'POST'] },
  { re: /^\/keys\/import$/, methods: ['POST'] },
  { re: /^\/keys\/[^/]+$/, methods: ['GET', 'DELETE'] },
  { re: /^\/keys\/[^/]+\/(usage|pause|resume|revoke)$/, methods: ['GET', 'POST'] },
  { re: /^\/tenants$/, methods: ['GET'] },
  { re: /^\/users$/, methods: ['GET'] },
  { re: /^\/businesses$/, methods: ['GET'] },
];

function assertTenantAdminRoute(sub, method) {
  const hit = TENANT_ADMIN_ROUTES.find((route) => route.re.test(sub));
  if (!hit || !hit.methods.includes(method)) {
    throw new GatewayError(
      'admin_scope_denied',
      '当前是租户管理者令牌：仅可管理本租户的 API Key，平台级配置需要平台管理员',
      403,
    );
  }
}

/** 列表页统一的空用量结构，避免前端处理 undefined */
function emptyKeyUsage() {
  return {
    requests: 0,
    successes: 0,
    failures: 0,
    cancelled: 0,
    successRate: null,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    lastSeenAt: null,
    avgLatencyMs: null,
  };
}

function sumKeyUsage(list) {
  const totals = emptyKeyUsage();
  for (const usage of list) {
    totals.requests += usage.requests;
    totals.successes += usage.successes;
    totals.failures += usage.failures;
    totals.cancelled += usage.cancelled;
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.cachedTokens += usage.cachedTokens;
    totals.totalTokens += usage.totalTokens;
    if (usage.lastSeenAt && (!totals.lastSeenAt || usage.lastSeenAt > totals.lastSeenAt)) {
      totals.lastSeenAt = usage.lastSeenAt;
    }
  }
  totals.successRate = totals.requests > 0 ? totals.successes / totals.requests : null;
  return totals;
}

export async function handleAdminRoutes(ctx, req, res, url) {
  const prefix = `${ctx.config.server.adminPath}/api`;
  if (!url.pathname.startsWith(prefix)) return false;
  const sub = url.pathname.slice(prefix.length) || '/';
  /**
   * 调测沙盒 /debug/*：既接受管理令牌，也接受被授权调测的 API Key。
   * 因为鉴权口径与其它管理接口不同，这里先分流，由 debug 模块自己解析 actor。
   */
  if (sub === '/debug' || sub.startsWith('/debug/')) {
    try {
      await handleDebugRoutes(ctx, req, res, url, sub);
    } catch (e) {
      sendError(res, e, 'openai');
    }
    return true;
  }
  let actor = null;
  try {
    actor = requireAdminActor(ctx.config, req);
    await dispatch(ctx, req, res, url, sub, actor);
    return true;
  } catch (e) {
    sendError(res, e, 'openai');
    return true;
  }
}

async function dispatch(ctx, req, res, url, sub, actor) {
  const { store, config, registry, metering } = ctx;
  const method = req.method || 'GET';
  const q = url.searchParams;
  const adminPath = config.server.adminPath;
  const tenantScope = actor.scope === 'tenant' ? actor.tenantId : null;
  if (tenantScope) assertTenantAdminRoute(sub, method);
  const assertKeyTenant = (key) => {
    if (tenantScope && key && key.tenantId !== tenantScope) {
      throw new GatewayError('admin_scope_denied', '该密钥不属于当前租户，租户管理者无权操作', 403);
    }
  };
  const dashboardWindow = (fallback) => {
    const sampleTime = config.profile === 'local' && q.get('sample') === '1' ? store.latestSampleTime() : null;
    return resolveWindow(q.get('window'), fallback, sampleTime ? Date.parse(sampleTime) : Date.now());
  };
  /**
   * 数据源：`?source=<id>` 选数据源；`?source=raw|aggregate` 是 V0.13 的旧写法
   * （体验数据的取数方式），这里兼容成 mode，避免老调用方 400。
   */
  const requestedSource = q.get('source');
  const knownSourceIds = new Set(ctx.sources.list().map((item) => item.id));
  const legacyMode = requestedSource === 'raw' || requestedSource === 'aggregate' ? requestedSource : null;
  const sourceId = requestedSource && !legacyMode ? requestedSource : undefined;
  const experienceMode = q.get('mode') || legacyMode || undefined;
  /**
   * 时间窗口：优先用显式的 from/to（远端数据源会带过来，避免两端时钟不一致），
   * 否则按 window 标签解析。`sample=1` 时以演示数据的最新时间为基准。
   */
  const range = (fallback) => {
    const fromRaw = q.get('from');
    const toRaw = q.get('to');
    if (fromRaw && toRaw) {
      const fromMs = Date.parse(fromRaw);
      const toMs = Date.parse(toRaw);
      if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs) {
        return {
          from: isoFromDate(fromMs),
          to: isoFromDate(toMs),
          spanMs: toMs - fromMs,
          label: q.get('window') || 'custom',
        };
      }
      throw new GatewayError('invalid_window', 'from/to 必须是合法的 ISO 时间且 to 晚于 from', 400);
    }
    return dashboardWindow(fallback);
  };
  const audit = (action, targetType, targetId, detail) => {
    try {
      store.appendAudit({ actor: actor.name, action, targetType, targetId, detail, clientIp: req.socket?.remoteAddress || null });
    } catch (e) {
      log.warn('审计写入失败', { error: e.message });
    }
  };

  /* ------------------------------ 应急密钥（Break-glass） ------------------------------ */
  // 独立文件维护：应急通道涉及密钥材料与集群选主，放在 admin.mjs 里会继续膨胀
  if (sub === '/emergency' || sub.startsWith('/emergency/')) {
    await handleEmergencyRoutes(ctx, req, res, url, sub, actor, audit);
    return;
  }

  /* ------------------------------ 会话 ------------------------------ */
  if (sub === '/whoami' && method === 'GET') {
    const tenant = tenantScope ? store.getTenant(tenantScope) : null;
    sendJson(res, 200, {
      ok: true,
      profile: config.profile,
      version: APP_VERSION,
      adminPath,
      serverTime: isoNow(),
      publicUrl: config.server.publicUrl,
      role: actor.role,
      scope: actor.scope,
      tenantId: tenantScope,
      tenantName: tenant ? tenant.name : null,
      canManageAllTenants: actor.scope === 'platform',
      clock: store.clock(),
    });
    return;
  }

  /* ------------------------------ 总览 ------------------------------ */
  if (sub === '/overview' && method === 'GET') {
    const win = range('24h');
    const result = await ctx.sources.call('overview', { source: sourceId, win, filters: pickFilters(q) });
    sendJson(res, 200, {
      profile: config.profile,
      ...result.data,
      dataSourceInfo: result.dataSource,
      dataState: result.dataState,
    });
    return;
  }

  /* ------------------------------ 用量分析 ------------------------------ */
  if (sub === '/usage' && method === 'GET') {
    const win = range('7d');
    const filters = pickFilters(q);
    // 只统计某类状态（例如只看失败请求的 Token），与请求流水的筛选语义一致
    if (q.get('status')) filters.status = q.get('status');
    const result = await ctx.sources.call('usage', {
      source: sourceId,
      win,
      filters,
      groupBy: q.get('group_by') || 'business',
      // bucket 是时间粒度（5m / 1h / 1d / auto）；path 是取数路径（logs / aggregate）；
      // sort 决定分组 Top N 按什么指标截断（tokens / requests）
      bucket: q.get('bucket') || undefined,
      path: q.get('path') || undefined,
      sortBy: q.get('sort') || undefined,
      limit: normalizeLimit(q.get('limit'), { fallback: 20, max: 200 }),
    });
    sendJson(res, 200, {
      ...result.data,
      dataSourceInfo: result.dataSource,
      dataState: result.dataState,
    });
    return;
  }

  /* ------------------------------ 请求流水 ------------------------------ */
  if (sub === '/requests' && method === 'GET') {
    const filters = pickFilters(q);
    if (q.get('status')) filters.status = q.get('status');
    if (q.get('stream')) filters.stream = q.get('stream');
    if (q.get('search')) filters.search = q.get('search');
    if (q.get('data_source')) filters.dataSource = q.get('data_source');
    const win = range('24h');
    filters.from = win.from;
    filters.to = win.to;
    const limit = normalizeLimit(q.get('limit'), { fallback: 50, max: 200 });
    const offset = normalizeOffset(q.get('offset'));
    const result = await ctx.sources.call('requests', {
      source: sourceId,
      win,
      filters,
      limit,
      offset,
    });
    sendJson(res, 200, {
      ...result.data,
      dataSourceInfo: result.dataSource,
      dataState: result.dataState,
    });
    return;
  }

  const requestDetail = /^\/requests\/([^/]+)$/.exec(sub);
  if (requestDetail && method === 'GET') {
    const row = store.getRequestLog(decodeURIComponent(requestDetail[1]));
    if (!row) throw new GatewayError('not_found', '流水不存在', 404);
    sendJson(res, 200, row);
    return;
  }

  /* ------------------------------ 导出 ------------------------------ */
  if (sub === '/export' && method === 'GET') {
    const kind = q.get('kind') || 'requests';
    const format = (q.get('format') || 'csv').toLowerCase();
    const win = dashboardWindow('7d');
    const filters = { ...pickFilters(q), from: win.from, to: win.to };
    let rows;
    let filename;
    if (kind === 'usage') {
      const groupBy = q.get('group_by') || 'business';
      rows = store.usageBreakdown({ from: win.from, to: win.to, groupBy, limit: 1000, ...filters });
      filename = `usage-${groupBy}-${dayBucket(isoNow())}`;
    } else if (kind === 'experience') {
      const groupBy = q.get('group_by') || 'server';
      rows = store.experienceBreakdown({
        from: win.from, to: win.to, groupBy, source: experienceMode || 'raw', limit: 1000, ...filters,
      });
      filename = `experience-${groupBy}-${dayBucket(isoNow())}`;
    } else if (kind === 'experience-detail') {
      const detail = store.experienceDetail({
        from: win.from,
        to: win.to,
        bucket: q.get('bucket') || 'hour',
        dimensions: String(q.get('dimensions') || 'model,service,server,business').split(',').map((s) => s.trim()),
        limit: 100,
        ...filters,
      });
      rows = flattenExperienceDetail(detail);
      filename = `experience-detail-${dayBucket(isoNow())}`;
    } else {
      rows = store.listRequestLogs(filters, { limit: 50_000, offset: 0 });
      filename = `requests-${dayBucket(isoNow())}`;
    }
    audit('export', kind, filename, { format, rows: rows.length, window: win.label });
    if (format === 'json') {
      sendJson(res, 200, { exportedAt: isoNow(), kind, window: win, rows }, {
        'content-disposition': `attachment; filename="${filename}.json"`,
      });
      return;
    }
    const csv = toCsv(rows);
    sendText(res, 200, csv, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}.csv"`,
    });
    return;
  }

  /* ------------------------------ 模型 ------------------------------ */
  if (sub === '/models' && method === 'GET') {
    sendJson(res, 200, { models: store.listModels(), services: store.listServices() });
    return;
  }
  if (sub === '/models' && method === 'POST') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const model = applyModelPayload(store, body, { mode: 'create' });
    audit('model.create', 'model', model.id, body);
    sendJson(res, 201, model);
    return;
  }
  const modelRoute = /^\/models\/([^/]+)$/.exec(sub);
  if (modelRoute && method === 'PATCH') {
    const id = decodeURIComponent(modelRoute[1]);
    if (!store.getModel(id)) throw new GatewayError('model_not_found', `模型不存在: ${id}`, 404);
    const body = await readJson(req, config.server.bodyLimitBytes);
    const model = applyModelPayload(store, { ...body, id }, { mode: 'update' });
    audit('model.update', 'model', id, body);
    sendJson(res, 200, model);
    return;
  }
  if (modelRoute && method === 'DELETE') {
    const id = decodeURIComponent(modelRoute[1]);
    store.deleteModel(id);
    audit('model.delete', 'model', id, null);
    sendJson(res, 200, { ok: true });
    return;
  }
  const modelTest = /^\/models\/([^/]+)\/test$/.exec(sub);
  if (modelTest && method === 'POST') {
    const id = decodeURIComponent(modelTest[1]);
    const model = store.getModel(id);
    if (!model) throw new GatewayError('model_not_found', `模型不存在: ${id}`, 404);
    const results = [];
    for (const endpoint of model.endpoints) results.push(await registry.probeEndpoint(endpoint.id));
    audit('model.test', 'model', id, results);
    sendJson(res, 200, { modelId: id, results });
    return;
  }

  /* ------------------------------ 端点 ------------------------------ */
  if (sub === '/endpoints' && method === 'POST') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const endpoint = store.createEndpoint(endpointPayload(body));
    audit('endpoint.create', 'endpoint', endpoint.id, { modelId: endpoint.modelId, baseUrl: endpoint.baseUrl });
    sendJson(res, 201, endpoint);
    return;
  }
  const endpointRoute = /^\/endpoints\/([^/]+)$/.exec(sub);
  if (endpointRoute && method === 'PATCH') {
    const id = decodeURIComponent(endpointRoute[1]);
    if (!store.getEndpoint(id)) throw new GatewayError('endpoint_not_found', `端点不存在: ${id}`, 404);
    const body = await readJson(req, config.server.bodyLimitBytes);
    const endpoint = store.updateEndpoint(id, endpointPayload(body));
    audit('endpoint.update', 'endpoint', id, body);
    sendJson(res, 200, endpoint);
    return;
  }
  if (endpointRoute && method === 'DELETE') {
    const id = decodeURIComponent(endpointRoute[1]);
    store.deleteEndpoint(id);
    audit('endpoint.delete', 'endpoint', id, null);
    sendJson(res, 200, { ok: true });
    return;
  }

  /* ------------------------------ 服务 ------------------------------ */
  if (sub === '/services' && method === 'POST') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const service = store.createService(servicePayload(body));
    audit('service.create', 'service', service.id, body);
    sendJson(res, 201, service);
    return;
  }
  const serviceRoute = /^\/services\/([^/]+)$/.exec(sub);
  if (serviceRoute && method === 'PATCH') {
    const id = decodeURIComponent(serviceRoute[1]);
    if (!store.getService(id)) throw new GatewayError('service_not_found', `服务不存在: ${id}`, 404);
    const body = await readJson(req, config.server.bodyLimitBytes);
    const service = store.updateService(id, servicePayload(body));
    audit('service.update', 'service', id, body);
    sendJson(res, 200, service);
    return;
  }
  if (serviceRoute && method === 'DELETE') {
    const id = decodeURIComponent(serviceRoute[1]);
    store.deleteService(id);
    audit('service.delete', 'service', id, null);
    sendJson(res, 200, { ok: true });
    return;
  }

  /* ------------------------------ 服务器（裸金属 / 虚拟机 / K8s / 云） ------------------------------ */
  if (sub === '/servers' && method === 'GET') {
    sendJson(res, 200, { servers: store.listServers() });
    return;
  }
  if (sub === '/servers' && method === 'POST') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const server = store.createServer(serverPayload(body));
    audit('server.create', 'server', server.id, body);
    sendJson(res, 201, server);
    return;
  }
  const serverRoute = /^\/servers\/([^/]+)$/.exec(sub);
  if (serverRoute && method === 'PATCH') {
    const id = decodeURIComponent(serverRoute[1]);
    if (!store.getServer(id)) throw new GatewayError('server_not_found', `服务器不存在: ${id}`, 404);
    const body = await readJson(req, config.server.bodyLimitBytes);
    const server = store.updateServer(id, serverPayload(body));
    audit('server.update', 'server', id, body);
    sendJson(res, 200, server);
    return;
  }
  if (serverRoute && method === 'DELETE') {
    const id = decodeURIComponent(serverRoute[1]);
    store.deleteServer(id);
    audit('server.delete', 'server', id, null);
    sendJson(res, 200, { ok: true });
    return;
  }

  /* ------------------------------ 体验（按维度） ------------------------------ */
  if (sub === '/experience' && method === 'GET') {
    const win = range('24h');
    const result = await ctx.sources.call('experience', {
      source: sourceId,
      win,
      filters: pickFilters(q),
      groupBy: q.get('group_by') || 'server',
      experienceSource: experienceMode,
      limit: normalizeLimit(q.get('limit'), { fallback: 50, max: 200 }),
    });
    sendJson(res, 200, {
      ...result.data,
      dataSourceInfo: result.dataSource,
      dataState: result.dataState,
    });
    return;
  }

  /* --------------------- 体验细颗粒度（用户 × 时间段 × 服务 / 模型） --------------------- */
  if (sub === '/experience/detail' && method === 'GET') {
    const win = range('24h');
    const result = await ctx.sources.call('experienceDetail', {
      source: sourceId,
      win,
      filters: pickFilters(q),
      dimensions: String(q.get('dimensions') || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
      bucket: q.get('bucket') || undefined,
      limit: normalizeLimit(q.get('limit'), { fallback: 20, max: 100 }),
    });
    sendJson(res, 200, {
      ...result.data,
      dataSourceInfo: result.dataSource,
      dataState: result.dataState,
    });
    return;
  }

  /* ------------------------------ 数据源 ------------------------------ */
  if (sub === '/data/sources' && method === 'GET') {
    const items = ctx.sources.list();
    if (q.get('probe') === '1') {
      const probed = await Promise.all(
        items.map(async (item) => ({ ...item, probe: await ctx.sources.probe(item.id) })),
      );
      sendJson(res, 200, { defaultId: ctx.sources.defaultId, sources: probed });
      return;
    }
    sendJson(res, 200, { defaultId: ctx.sources.defaultId, sources: items });
    return;
  }
  const dataProbeRoute = /^\/data\/sources\/([^/]+)\/probe$/.exec(sub);
  if (dataProbeRoute && (method === 'POST' || method === 'GET')) {
    const dataSourceId = decodeURIComponent(dataProbeRoute[1]);
    const probe = await ctx.sources.probe(dataSourceId);
    sendJson(res, 200, { id: dataSourceId, ...probe });
    return;
  }
  if (sub === '/data/options' && method === 'GET') {
    const options = await ctx.sources.options(sourceId);
    sendJson(res, 200, options);
    return;
  }

  /* ------------------------------ 租户 / 用户 / 业务 ------------------------------ */
  if (sub === '/tenants' && method === 'GET') {
    const tenants = store.listTenants()
      .filter((t) => !tenantScope || t.id === tenantScope)
      .map((t) => ({
        ...t,
        users: store.listUsers({ tenantId: t.id }).length,
        businesses: store.listBusinesses({ tenantId: t.id }).length,
        keys: store.listApiKeys({ tenantId: t.id, status: 'active', limit: null }).length,
        keysPaused: store.listApiKeys({ tenantId: t.id, status: 'paused', limit: null }).length,
      }));
    sendJson(res, 200, { tenants });
    return;
  }
  if (sub === '/tenants' && method === 'POST') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const tenant = store.createTenant(tenantPayload(body));
    audit('tenant.create', 'tenant', tenant.id, body);
    sendJson(res, 201, tenant);
    return;
  }
  const tenantRoute = /^\/tenants\/([^/]+)$/.exec(sub);
  if (tenantRoute && method === 'PATCH') {
    const id = decodeURIComponent(tenantRoute[1]);
    const body = await readJson(req, config.server.bodyLimitBytes);
    const tenant = store.updateTenant(id, tenantPayload(body));
    audit('tenant.update', 'tenant', id, body);
    sendJson(res, 200, tenant);
    return;
  }

  if (sub === '/users' && method === 'GET') {
    sendJson(res, 200, { users: store.listUsers({ tenantId: tenantScope || q.get('tenant_id') || undefined }) });
    return;
  }
  if (sub === '/users' && method === 'POST') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const user = store.createUser(userPayload(body, tenantScope));
    audit('user.create', 'user', user.id, body);
    sendJson(res, 201, user);
    return;
  }
  const userRoute = /^\/users\/([^/]+)$/.exec(sub);
  if (userRoute && method === 'PATCH') {
    const id = decodeURIComponent(userRoute[1]);
    const body = await readJson(req, config.server.bodyLimitBytes);
    const user = store.updateUser(id, userPayload(body, tenantScope));
    audit('user.update', 'user', id, body);
    sendJson(res, 200, user);
    return;
  }

  if (sub === '/businesses' && method === 'GET') {
    sendJson(res, 200, { businesses: store.listBusinesses({ tenantId: tenantScope || q.get('tenant_id') || undefined }) });
    return;
  }
  if (sub === '/businesses' && method === 'POST') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const business = store.createBusiness(businessPayload(body, tenantScope));
    audit('business.create', 'business', business.id, body);
    sendJson(res, 201, business);
    return;
  }
  const businessRoute = /^\/businesses\/([^/]+)$/.exec(sub);
  if (businessRoute && method === 'PATCH') {
    const id = decodeURIComponent(businessRoute[1]);
    const body = await readJson(req, config.server.bodyLimitBytes);
    const business = store.updateBusiness(id, businessPayload(body, tenantScope));
    audit('business.update', 'business', id, body);
    sendJson(res, 200, business);
    return;
  }

  /* ------------------------------ API Key ------------------------------ */
  if (sub === '/keys/import' && method === 'POST') {
    const { csv } = await readJson(req, Math.min(config.server.bodyLimitBytes, 256 * 1024));
    const keys = importKeyConfigs(store, csv, actor, req.socket?.remoteAddress || null);
    sendJson(res, 201, { keys });
    return;
  }
  if (sub === '/keys' && method === 'GET') {
    const win = dashboardWindow('7d');
    const includeDeleted = ['1', 'true', 'yes'].includes(String(q.get('include_deleted') || '').toLowerCase());
    const statusFilter = q.get('status') || '';
    const scopeFilter = q.get('scope') || '';
    const userIdFilter = q.get('user_id') || '';
    const businessIdFilter = q.get('business_id') || '';
    const search = String(q.get('q') || q.get('search') || '').trim().toLowerCase();
    const base = store.listApiKeys({
      tenantId: tenantScope || q.get('tenant_id') || undefined,
      includeDeleted: true,
      limit: null,
    });
    const usageById = store.keyUsage({ from: win.from, to: win.to, keyIds: base.map((key) => key.id) });
    const decorate = (key) => ({
      ...key,
      usage: usageById.get(key.id) || emptyKeyUsage(),
      usageWindow: { from: win.from, to: win.to, label: win.label },
    });
    const all = base.map(decorate);
    const keys = all.filter((key) => {
      if (statusFilter === 'expiring') {
        // 自定义筛选：活跃且 7 天内到期（含今天）
        if (!(key.status === 'active' && !key.expired && key.remainingDays !== null && key.remainingDays <= 7)) return false;
      } else if (statusFilter === 'expired') {
        if (!(key.status === 'active' && key.expired)) return false;
      } else if (statusFilter) {
        if (key.status !== statusFilter) return false;
      } else if (!includeDeleted && key.status === 'deleted') {
        return false;
      }
      if (scopeFilter && key.scope !== scopeFilter) return false;
      if (userIdFilter && key.userId !== userIdFilter) return false;
      if (businessIdFilter && key.businessId !== businessIdFilter) return false;
      if (search) {
        const haystack = [
          key.id, key.label, key.maskedKey,
          key.tenantId, key.tenantName, key.userId, key.userName, key.businessId, key.businessName,
        ].filter(Boolean).join(' ').toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      return true;
    });
    const totals = sumKeyUsage(all.map((key) => key.usage));
    const countBy = (predicate) => all.filter(predicate).length;
    const clock = store.clock();
    // 平台视角下额外给出"全平台密钥数"，避免「租户与密钥」按租户过滤时与治理页数字对不上
    const platformTotal = tenantScope ? null : store.listApiKeys({ limit: null }).length;
    const visibleTotal = all.filter((key) => key.status !== 'deleted').length;
    sendJson(res, 200, {
      window: { from: win.from, to: win.to, label: win.label, bucket: win.spanMs <= 2 * 86_400_000 ? 'hour' : 'day' },
      clock,
      summary: {
        platformTotal,
        total: visibleTotal,
        active: countBy((key) => key.status === 'active' && !key.expired),
        paused: countBy((key) => key.status === 'paused'),
        revoked: countBy((key) => key.status === 'revoked'),
        deleted: countBy((key) => key.status === 'deleted'),
        expired: countBy((key) => key.status === 'active' && key.expired),
        expiringSoon: countBy((key) => key.status === 'active' && !key.expired && key.remainingDays !== null && key.remainingDays <= 7),
        requests: totals.requests,
        successes: totals.successes,
        failures: totals.failures,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        totalTokens: totals.totalTokens,
        successRate: totals.successRate,
        lastSeenAt: totals.lastSeenAt,
      },
      scope: { tenantId: tenantScope, tenantManager: Boolean(tenantScope) },
      total: keys.length,
      keys,
    });
    return;
  }
  if (sub === '/key-policy' && method === 'PATCH') {
    const { kind, id, enabled } = await readJson(req, config.server.bodyLimitBytes);
    store.setKeyPolicy(kind, id, enabled);
    audit('key.policy', kind, id, { enabled });
    sendJson(res, 200, { kind, id, enabled });
    return;
  }
  if (sub === '/keys' && method === 'POST') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const scope = body.scope || 'project';
    if (tenantScope && !['project', 'invite'].includes(scope)) {
      throw new GatewayError('admin_scope_denied', '租户管理者只能签发项目密钥或自助邀请码', 403);
    }
    const created = store.createApiKey({
      scope,
      tenantId: tenantScope || body.tenantId || body.tenant_id,
      userId: body.userId || body.user_id,
      businessId: body.businessId || body.business_id,
      label: body.label || null,
      expiresAt: body.expiresAt || body.expires_at || null,
      expiresOn: body.expiresOn || body.expires_on || null,
      validForDays: body.validForDays ?? body.valid_for_days ?? null,
    });
    audit('key.create', 'api_key', created.id, { businessId: created.businessId, scope: created.scope, label: created.label, expiresOn: created.expiresOn });
    sendJson(res, 201, {
      ...created,
      apiKey: created.plaintext,
      warning: created.scope === 'invite'
        ? '邀请码仅显示一次，24 小时内有效且只能使用一次；请发给申请人，由其在本网关 /apply/ 页面自助换取密钥。'
        : created.expiresOn
          ? `明文密钥仅在此响应中出现一次，请立即保存；有效日期 ${created.expiresOn}（到期日当天仍可用，次日 00:00 起失效）。`
          : '明文密钥仅在此响应中出现一次，请立即保存；该密钥永久有效。',
      ...(created.scope === 'invite'
        ? {
            applyUrl: `${config.server.publicUrl}/apply/`,
            expiresAt: created.expiresAt,
          }
        : {}),
    });
    return;
  }

  const keyRoute = /^\/keys\/([^/]+)$/.exec(sub);
  if (keyRoute && method === 'GET') {
    const key = store.getApiKey(decodeURIComponent(keyRoute[1]));
    if (!key) throw new GatewayError('key_not_found', `API Key 不存在: ${keyRoute[1]}`, 404);
    assertKeyTenant(key);
    sendJson(res, 200, key);
    return;
  }
  if (keyRoute && method === 'DELETE') {
    const id = decodeURIComponent(keyRoute[1]);
    const key = store.getApiKey(id);
    if (!key) throw new GatewayError('key_not_found', `API Key 不存在: ${id}`, 404);
    assertKeyTenant(key);
    const purge = ['1', 'true', 'yes'].includes(String(q.get('purge') || '').toLowerCase());
    const result = store.deleteApiKey(id, { purge });
    audit('key.delete', 'api_key', id, {
      purge: result.purged,
      maskedKey: key.maskedKey,
      label: key.label,
      requestCount: key.requestCount,
      previousStatus: key.status,
    });
    sendJson(res, 200, { ok: true, purged: result.purged, key: result.key });
    return;
  }

  const keyAction = /^\/keys\/([^/]+)\/(usage|pause|resume|revoke)$/.exec(sub);
  if (keyAction) {
    const id = decodeURIComponent(keyAction[1]);
    const action = keyAction[2];
    const key = store.getApiKey(id);
    if (!key) throw new GatewayError('key_not_found', `API Key 不存在: ${id}`, 404);
    assertKeyTenant(key);

    if (action === 'usage' && method === 'GET') {
      const win = dashboardWindow('7d');
      const bucket = q.get('bucket') === 'day' || q.get('bucket') === 'hour'
        ? q.get('bucket')
        : (win.spanMs <= 2 * 86_400_000 ? 'hour' : 'day');
      const lifetime = store.keyUsage({ keyIds: [key.id] }).get(key.id) || emptyKeyUsage();
      const windowUsage = store.keyUsage({ from: win.from, to: win.to, keyIds: [key.id] }).get(key.id) || emptyKeyUsage();
      const recentFilters = { apiKeyId: key.id, from: win.from, to: win.to };
      sendJson(res, 200, {
        key,
        window: { from: win.from, to: win.to, label: win.label, bucket },
        clock: store.clock(),
        lifetime,
        usage: windowUsage,
        series: store.keyUsageSeries({ keyId: key.id, from: win.from, to: win.to, bucket }),
        models: store.keyUsageBreakdown({ keyId: key.id, from: win.from, to: win.to, groupBy: 'model', limit: 8 }),
        statuses: store.keyUsageBreakdown({ keyId: key.id, from: win.from, to: win.to, groupBy: 'status', limit: 12 }),
        endpoints: store.keyUsageBreakdown({ keyId: key.id, from: win.from, to: win.to, groupBy: 'endpoint', limit: 8 }),
        recentTotal: store.countRequestLogs(recentFilters),
        recent: store.listRequestLogs(recentFilters, { limit: 12, offset: 0 }),
      });
      return;
    }

    if (action === 'pause' && method === 'POST') {
      const body = await readOptionalJson(req, config.server.bodyLimitBytes);
      const updated = store.pauseApiKey(id, { reason: body.reason || body.pauseReason || null });
      audit('key.pause', 'api_key', id, { reason: updated.pauseReason, previousStatus: key.status });
      sendJson(res, 200, updated);
      return;
    }
    if (action === 'resume' && method === 'POST') {
      const updated = store.resumeApiKey(id);
      audit('key.resume', 'api_key', id, { previousPausedAt: key.pausedAt, previousReason: key.pauseReason });
      sendJson(res, 200, updated);
      return;
    }
    if (action === 'revoke' && method === 'POST') {
      const updated = store.revokeApiKey(id);
      audit('key.revoke', 'api_key', id, { previousStatus: key.status });
      sendJson(res, 200, updated);
      return;
    }
    throw new GatewayError('method_not_allowed', `不支持的方法: ${method}`, 405);
  }

  /* ------------------------------ SLA ------------------------------ */
  if (sub === '/sla' && method === 'GET') {
    const win = dashboardWindow('24h');
    sendJson(res, 200, {
      policies: store.listSlaPolicies(),
      evaluation: store.evaluateSla({ from: win.from, to: win.to }),
      window: { from: win.from, to: win.to, label: win.label },
    });
    return;
  }
  if (sub === '/sla' && method === 'POST') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const policy = store.upsertSlaPolicy({
      scopeType: body.scopeType || body.scope_type || 'global',
      scopeId: body.scopeId || body.scope_id || '*',
      name: body.name || 'SLA',
      targetSuccessRate: body.targetSuccessRate ?? body.target_success_rate,
      targetTtftP95Ms: body.targetTtftP95Ms ?? body.target_ttft_p95_ms,
      targetTpotP95Ms: body.targetTpotP95Ms ?? body.target_tpot_p95_ms,
      enabled: body.enabled !== false,
    });
    audit('sla.upsert', 'sla', policy.id, body);
    sendJson(res, 201, policy);
    return;
  }
  const slaRoute = /^\/sla\/([^/]+)$/.exec(sub);
  if (slaRoute && method === 'DELETE') {
    const id = decodeURIComponent(slaRoute[1]);
    store.deleteSlaPolicy(id);
    audit('sla.delete', 'sla', id, null);
    sendJson(res, 200, { ok: true });
    return;
  }

  /* ------------------------------ 审计 ------------------------------ */
  if (sub === '/audit' && method === 'GET') {
    sendJson(res, 200, {
      rows: store.listAudit({ limit: normalizeLimit(q.get('limit'), { fallback: 100, max: 500 }), offset: normalizeOffset(q.get('offset')) }),
    });
    return;
  }

  /* ------------------------------ 系统状态 ------------------------------ */
  if (sub === '/status' && method === 'GET') {
    const models = store.listModels();
    const endpoints = store.listEndpoints();
    const dbSize = safeFileSize(config.storage.path);
    const metrics = store.latestMetrics({ sinceMinutes: 15 });
    sendJson(res, 200, {
      profile: config.profile,
      version: APP_VERSION,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      serverTime: isoNow(),
      storage: {
        driver: 'sqlite',
        path: config.storage.path,
        sizeBytes: dbSize,
        wal: config.storage.journalMode,
        storeContent: config.storage.storeContent,
        logRetentionDays: config.storage.logRetentionDays,
      },
      metering: {
        injectStreamUsage: config.metering.injectStreamUsage,
        estimateTokens: config.metering.estimateTokens,
        queue: metering ? metering.stats : null,
      },
      upstream: {
        timeoutMs: config.upstream.timeoutMs,
        userAgent: config.upstream.userAgent,
        sessionHeader: config.upstream.sessionHeader,
      },
      observability: {
        engineMetrics: config.observability.engineMetrics,
        npuExporter: config.observability.npuExporter,
        samples: metrics.length,
      },
      models: models.map((m) => ({
        id: m.id, backendModel: m.backendModel, enabled: m.enabled, protocol: m.protocol,
        endpoints: m.endpoints.map((e) => ({ id: e.id, protocol: e.protocol, health: e.health, lastError: e.lastError, lastCheckedAt: e.lastCheckedAt, enabled: e.enabled })),
      })),
      endpoints: endpoints.length,
      counts: store.entityCounts(),
      onboarding: onboardingChecklist(store, config),
    });
    return;
  }
  if (sub === '/scrape' && method === 'POST') {
    const result = ctx.monitor ? await ctx.monitor.scrapeNow() : { enabled: false };
    audit('observability.scrape', 'system', 'metrics', result);
    sendJson(res, 200, result);
    return;
  }

  /* ------------------------------ 设置 ------------------------------ */
  if (sub === '/settings' && method === 'GET') {
    sendJson(res, 200, {
      settings: store.allSettings(),
      clock: store.clock(),
      config: {
        profile: config.profile,
        server: { host: config.server.host, port: config.server.port, publicUrl: config.server.publicUrl, adminPath: config.server.adminPath },
        storage: { driver: config.storage.driver, path: config.storage.path, storeContent: config.storage.storeContent, logRetentionDays: config.storage.logRetentionDays },
        metering: config.metering,
        aggregation: config.aggregation,
        debug: config.debug,
        observability: config.observability,
        upstream: { timeoutMs: config.upstream.timeoutMs, userAgent: config.upstream.userAgent, sessionHeader: config.upstream.sessionHeader },
        warnings: config.warnings,
        configFile: config.configFile,
      },
    });
    return;
  }
  if (sub === '/settings' && method === 'PATCH') {
    const body = await readJson(req, config.server.bodyLimitBytes);
    const allowed = new Set(['onboarding.completed', 'dashboard.notice', 'retention.note']);
    const applied = {};
    for (const [key, value] of Object.entries(body)) {
      if (key === 'clock.offset_minutes') {
        // 时钟偏差修正：±366 天，按分钟存储；用来抵消服务器时钟误差或离线校时不可用的问题
        const minutes = Number(value);
        if (!Number.isInteger(minutes) || Math.abs(minutes) > 527_040) {
          throw new GatewayError('invalid_clock_offset', '时钟偏差需为 -527040 到 527040 之间的整数（分钟，±366 天）', 400);
        }
        store.setSetting('clock.offset_minutes', String(minutes));
        applied.clockOffsetMinutes = minutes;
        continue;
      }
      if (!allowed.has(key)) continue;
      store.setSetting(key, value);
      applied[key] = value;
    }
    if (Object.keys(applied).length === 0) {
      throw new GatewayError('invalid_request', '没有可更新的设置项', 400);
    }
    audit('settings.update', 'settings', 'global', applied);
    sendJson(res, 200, { ok: true, applied, settings: store.allSettings(), clock: store.clock() });
    return;
  }

  if (sub === '/onboarding' && method === 'GET') {
    sendJson(res, 200, { checklist: onboardingChecklist(store, config) });
    return;
  }

  throw new GatewayError('not_found', `未知的管理接口: ${sub}`, 404);
}

/* ------------------------------------------------------------------ */

function pickFilters(q) {
  return {
    tenantId: q.get('tenant_id') || q.get('tenant') || undefined,
    userId: q.get('user_id') || q.get('user') || undefined,
    businessId: q.get('business_id') || q.get('business') || undefined,
    modelId: q.get('model_id') || q.get('model') || undefined,
    serviceId: q.get('service_id') || q.get('service') || undefined,
    serverId: q.get('server_id') || q.get('server') || undefined,
    endpointId: q.get('endpoint_id') || q.get('endpoint') || undefined,
  };
}

/**
 * 请求体 → 仓储层参数。
 *
 * 全部字段逐一映射，不做 `...body` 透传：透传会把前端多带的字段（health、createdAt、
 * requestCount…）一起塞进写库路径，既让"哪些字段可写"不可审计，也容易把展示字段
 * 写成业务字段。这里只挑出白名单内的键，其余一律丢弃。
 *
 * 约定的空值语义：
 *   * 键存在   → 采用该值（null 表示显式清空）
 *   * 键不存在 → 交给仓储层合并（PATCH 只改传了的字段）
 */
function endpointPayload(body = {}) {
  const payload = {};
  const assign = (key, value) => {
    if (value !== undefined) payload[key] = value;
  };
  if (body.id) payload.id = body.id;
  assign('modelId', body.modelId ?? body.model_id);
  assign('baseUrl', body.baseUrl ?? body.base_url);
  assign('protocol', body.protocol);
  assign('apiKey', body.apiKey ?? body.api_key);
  assign('apiKeyEnv', body.apiKeyEnv ?? body.api_key_env);
  assign('weight', body.weight);
  assign('metricsEndpoint', body.metricsEndpoint ?? body.metrics_endpoint);
  assign('serverId', body.serverId ?? body.server_id);
  assign('deploymentMode', body.deploymentMode ?? body.deployment_mode);
  assign('lbVip', body.lbVip ?? body.lb_vip);
  assign('engine', body.engine);
  assign('hardware', body.hardware);
  assign('enabled', body.enabled);
  if (body.clearApiKey === true) payload.apiKeyClear = true;
  return payload;
}

function servicePayload(body = {}) {
  const payload = {};
  const assign = (key, value) => {
    if (value !== undefined) payload[key] = value;
  };
  if (body.id) payload.id = body.id;
  assign('tenantId', body.tenantId ?? body.tenant_id);
  assign('name', body.name);
  assign('baseUrl', body.baseUrl ?? body.base_url);
  assign('protocol', body.protocol);
  assign('apiKey', body.apiKey ?? body.api_key);
  assign('allowPaths', body.allowPaths ?? body.allow_paths);
  assign('enabled', body.enabled);
  return payload;
}

function serverPayload(body = {}) {
  const payload = {};
  const assign = (key, value) => {
    if (value !== undefined) payload[key] = value;
  };
  if (body.id) payload.id = body.id;
  assign('name', body.name);
  assign('kind', body.kind);
  assign('host', body.host);
  assign('region', body.region);
  assign('zone', body.zone);
  assign('npuModel', body.npuModel ?? body.npu_model);
  assign('npuCount', body.npuCount ?? body.npu_count);
  assign('note', body.note);
  return payload;
}

function tenantPayload(body = {}) {
  const payload = {};
  const assign = (key, value) => {
    if (value !== undefined) payload[key] = value;
  };
  if (body.id) payload.id = body.id;
  assign('name', body.name);
  assign('contact', body.contact);
  assign('note', body.note);
  assign('status', body.status);
  return payload;
}

function userPayload(body = {}, tenantScope = null) {
  const payload = {};
  const assign = (key, value) => {
    if (value !== undefined) payload[key] = value;
  };
  if (body.id) payload.id = body.id;
  // 租户管理者只能在本租户内建人，忽略请求体里的跨租户企图
  assign('tenantId', tenantScope || body.tenantId || body.tenant_id);
  assign('name', body.name);
  assign('role', body.role);
  assign('email', body.email);
  assign('status', body.status);
  return payload;
}

function businessPayload(body = {}, tenantScope = null) {
  const payload = {};
  const assign = (key, value) => {
    if (value !== undefined) payload[key] = value;
  };
  if (body.id) payload.id = body.id;
  assign('tenantId', tenantScope || body.tenantId || body.tenant_id);
  assign('name', body.name);
  assign('ownerUserId', body.ownerUserId ?? body.owner_user_id);
  assign('description', body.description);
  assign('status', body.status);
  return payload;
}

/**
 * 模型 + 端点的一次性写入。
 *   create —— 模型必须不存在（重复 ID → 409）；端点只新建
 *   update —— 模型必须存在；端点带 ID 就更新、不带 ID 就新建
 *
 * 注意 removeEndpointIds 只允许删除本模型下的端点：旧实现里任意模型的 ID
 * 都能借一次模型编辑把别的模型的端点删掉。
 */
function applyModelPayload(store, body, { mode }) {
  const id = normalizeId(body.id, 'model');
  const modelPayload = { id };
  const assign = (key, value) => {
    if (value !== undefined) modelPayload[key] = value;
  };
  assign('tenantId', body.tenantId ?? body.tenant_id);
  assign('backendModel', body.backendModel ?? body.backend_model);
  assign('protocol', body.protocol);
  assign('engine', body.engine);
  assign('hardware', body.hardware);
  assign('description', body.description);
  assign('aliases', Array.isArray(body.aliases) ? body.aliases : undefined);
  assign('enabled', body.enabled);

  const model = mode === 'create' ? store.createModel(modelPayload) : store.updateModel(id, modelPayload);

  for (const endpoint of Array.isArray(body.endpoints) ? body.endpoints : []) {
    const payload = endpointPayload({
      ...endpoint,
      modelId: id,
      protocol: endpoint.protocol || model.protocol,
      engine: endpoint.engine || model.engine || undefined,
      hardware: endpoint.hardware || model.hardware || undefined,
    });
    if (payload.id && mode !== 'create') {
      const existing = store.getEndpoint(payload.id);
      if (existing && existing.modelId !== id) {
        throw new GatewayError(
          'endpoint_conflict',
          `端点 ${payload.id} 属于模型 ${existing.modelId}，不能通过模型 ${id} 修改`,
          409,
        );
      }
      store.updateEndpoint(payload.id, payload);
    } else {
      // 新建：ID 重复会命中主键冲突并返回 409，不会被静默覆盖
      store.createEndpoint(payload);
    }
  }

  for (const endpointId of Array.isArray(body.removeEndpointIds) ? body.removeEndpointIds : []) {
    const existing = store.getEndpoint(endpointId);
    if (existing && existing.modelId === id) store.deleteEndpoint(endpointId);
  }

  return store.getModel(id);
}

function onboardingChecklist(store, config) {
  const counts = store.entityCounts();
  return [
    { key: 'tenant', label: '创建第一个租户', done: counts.tenants > 0, count: counts.tenants, target: '/admin#/tenants' },
    { key: 'user', label: '为租户创建用户或服务账号', done: counts.users > 0, count: counts.users, target: '/admin#/tenants' },
    { key: 'business', label: '登记业务应用（算力归属的最小单元）', done: counts.businesses > 0, count: counts.businesses, target: '/admin#/tenants' },
    { key: 'key', label: '签发三级业务 API Key', done: counts.keys > 0, count: counts.keys, target: '/admin#/keys' },
    { key: 'model', label: '注册对外逻辑模型', done: counts.models > 0, count: counts.models, target: '/admin#/models' },
    { key: 'endpoint', label: '绑定后端推理服务端点', done: counts.endpoints > 0, count: counts.endpoints, target: '/admin#/models' },
    { key: 'traffic', label: '产生第一条真实调用', done: counts.logs > 0, count: counts.logs, target: '/admin#/logs' },
    { key: 'sla', label: '设置业务 SLA 目标', done: store.listSlaPolicies().length > 0, count: store.listSlaPolicies().length, target: '/admin#/sla' },
  ];
}

function safeFileSize(file) {
  try {
    if (!existsSync(file)) return 0;
    return statSync(file).size;
  } catch {
    return 0;
  }
}
