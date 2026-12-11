/**
 * 分析查询（数据面）：把 request_logs / 小时聚合表翻译成前端可直接渲染的结构。
 *
 * 设计要点：
 *   1. 本地 SQLite 数据源与远端（通过端口）数据源共用这一份实现，
 *      因此 `?source=local` 与 `?source=core` 返回的 JSON 结构完全一致；
 *   2. 每个响应都带 `dataState`（ok / empty / unavailable）与 `notes`，
 *      指标级缺失用 `coverage` / `partial` 表达，前端据此渲染"数据拿不到"的说明，
 *      而不是显示 0 或空白；
 *   3. 所有分位都在一次扫描里算完（见 repo.experienceDetail），避免 N 个维度 × M 个指标把数据库打满。
 */
import { GatewayError, isoNow } from '../util.mjs';
import { EXPERIENCE_DIMENSIONS } from '../repo.mjs';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** 窗口跨度决定时间序列的桶粒度 */
export function bucketFor(spanMs, requested) {
  if (requested === 'hour' || requested === '1h') return 'hour';
  if (requested === 'day' || requested === '1d') return 'day';
  return spanMs <= 2 * DAY ? 'hour' : 'day';
}

const BUCKET_UNITS = { m: 60, h: 3600, d: 86_400 };

/**
 * 时间粒度：支持 auto / 1m / 5m / 15m / 30m / 1h / 6h / 1d 等写法。
 * 体验页允许用户自己输入（例如排查 10 分钟级的抖动，用 1h 桶看不出来）。
 */
export function resolveBucket(spanMs, requested) {
  const raw = String(requested || '').trim().toLowerCase();
  if (raw && raw !== 'auto') {
    if (raw === 'hour') return { label: '1h', seconds: 3600 };
    if (raw === 'day') return { label: '1d', seconds: 86_400 };
    const matched = /^(\d+)\s*([mhd])$/.exec(raw);
    if (!matched) {
      throw new GatewayError('invalid_bucket', `时间粒度格式不正确：${requested}（例如 5m / 30m / 1h / 1d）`, 400);
    }
    const amount = Number(matched[1]);
    const seconds = amount * BUCKET_UNITS[matched[2]];
    if (!Number.isFinite(seconds) || seconds < 60) {
      throw new GatewayError('invalid_bucket', '时间粒度最小为 1m', 400);
    }
    if (seconds > 30 * 86_400) {
      throw new GatewayError('invalid_bucket', '时间粒度最大为 30d', 400);
    }
    return { label: `${amount}${matched[2]}`, seconds };
  }
  const span = Number(spanMs) || 0;
  if (span <= 2 * HOUR) return { label: '5m', seconds: 300 };
  if (span <= 12 * HOUR) return { label: '15m', seconds: 900 };
  if (span <= 2 * DAY) return { label: '1h', seconds: 3600 };
  if (span <= 7 * DAY) return { label: '6h', seconds: 21_600 };
  return { label: '1d', seconds: 86_400 };
}

/**
 * 数据状态（前端据此决定渲染表格 / 空态 / "数据不可用"）：
 *   unavailable —— 数据源拿不到数据（远端不可达、鉴权失败、文件缺失…）
 *   empty       —— 数据源正常，但该窗口/该用户确实没有调用
 *   ok          —— 有数据
 * 指标级的"这一列没有样本"用 coverage / partial 表达，不污染整体状态。
 */
export function dataStateFor({ requests, degraded = false } = {}) {
  if (degraded) return 'unavailable';
  return Number(requests) > 0 ? 'ok' : 'empty';
}

/** 有数据但部分指标没有样本（例如非流式请求没有 ITL） */
export function isPartial(metrics = {}) {
  return Object.values(metrics).some((count) => !count);
}

