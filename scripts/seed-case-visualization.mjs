#!/usr/bin/env node
/** Add deterministic chart and sandbox fixtures to the tracked case database. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { loadEnvFiles } from '../src/env.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'data', 'cases', 'case.db');
loadEnvFiles({ rootDir: root, profile: 'local' });
const config = loadConfig({ rootDir: root, profile: 'local' });
const db = openDatabase({ file, journalMode: 'WAL', busyTimeoutMs: 5000 });
const store = new Store(db, config);

const servers = store.listServers();
const models = store.listModels();
const tenants = store.listTenants();
const users = store.listUsers();
const businesses = store.listBusinesses();
const endpoints = models.flatMap((model) => model.endpoints.map((endpoint) => ({ ...endpoint, modelId: model.id })));
if (!servers.length || !models.length || !tenants.length || !users.length || !businesses.length || !endpoints.length) {
  throw new Error('案例库缺少基础维度。请先用本地演示数据初始化案例库。');
}
function fixtureKey(tenantId, userId, businessId) {
  return store.get(`select id from api_keys where tenant_id = ? and user_id = ? and business_id = ?
    and scope = 'project' and status = 'active' order by id limit 1`, tenantId, userId, businessId)?.id ?? null;
}
function reconcileSampleCounters() {
  // 老案例的种子生成器没有设置初始计数。只补尚未记过数、仅有关联样例流水的密钥。
  store.run(`update api_keys set (request_count, last_used_at) = (select count(*), max(created_at)
    from request_logs where api_key_id = api_keys.id) where request_count = 0 and last_used_at is null
    and exists (select 1 from request_logs where api_key_id = api_keys.id and data_source = 'seed')
    and not exists (select 1 from request_logs where api_key_id = api_keys.id and data_source <> 'seed')`);
  store.setSetting('case.visualization.identities.v1', new Date().toISOString());
}
if (store.getSetting('case.visualization.seed.v2')) {
  if (!store.getSetting('case.visualization.identities.v1')) {
    store.transaction(() => {
      const runs = store.all(`select id, tenant_id, user_id, business_id from debug_runs
        where data_source = 'case-synthetic' and via = 'case-fixture'`);
      for (const run of runs) {
        store.run('update debug_runs set api_key_id = ? where id = ?',
          fixtureKey(run.tenant_id, run.user_id, run.business_id), run.id);
      }
      reconcileSampleCounters();
    });
  }
  console.log('案例库合成数据已就绪。');
  closeDatabase(db);
  process.exit(0);
}

const now = Date.now();
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
let metricInserted = 0;
let engineInserted = 0;
let runsInserted = 0;

store.transaction(() => {
  const metrics = [
    ['requests_running', '请求并发', (i, point) => Math.max(0, Math.round(14 + 12 * Math.sin(point / 4) + i * 3))],
    ['queue_size', '调度队列长度', (i, point) => Math.max(0, Math.round(5 + 9 * Math.cos(point / 5) + i * 2))],
    ['time_to_first_token_seconds', '首 token 延迟', (i, point) => Math.max(0.03, 0.25 + i * 0.08 + 0.18 * Math.sin(point / 6))],
    ['gpu_cache_usage_perc', 'KV Cache 使用率', (i, point) => Math.min(0.94, 0.42 + i * 0.08 + 0.13 * Math.sin(point / 8))],
    ['num_requests_running', '运行请求数', (i, point) => Math.max(0, Math.round(8 + 10 * Math.sin(point / 5) + i * 2))],
  ];
  for (let point = 0; point < 48; point += 1) {
    const capturedAt = iso(now - (47 - point) * 30 * 60_000);
    for (let serverIndex = 0; serverIndex < servers.length; serverIndex += 1) {
      const server = servers[serverIndex];
      for (const [metric, label, valueAt] of metrics) {
        store.insertMetricSample({
          source: 'case-synthetic',
          targetId: server.id,
          metric,
          value: Number(valueAt(serverIndex, point).toFixed(4)),
          labels: { server_id: server.id, server_name: server.name, region: server.region || '未知', fixture: true },
          capturedAt,
        });
        metricInserted += 1;
      }
    }
    for (let endpointIndex = 0; endpointIndex < endpoints.length; endpointIndex += 1) {
      const endpoint = endpoints[endpointIndex];
      const server = servers.find((item) => item.id === endpoint.serverId) || servers[endpointIndex % servers.length];
      const wave = Math.sin((point + endpointIndex * 3) / 6);
      store.insertEngineSnapshot({
        endpointId: endpoint.id,
        serverId: server.id,
        capturedAt,
        ttftP50Ms: Math.round(120 + endpointIndex * 35 + wave * 55),
        ttftP95Ms: Math.round(360 + endpointIndex * 90 + Math.abs(wave) * 210),
        itlP50Ms: Number((9 + endpointIndex * 1.3 + Math.abs(wave) * 4).toFixed(2)),
        itlP95Ms: Number((24 + endpointIndex * 3.5 + Math.abs(wave) * 11).toFixed(2)),
        running: Math.max(0, Math.round(4 + endpointIndex * 2 + wave * 8)),
        waiting: Math.max(0, Math.round(1 + Math.abs(wave) * 5)),
        kvCachePct: Number(Math.min(96, 34 + endpointIndex * 7 + Math.abs(wave) * 18).toFixed(2)),
        prefillActive: Math.max(0, Math.round(2 + endpointIndex + wave * 3)),
        decodeActive: Math.max(0, Math.round(3 + endpointIndex * 2 + wave * 4)),
        raw: JSON.stringify({ fixture: true, endpoint: endpoint.id }),
      });
      engineInserted += 1;
    }
  }

  const scenarioSet = [
    ['chat', '对话', '对话'], ['route-preview', '模型路由预览', '路由'],
    ['batch', '批量推理', '批处理'], ['endpoint-probe', '端点探测', '探测'],
    ['protocol-convert', '协议转换', '协议'], ['service-probe', '服务探测', '探测'],
  ];
  const statuses = ['success', 'success', 'success', 'error', 'timeout'];
  for (let i = 0; i < 72; i += 1) {
    const [scenarioId, scenarioTitle, scenarioGroup] = scenarioSet[i % scenarioSet.length];
    const tenant = tenants[i % tenants.length];
    const tenantUsers = users.filter((item) => item.tenantId === tenant.id);
    const tenantBusinesses = businesses.filter((item) => item.tenantId === tenant.id);
    const user = tenantUsers[Math.floor(i / tenants.length) % tenantUsers.length];
    const business = tenantBusinesses[Math.floor(i / tenants.length) % tenantBusinesses.length];
    const model = models[i % models.length];
    const endpoint = endpoints.find((item) => item.modelId === model.id) || endpoints[i % endpoints.length];
    const server = servers.find((item) => item.id === endpoint.serverId) || servers[i % servers.length];
    const status = i % 11 === 0 ? statuses[(i + 3) % statuses.length] : 'success';
    const latencyMs = Math.round(180 + ((i * 137) % 4200));
    const createdAt = iso(now - ((71 - i) * 4 + (i % 3)) * 60 * 60_000);
    store.insertDebugRun({
      id: `case-viz-run-${String(i + 1).padStart(3, '0')}`,
      scenarioId, scenarioTitle, scenarioGroup, status,
      actor: user.id, actorRole: 'admin', actorScope: 'platform', via: 'case-fixture',
      tenantId: tenant.id, userId: user.id, businessId: business.id,
      apiKeyId: fixtureKey(tenant.id, user.id, business.id),
      modelId: model.id, actualModelId: model.backendModel,
      endpointId: endpoint.id, serverId: server.id, stream: i % 2 === 0,
      protocol: model.protocol, upstreamProtocol: endpoint.protocol,
      params: { temperature: 0.2 + (i % 5) * 0.1, max_tokens: 256 + (i % 8) * 128, fixture: true },
      output: { text: `案例库模拟结果 ${i + 1}`, fixture: true },
      trace: [{ step: 'route', ms: 3 + (i % 9) }, { step: 'upstream', ms: latencyMs - 3 }],
      perf: { ttftMs: Math.round(latencyMs * 0.32), latencyMs, inputTokens: 200 + i * 7, outputTokens: 30 + i * 3 },
      errorCode: status === 'success' ? null : status === 'timeout' ? 'upstream_timeout' : 'upstream_error',
      errorMessage: status === 'success' ? null : '案例库合成故障记录',
      ttftMs: Math.round(latencyMs * 0.32), ttfbMs: Math.round(latencyMs * 0.24), latencyMs,
      inputTokens: 200 + i * 7, outputTokens: 30 + i * 3, createdAt, finishedAt: iso(Date.parse(createdAt) + latencyMs),
      dataSource: 'case-synthetic',
    });
    runsInserted += 1;
  }
  store.setSetting('case.visualization.seed.v2', iso(now));
  reconcileSampleCounters();
});

console.log(JSON.stringify({
  database: path.relative(root, file),
  dimensions: { tenants: tenants.length, users: users.length, businesses: businesses.length, models: models.length, endpoints: endpoints.length, servers: servers.length },
  inserted: { metricSamples: metricInserted, engineSnapshots: engineInserted, debugRuns: runsInserted },
}, null, 2));
closeDatabase(db);