export function buildOverview({ store, win, filters = {} }) {
  const bucket = bucketFor(win.spanMs);
  const kpis = store.overview({ from: win.from, to: win.to, ...filters });
  const series = store.usageSeries({ from: win.from, to: win.to, bucket, ...filters });
  const businesses = store.usageBreakdown({ from: win.from, to: win.to, groupBy: 'business', limit: 8, ...filters });
  const models = store.usageBreakdown({ from: win.from, to: win.to, groupBy: 'model', limit: 12, ...filters });
  const dataSourceRows = store.all(
    'select data_source, count(*) as c from request_logs where created_at >= ? and created_at < ? group by data_source',
    win.from, win.to,
  );
  const dataSource = { live: 0, seed: 0 };
  for (const row of dataSourceRows) dataSource[row.data_source] = row.c;
  return {
    window: { from: win.from, to: win.to, label: win.label, bucket },
    kpis: {
      ...kpis,
      throughputTps: win.spanMs > 0 ? Math.round((kpis.totalTokens / (win.spanMs / 1000)) * 100) / 100 : 0,
    },
    series,
    breakdowns: { businesses, models },
    models: store.modelStatus({ from: win.from, to: win.to }),
    sla: store.evaluateSla({ from: win.from, to: win.to }),
    dataSource,
    counts: store.entityCounts(),
    dataState: dataStateFor({ requests: kpis.requests }),
    generatedAt: isoNow(),
  };
}

/**
 * 用量分析（V0.13.3）：默认直接读 request_logs —— 与「请求流水」「体验分析」同一张表、
 * 同一组过滤条件，因此三个页面的数字天然对得上。
 *
 * 两个取数路径（`path`）：
 *   logs      —— 默认。整窗口精确合计 + 任意粒度曲线 + 多维分组，支持服务/服务器过滤；
 *   aggregate —— 可选。读 usage_hourly / usage_daily（只有小时/天两种粒度、没有分位），
 *                用于窗口很长又只想快速看总量的场景。
 *
 * totals 是**整窗口**的精确聚合，不是"把表格前 N 行加起来"：分组 Top N 会被截断，
 * 用行求和当合计会让"合计 Token"比真实值小，而且成功率也会跟着失真。
 */
export function buildUsage({
  store, win, filters = {}, groupBy = 'business', limit = 20, requestedBucket, path = 'logs', sortBy = 'tokens',
}) {
  const granularity = resolveBucket(win.spanMs, requestedBucket);
  const usedPath = String(path || 'logs').toLowerCase() === 'aggregate' ? 'aggregate' : 'logs';
  const sort = sortBy === 'requests' ? 'requests' : 'tokens';
  const maxRows = Math.min(Math.max(Number(limit) || 20, 1), 200);
  const base = {
    window: {
      from: win.from,
      to: win.to,
      label: win.label,
      bucket: granularity.label,
      bucketSeconds: granularity.seconds,
    },
    groupBy,
    filters,
    path: usedPath,
    sortBy: sort,
    options: buildOptions({ store }),
    generatedAt: isoNow(),
  };

  if (usedPath === 'aggregate') return buildUsageFromAggregate({ store, ...base, win, filters, groupBy, limit: maxRows });
  return buildUsageFromLogs({ store, ...base, win, filters, groupBy, limit: maxRows, sortBy: sort });
}

/** 曲线上限：超过这个点数浏览器画不清也画不动，宁可自动合并粒度并在页面上说明 */
const MAX_SERIES_POINTS = 1500;

/** 秒 → 用户可读的粒度标签（5m / 1h / 6h / 1d） */
function labelForSeconds(seconds) {
  const value = Math.max(60, Math.round(Number(seconds) || 60));
  if (value % 86_400 === 0) return `${value / 86_400}d`;
  if (value % 3600 === 0) return `${value / 3600}h`;
  if (value % 60 === 0) return `${value / 60}m`;
  return `${value}s`;
}

function buildUsageFromLogs({ store, win, filters, groupBy, limit, sortBy = 'tokens', window: windowInfo, ...rest }) {
  const notes = [];
  let window = windowInfo;
  let report = store.usageReport({
    from: win.from,
    to: win.to,
    groupBy,
    bucketSeconds: window.bucketSeconds,
    limit,
    sortBy,
    includePercentiles: true,
    ...filters,
  });
  /**
   * 粒度过细时自动合并：14d × 1m 会规划出两万个点，前端既画不清也拖慢交互。
   * 这里按"计划点数 = 跨度 / 步长"（而不是"实际有数据的桶数"）判断 ——
   * 稀疏数据虽然只画几个点，但用户请求的粒度意味着后续数据一密就会爆掉。
   */
  const spanMs = Number(win.spanMs) || (Date.parse(win.to) - Date.parse(win.from));
  const plannedPoints = spanMs > 0 ? Math.ceil(spanMs / 1000 / window.bucketSeconds) : 0;
  if (plannedPoints > MAX_SERIES_POINTS) {
    const coarser = Math.max(60, Math.ceil((spanMs / 1000 / MAX_SERIES_POINTS) / 60) * 60);
    const requested = window.bucketSeconds;
    if (coarser > requested) {
      report = store.usageReport({
        from: win.from,
        to: win.to,
        groupBy,
        bucketSeconds: coarser,
        limit,
        sortBy,
        includePercentiles: true,
        ...filters,
      });
      window = { ...window, bucket: labelForSeconds(coarser), bucketSeconds: coarser };
      notes.push(`请求粒度 ${labelForSeconds(requested)} 会画出约 ${plannedPoints} 个点，已自动合并为 ${labelForSeconds(coarser)}（上限 ${MAX_SERIES_POINTS} 点）`);
    }
  }
  const totals = {
    ...report.totals,
    // 旧字段：前端/脚本历史上用 totals.tokens
    tokens: report.totals.totalTokens,
    throughputTps: win.spanMs > 0
      ? Math.round((report.totals.totalTokens / (win.spanMs / 1000)) * 100) / 100
      : 0,
  };

  if (totals.requests > 0 && report.coverage.ttft === 0) {
    notes.push('窗口内没有 TTFT 样本（非流式调用，或历史流水未采集该字段）');
  }
  if (totals.requests > 0 && report.coverage.tokens === 0) {
    notes.push('窗口内没有 Token 计量（上游未返回 usage，且未开启估算）');
  }
  const rowRequests = report.rows.reduce((sum, row) => sum + (row.requests || 0), 0);
  if (report.rows.length > 0 && rowRequests < totals.requests) {
    notes.push(`表格只列出 Token 消耗最高的 ${report.rows.length} 个分组；上方 KPI 与合计是整窗口精确值`);
  }
  if (report.series.length > 0 && report.rows.length === 0) {
    notes.push('时间曲线有数据但分组为空：流水的维度字段缺失（例如业务/模型未登记），请检查网关写入路径');
  }

  return {
    ...rest,
    window,
    groupBy,
    filters,
    path: 'logs',
    sortBy,
    rows: report.rows,
    series: report.series,
    totals,
    coverage: report.coverage,
    buckets: report.buckets,
    notes,
    partial: report.coverage.ttft === 0 || report.coverage.tokens === 0,
    dataState: dataStateFor({ requests: totals.requests }),
  };
}

/**
 * 聚合表路径（显式 `path=aggregate`）。
 * 聚合表没有分位与分钟级粒度，返回的分位字段是 `null`/0，前端显示"无样本"而不是 0。
 */
function buildUsageFromAggregate({ store, win, filters, groupBy, limit, sortBy = 'tokens', window: windowInfo, ...rest }) {
  const bucket = windowInfo.bucketSeconds >= 86_400 ? 'day' : 'hour';
  const rawRows = store.usageBreakdown({ from: win.from, to: win.to, groupBy, limit, ...filters });
  // 聚合表路径的排序只影响"这批 Top N 内部"的顺序（Top N 本身由 SQL 按请求数截断）
  const rows = sortBy === 'requests'
    ? [...rawRows].sort((a, b) => (b.requests || 0) - (a.requests || 0))
    : [...rawRows].sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0));
  const series = store.usageSeries({ from: win.from, to: win.to, bucket, fallbackToRaw: false, ...filters });
  const totals = {
    requests: 0,
    successes: 0,
    failures: 0,
    cancelled: 0,
    successRate: null,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    tokens: 0,
    costUsd: 0,
    avgTtftMs: null,
    avgLatencyMs: null,
    avgTokensPerRequest: null,
    ttft: { p50: null, p95: null, n: 0 },
    latency: { p50: null, p95: null, n: 0 },
    throughputTps: 0,
  };
  let ttftWeighted = 0;
  let ttftWeight = 0;
  for (const row of series) {
    totals.requests += row.requests || 0;
    totals.successes += row.successes || 0;
    totals.failures += row.failures || 0;
    totals.cancelled += row.cancelled || 0;
    totals.inputTokens += row.inputTokens || 0;
    totals.outputTokens += row.outputTokens || 0;
    totals.cachedTokens += row.cachedTokens || 0;
    if (row.avgTtftMs !== null && row.avgTtftMs !== undefined && row.requests) {
      ttftWeighted += row.avgTtftMs * row.requests;
      ttftWeight += row.requests;
    }
  }
  totals.totalTokens = totals.inputTokens + totals.outputTokens;
  totals.tokens = totals.totalTokens;
  totals.successRate = totals.requests ? Math.round((totals.successes / totals.requests) * 10000) / 10000 : null;
  totals.avgTtftMs = ttftWeight ? Math.round((ttftWeighted / ttftWeight) * 100) / 100 : null;
  totals.avgTokensPerRequest = totals.requests
    ? Math.round((totals.totalTokens / totals.requests) * 100) / 100
    : null;
  totals.throughputTps = win.spanMs > 0
    ? Math.round((totals.totalTokens / (win.spanMs / 1000)) * 100) / 100
    : 0;

  return {
    ...rest,
    window: { ...windowInfo, storageBucket: bucket },
    groupBy,
    filters,
    path: 'aggregate',
    sortBy,
    rows,
    series,
    totals,
    coverage: { requests: totals.requests, ttft: 0, latency: 0, tokens: totals.totalTokens > 0 ? totals.requests : 0 },
    buckets: series.length,
    notes: [
      '当前读取小时/天聚合表：只有小时级粒度、没有分位；需要分钟级曲线或 P95 请切回原始流水',
      '聚合表按整小时/整天对齐，窗口起止不在整点上时会多算或少算边界那一小段；对账请用原始流水',
    ],
    partial: true,
    dataState: dataStateFor({ requests: totals.requests }),
  };
}


export function buildRequests({ store, win, filters = {}, limit = 50, offset = 0 }) {
  const total = store.countRequestLogs(filters);
  const rows = store.listRequestLogs(filters, { limit, offset });
  return {
    window: { from: win.from, to: win.to, label: win.label },
    total,
    limit,
    offset,
    rows,
    dataState: total > 0 ? 'ok' : 'empty',
    generatedAt: isoNow(),
  };
}

/** 筛选下拉框的候选值（跟随数据源，远端数据源返回它自己的实体） */
export function buildOptions({ store }) {
  return {
    tenants: store.listTenants().map((t) => ({ id: t.id, name: t.name })),
    users: store.listUsers().map((u) => ({ id: u.id, name: u.name, tenantId: u.tenantId })),
    businesses: store.listBusinesses().map((b) => ({ id: b.id, name: b.name, tenantId: b.tenantId })),
    models: store.listModels().map((m) => ({ id: m.id, name: m.id, engine: m.engine || null })),
    services: store.listServices().map((s) => ({ id: s.id, name: s.name || s.id })),
    servers: store.listServers().map((s) => ({ id: s.id, name: s.name, kind: s.kind })),
    generatedAt: isoNow(),
  };
}

export function buildExperience({ store, win, filters = {}, groupBy = 'server', source, limit = 50 }) {
  const resolvedSource = source || (win.spanMs > 7 * DAY ? 'aggregate' : 'raw');
  const rows = store.experienceBreakdown({
    from: win.from,
    to: win.to,
    groupBy,
    source: resolvedSource,
    limit: Math.min(Math.max(Number(limit) || 50, 1), 200),
    ...filters,
  });
  const totals = rows.reduce(
    (acc, row) => {
      acc.requests += row.requests || 0;
      acc.successes += row.successes || 0;
      acc.failures += row.failures || 0;
      return acc;
    },
    { requests: 0, successes: 0, failures: 0 },
  );
  const coverage = {
    ttft: rows.reduce((sum, row) => sum + (row.ttft?.n || 0), 0),
    ttfb: rows.reduce((sum, row) => sum + (row.ttfb?.n || 0), 0),
    itl: rows.reduce((sum, row) => sum + (row.itl?.n || 0), 0),
    e2e: rows.reduce((sum, row) => sum + (row.e2e?.n || 0), 0),
    clientTtfb: rows.reduce((sum, row) => sum + (row.clientTtfb?.n || 0), 0),
  };
  const notes = [];
  if (totals.requests > 0) {
    if (!coverage.itl) notes.push('窗口内没有流式响应，ITL 无样本（仅非流式调用）');
    if (!coverage.ttfb) notes.push('上游响应头计时缺失，TTFB 无样本（多为历史流水或代理未透传）');
    if (!coverage.clientTtfb) notes.push('客户端时延无样本：需要 curl/SDK 上报 x-timing-* 请求头');
  }
  return {
    window: { from: win.from, to: win.to, label: win.label },
    groupBy,
    source: resolvedSource,
    rows,
    totals,
    coverage,
    servers: store.listServers(),
    options: buildOptions({ store }),
    notes,
    partial: isPartial(coverage),
    dataState: dataStateFor({ requests: totals.requests }),
    generatedAt: isoNow(),
  };
}

/**
 * 细颗粒度体验明细：一个用户 / 业务 / 服务 / 模型在窗口内的整体表现 + 分桶曲线 + 多维度拆解。
 * 任意维度都能为空，调用方据此渲染"该维度无数据"。
 */
export function buildExperienceDetail({
  store, win, filters = {}, dimensions, bucket, limit = 20, groupBy = 'model',
}) {
  const dimensionsWanted = (Array.isArray(dimensions) && dimensions.length > 0
    ? dimensions
    : ['model', 'service', 'server', 'business']
  ).filter((dimension) => EXPERIENCE_DIMENSIONS.includes(dimension));

  const granularity = resolveBucket(win.spanMs, bucket);
  const detail = store.experienceDetail({
    from: win.from,
    to: win.to,
    bucket: granularity.label,
    bucketSeconds: granularity.seconds,
    dimensions: dimensionsWanted,
    limit: Math.min(Math.max(Number(limit) || 20, 1), 100),
    ...filters,
  });

  const notes = [];
  const coverage = detail.coverage;
  if (detail.summary.requests > 0) {
    if (!coverage.itl) notes.push('窗口内没有流式响应，ITL 无样本');
    if (!coverage.ttfb) notes.push('上游响应头计时缺失，TTFB 无样本');
    if (!coverage.clientTtfb) notes.push('客户端时延无样本：需要 curl/SDK 上报 x-timing-*');
  }
  return {
    window: {
      from: win.from,
      to: win.to,
      label: win.label,
      bucket: detail.bucket,
      bucketSeconds: detail.bucketSeconds,
    },
    filters,
    groupBy,
    summary: detail.summary,
    series: detail.series,
    breakdowns: detail.breakdowns,
    coverage,
    options: buildOptions({ store }),
    notes,
    partial: isPartial(coverage),
    dataState: dataStateFor({ requests: detail.summary.requests }),
    generatedAt: isoNow(),
  };
}

/** 导出用：把体验明细压成 CSV 友好的扁平行 */
export function flattenExperienceDetail(detail) {
  const rows = [];
  for (const [dimension, list] of Object.entries(detail.breakdowns || {})) {
    for (const row of list) {
      rows.push({
        dimension,
        key: row.key,
        name: row.name,
        requests: row.requests,
        success_rate: row.successRate,
        ttft_p50_ms: row.ttft?.p50 ?? '',
        ttft_p95_ms: row.ttft?.p95 ?? '',
        ttft_samples: row.ttft?.n ?? 0,
        itl_p95_ms: row.itl?.p95 ?? '',
        itl_samples: row.itl?.n ?? 0,
        e2e_p95_ms: row.e2e?.p95 ?? '',
        ttfb_p95_ms: row.ttfb?.p95 ?? '',
        client_ttfb_p95_ms: row.clientTtfb?.p95 ?? '',
        output_tokens: row.outputTokens ?? 0,
      });
    }
  }
  return rows;
}
