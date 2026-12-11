/**
 * 调测沙盒集成测试。
 *
 * 覆盖四类风险：
 *   1. 鉴权：管理令牌 / 租户管理者 / 被授权 API Key / 未授权 Key / 关闭开关；
 *   2. 身份：跨租户模拟必须被拒绝，同租户可任意选用户与业务；
 *   3. 场景：对话（流式/非流式）、分流预演、Batch 聚合、协议转换、端点与服务探测；
 *   4. 隔离：调测不写业务流水，历史可查/可删，参数与场景校验严格。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { MeteringService } from '../src/metering.mjs';
import { Registry } from '../src/registry.mjs';
import { applyBootstrap } from '../src/bootstrap.mjs';
import { createGatewayServer } from '../src/server.mjs';
import { createSandbox } from '../src/debug/index.mjs';

const ROOT = process.cwd();
const ADMIN = 'debug-admin-token';
const TENANT_ADMIN = 'debug-tenant-admin-token';

let tmpDir;
let stub;
let stubPort;
let gateway;
let gatewayPort;
let db;
let store;
let metering;
let config;
let keyBasic;      // t001，未授权调测
let keyDebug;      // t001，已授权调测
let keyOther;      // t002，已授权调测
const stubState = { chatCalls: 0, modelsCalls: 0, serviceCalls: 0 };

function sseWrite(res, data, event = null) {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function startStub() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://stub');
      const bodyText = await readBody(req);
      const body = bodyText ? JSON.parse(bodyText) : {};

      if (url.pathname === '/openai/models' || url.pathname === '/anthropic/models') {
        stubState.modelsCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [] }));
        return;
      }

      if (url.pathname === '/service/models') {
        stubState.serviceCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-service-model' }] }));
        return;
      }

      if (url.pathname === '/openai/chat/completions') {
        stubState.chatCalls += 1;
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          sseWrite(res, {
            id: 'stub-1', object: 'chat.completion.chunk', created: 1, model: body.model,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
          });
          sseWrite(res, {
            id: 'stub-1', object: 'chat.completion.chunk', created: 1, model: body.model,
            choices: [{ index: 0, delta: { content: 'po' }, finish_reason: null }],
          });
          sseWrite(res, {
            id: 'stub-1', object: 'chat.completion.chunk', created: 1, model: body.model,
            choices: [{ index: 0, delta: { content: 'ng' }, finish_reason: null }],
          });
          sseWrite(res, {
            id: 'stub-1', object: 'chat.completion.chunk', created: 1, model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          });
          sseWrite(res, {
            id: 'stub-1', object: 'chat.completion.chunk', created: 1, model: body.model,
            choices: [], usage: { prompt_tokens: 9, completion_tokens: 2 },
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'stub-1', object: 'chat.completion', created: 1, model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 9, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } },
        }));
        return;
      }

      if (url.pathname === '/anthropic/messages') {
        stubState.chatCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_stub', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn',
          usage: { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 1 },
        }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'stub 404' } }));
    });
    server.listen(0, '127.0.0.1', () => {
      stubPort = server.address().port;
      stub = server;
      resolve();
    });
  });
}

before(async () => {
  await startStub();
  tmpDir = mkdtempSync(path.join(tmpdir(), 'smart-gate-debug-'));

  config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.profile = 'test';
  config.storage.path = path.join(tmpDir, 'gateway.db');
  config.storage.flushIntervalMs = 0;
  config.seed.enabled = false;
  config.security.adminToken = ADMIN;
  config.security.tenantAdmins = [{ token: TENANT_ADMIN, tenantId: 't001', name: '租户管理者' }];
  config.server.testEndpoints = false;
  config.upstream.timeoutMs = 10_000;
  config.debug = {
    ...config.debug,
    enabled: true,
    allowTenantAdmin: true,
    allowAuthorizedKeys: true,
    timeoutMs: 8000,
    maxBatchSize: 4,
    maxConcurrency: 2,
    historyLimit: 100,
    retentionDays: 7,
    storeContent: true,
    affectEndpointHealth: true,
  };
  config.bootstrap.models = [
    {
      id: 'stub-openai', backendModel: 'stub-openai-model', protocol: 'openai',
      engine: 'stub', hardware: 'cpu',
      endpoints: [{ id: 'ep-stub-openai', baseUrl: `http://127.0.0.1:${stubPort}/openai`, protocol: 'openai', apiKey: 'sk-stub', weight: 100 }],
    },
    {
      id: 'stub-anthropic', backendModel: 'stub-anthropic-model', protocol: 'anthropic',
      endpoints: [{ id: 'ep-stub-anthropic', baseUrl: `http://127.0.0.1:${stubPort}/anthropic`, protocol: 'anthropic', apiKey: 'sk-stub', weight: 100 }],
    },
  ];
  config.bootstrap.services = [
    {
      id: 'stub-service', name: '桩服务', baseUrl: `http://127.0.0.1:${stubPort}/service`,
      allowPaths: ['/models'], apiKey: 'sk-stub', enabled: true,
    },
  ];

  db = openDatabase({ file: config.storage.path });
  store = new Store(db, config);
  applyBootstrap(config, store);

  store.upsertTenant({ id: 't001', name: '租户一' });
  store.upsertTenant({ id: 't002', name: '租户二' });
  store.upsertUser({ id: 'u001', tenantId: 't001', name: '用户一', role: 'service' });
  store.upsertUser({ id: 'u002', tenantId: 't001', name: '用户二', role: 'member' });
  store.upsertUser({ id: 'u003', tenantId: 't002', name: '用户三', role: 'service' });
  store.upsertBusiness({ id: 'b001', tenantId: 't001', name: '业务一' });
  store.upsertBusiness({ id: 'b002', tenantId: 't001', name: '业务二' });
  store.upsertBusiness({ id: 'b003', tenantId: 't002', name: '业务三' });

  keyBasic = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '基础' });
  keyDebug = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: '调测', debugEnabled: true });
  keyOther = store.createApiKey({ tenantId: 't002', userId: 'u003', businessId: 'b003', label: '他租户调测', debugEnabled: true });

  metering = new MeteringService({ store, config });
  const registry = new Registry({ store, config });
  const sandbox = createSandbox({ store, config, registry, metering, version: '0.14.0' });
  const ctx = { config, store, metering, registry, sandbox, version: '0.14.0', startedAt: Date.now() };
  gateway = createGatewayServer(ctx);
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  gatewayPort = gateway.address().port;
});

after(() => {
  try {
    metering?.close();
  } catch {
    /* ignore */
  }
  gateway?.close();
  gateway?.closeAllConnections?.();
  stub?.close();
  stub?.closeAllConnections?.();
  try {
    closeDatabase(db);
  } catch {
    /* ignore */
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function call(pathname, { method = 'GET', headers = {}, body } = {}) {
  return fetch(`http://127.0.0.1:${gatewayPort}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const adminHeaders = () => ({ 'x-admin-token': ADMIN });
const run = (body, headers = adminHeaders()) => call('/admin/api/debug/run', { method: 'POST', headers, body });

async function runChatNonStream(overrides = {}) {
  return run({
    scenarioId: 'chat',
    identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
    modelId: 'stub-openai',
    params: { prompt: 'ping', stream: false, maxTokens: 16 },
    ...overrides,
  });
}

/* ----------------------------- 鉴权 ----------------------------- */

test('调测目录：无令牌 401，管理令牌可读', async () => {
  const anonymous = await call('/admin/api/debug/catalog');
  assert.equal(anonymous.status, 401);

  const response = await call('/admin/api/debug/catalog', { headers: adminHeaders() });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.enabled, true);
  assert.ok(body.scenarios.find((item) => item.id === 'chat'));
  assert.ok(body.groups.includes('模型调测'));
  assert.ok(body.options.models.find((item) => item.id === 'stub-openai'));
  assert.equal(body.capabilities.canSimulateAnyTenant, true);
  assert.equal(body.actor.role, 'admin');
  assert.ok(body.defaults.modelId);
});

test('租户管理者：只能看到本租户，跨租户模拟 403', async () => {
  const headers = { 'x-admin-token': TENANT_ADMIN };
  const catalog = await (await call('/admin/api/debug/catalog', { headers })).json();
  assert.equal(catalog.actor.scope, 'tenant');
  assert.deepEqual(catalog.options.tenants.map((tenant) => tenant.id), ['t001']);
  assert.equal(catalog.capabilities.canSimulateAnyTenant, false);

  const crossTenant = await run({
    scenarioId: 'chat',
    identity: { tenantId: 't002', userId: 'u003', businessId: 'b003' },
    modelId: 'stub-openai',
    params: { prompt: 'ping', stream: false },
  }, headers);
  assert.equal(crossTenant.status, 403);
  assert.equal((await crossTenant.json()).error.code, 'debug_scope_denied');

  const own = await run({
    scenarioId: 'chat',
    identity: { tenantId: 't001', userId: 'u002', businessId: 'b002' },
    modelId: 'stub-openai',
    params: { prompt: 'ping', stream: false },
  }, headers);
  assert.equal(own.status, 200);
  const body = await own.json();
  assert.equal(body.run.identity.userId, 'u002');
  assert.equal(body.run.identity.businessId, 'b002');
});

test('授权 API Key：未授权 403，授权后可用且只看本租户', async () => {
  const denied = await call('/admin/api/debug/catalog', {
    headers: { authorization: `Bearer ${keyBasic.plaintext}` },
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, 'debug_not_authorized');

  const allowed = await call('/admin/api/debug/catalog', {
    headers: { authorization: `Bearer ${keyDebug.plaintext}` },
  });
  assert.equal(allowed.status, 200);
  const catalog = await allowed.json();
  assert.equal(catalog.actor.via, 'api_key');
  assert.equal(catalog.actor.tenantId, 't001');
  assert.deepEqual(catalog.options.tenants.map((tenant) => tenant.id), ['t001']);
  assert.equal(catalog.capabilities.canSimulateAnyTenant, false);

  const crossTenant = await call('/admin/api/debug/run', {
    method: 'POST',
    headers: { authorization: `Bearer ${keyOther.plaintext}` },
    body: {
      scenarioId: 'chat',
      identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
      modelId: 'stub-openai',
      params: { prompt: 'ping', stream: false },
    },
  });
  assert.equal(crossTenant.status, 403);
});

test('关闭开关：debug.enabled=false 时全部 503', async () => {
  config.debug.enabled = false;
  try {
    const response = await call('/admin/api/debug/catalog', { headers: adminHeaders() });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'debug_disabled');
  } finally {
    config.debug.enabled = true;
  }
});

/* ----------------------------- 场景执行 ----------------------------- */

test('对话补全（非流式）：返回正文、用量、性能、轨迹，并落调测历史', async () => {
  const beforeLogs = store.countRequestLogs({});
  const response = await runChatNonStream();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.result.output.content, 'pong');
  assert.equal(body.result.output.usage.cachedTokens, 3);
  assert.equal(body.result.perf.usageSource, 'observed');
  assert.equal(body.result.perf.outputTokens, 2);
  assert.ok(body.result.perf.latencyMs >= 0);
  assert.equal(body.result.perf.ttftMs, null, '非流式没有首字时延');
  assert.ok(body.result.trace.length >= 3, '应有 run.start / endpoint.selected / upstream.request 等阶段');
  assert.ok(body.run.id.startsWith('dbg_'));
  assert.equal(body.run.identity.tenantId, 't001');
  assert.equal(body.result.raw.request.headers.authorization.includes('sk-stub'), false, '请求头必须脱敏');

  assert.equal(store.countRequestLogs({}), beforeLogs, '调测不得写入业务流水');

  const detail = await (await call(`/admin/api/debug/runs/${body.run.id}`, { headers: adminHeaders() })).json();
  assert.equal(detail.scenarioId, 'chat');
  assert.equal(detail.output.content, 'pong');
  assert.ok(detail.perf.latencyMs >= 0);
});

test('对话补全（流式 SSE）：先推 delta，再给 result/done', async () => {
  const response = await call('/admin/api/debug/run/stream', {
    method: 'POST',
    headers: adminHeaders(),
    body: {
      scenarioId: 'chat',
      identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
      modelId: 'stub-openai',
      params: { prompt: 'ping', stream: true, maxTokens: 16 },
    },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const text = await response.text();
  const blocks = text.split('\n\n').filter(Boolean);
  const events = blocks.map((block) => {
    const lines = block.split('\n');
    const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim() || null;
    const data = lines.find((line) => line.startsWith('data:'))?.slice(5).trim() || null;
    return { event, data };
  });
  const names = events.map((item) => item.event);
  assert.ok(names.includes('start'));
  assert.ok(names.includes('stage'));
  const deltas = events.filter((item) => item.event === 'delta').map((item) => JSON.parse(item.data).text).join('');
  assert.equal(deltas, 'pong');
  const result = JSON.parse(events.find((item) => item.event === 'result').data);
  assert.equal(result.result.output.content, 'pong');
  assert.ok(result.result.perf.ttftMs >= 0, '流式必须测到首字时延');
  const done = JSON.parse(events.find((item) => item.event === 'done').data);
  assert.equal(done.ok, true);
  assert.ok(done.runId.startsWith('dbg_'));
});

test('分流预演：不发上游请求，但给出端点、会话 ID 与请求体', async () => {
  const callsBefore = stubState.chatCalls;
  const response = await run({
    scenarioId: 'route-preview',
    identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
    modelId: 'stub-openai',
    params: { prompt: '预演一下', stream: false },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(stubState.chatCalls, callsBefore, '预演不得触达上游');
  assert.equal(body.result.output.decision.endpointId, 'ep-stub-openai');
  assert.ok(body.result.output.decision.sessionId.startsWith('sg-'));
  assert.equal(body.result.output.request.body.model, 'stub-openai-model');
  assert.equal(body.result.output.candidates.length, 1);
  assert.equal(body.result.output.candidates[0].selected, true);
  assert.equal(body.result.output.visibility.modelsVisibleToIdentity.includes('stub-openai'), true);
});

test('Batch 聚合预演：统计吞吐与分位时延', async () => {
  const response = await run({
    scenarioId: 'batch',
    identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
    modelId: 'stub-openai',
    params: { prompt: '批量', count: 4, batchSize: 2, windowMs: 0, maxTokens: 8 },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  const aggregate = body.result.output.aggregate;
  assert.equal(aggregate.requests, 4);
  assert.equal(aggregate.successes, 4);
  assert.equal(aggregate.successRate, 1);
  assert.equal(aggregate.batches, 2);
  assert.equal(aggregate.effectiveBatchSize, 2);
  assert.ok(aggregate.requestsPerSecond > 0);
  assert.ok(aggregate.ttft.p50 >= 0);
});

test('协议转换：纯转换不调上游；真实调用返回内容', async () => {
  const callsBefore = stubState.chatCalls;
  const dry = await run({
    scenarioId: 'protocol-convert',
    identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
    modelId: 'stub-openai',
    params: { direction: 'openai->anthropic', prompt: '你好', send: false },
  });
  assert.equal(dry.status, 200);
  const dryBody = await dry.json();
  assert.equal(stubState.chatCalls, callsBefore, '纯转换不得触达上游');
  assert.equal(dryBody.result.output.request.converted.max_tokens >= 1, true);
  assert.equal(dryBody.result.output.request.converted.system === undefined || typeof dryBody.result.output.request.converted.system === 'string', true);

  const real = await run({
    scenarioId: 'protocol-convert',
    identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
    modelId: 'stub-anthropic',
    params: { direction: 'openai->anthropic', prompt: '你好', send: true, stream: false },
  });
  const realBody = await real.json();
  assert.equal(realBody.ok, true);
  assert.equal(realBody.result.output.content, 'pong');
});

test('端点探测与服务转发探测：真实连通性', async () => {
  const probe = await run({
    scenarioId: 'endpoint-probe',
    identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
    modelId: 'stub-openai',
    params: { chatPing: false, timeoutMs: 5000 },
  });
  const probeBody = await probe.json();
  assert.equal(probeBody.ok, true);
  assert.equal(probeBody.result.output.probes.length, 1);
  assert.equal(probeBody.result.output.probes[0].ok, true);
  assert.equal(probeBody.result.output.probes[0].status, 200);

  const service = await run({
    scenarioId: 'service-probe',
    identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
    params: { serviceId: 'stub-service', path: '/models' },
  });
  const serviceBody = await service.json();
  assert.equal(serviceBody.ok, true);
  assert.equal(serviceBody.result.output.probes[0].ok, true);
  assert.equal(serviceBody.result.output.probes[0].path, '/models');

  const blocked = await run({
    scenarioId: 'service-probe',
    identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
    params: { serviceId: 'stub-service', path: '/secret' },
  });
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.result.output.probes[0].allowed, false);
  assert.equal(blockedBody.result.output.probes[0].status, 403);
});

/* ----------------------------- 校验与历史 ----------------------------- */

test('参数校验：未知场景 404、未知参数 400、越界 400', async () => {
  const unknown = await run({ scenarioId: 'nope', modelId: 'stub-openai' });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, 'scenario_not_found');

  const unknownParam = await runChatNonStream({ params: { prompt: 'x', nope: 1 } });
  assert.equal(unknownParam.status, 400);
  assert.equal((await unknownParam.json()).error.code, 'invalid_param');

  const outOfRange = await runChatNonStream({ params: { prompt: 'x', maxTokens: 0 } });
  assert.equal(outOfRange.status, 400);

  const badSelect = await run({
    scenarioId: 'protocol-convert',
    modelId: 'stub-openai',
    params: { direction: 'openai->grpc', prompt: 'x' },
  });
  assert.equal(badSelect.status, 400);
});

test('身份校验：用户不属于租户时 400；不存在时 404', async () => {
  const mismatch = await runChatNonStream({
    identity: { tenantId: 't001', userId: 'u003', businessId: 'b001' },
  });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error.code, 'invalid_identity');

  const missing = await runChatNonStream({
    identity: { tenantId: 't001', userId: 'u999', businessId: 'b001' },
  });
  assert.equal(missing.status, 404);
});

test('历史：分页、跨租户隔离、删除', async () => {
  const list = await (await call('/admin/api/debug/runs?limit=5', { headers: adminHeaders() })).json();
  assert.ok(list.runs.length >= 1);
  assert.ok(list.total >= list.runs.length);
  assert.ok(list.runs[0].paramsSummary !== undefined);

  const tenantList = await (await call('/admin/api/debug/runs', {
    headers: { 'x-admin-token': TENANT_ADMIN },
  })).json();
  assert.equal(tenantList.runs.every((item) => item.tenantId === 't001'), true);

  const target = list.runs[0];
  const removed = await call(`/admin/api/debug/runs/${target.id}`, {
    method: 'DELETE',
    headers: adminHeaders(),
  });
  assert.equal(removed.status, 200);
  const gone = await call(`/admin/api/debug/runs/${target.id}`, { headers: adminHeaders() });
  assert.equal(gone.status, 404);
});

test('授权：平台管理员可授权/取消，未授权 Key 立刻失效', async () => {
  const grant = await call('/admin/api/debug/authorizations', {
    method: 'POST',
    headers: adminHeaders(),
    body: { keyId: keyBasic.id, enabled: true },
  });
  assert.equal(grant.status, 200);
  assert.equal((await grant.json()).key.debugEnabled, true);

  const allowed = await call('/admin/api/debug/catalog', {
    headers: { authorization: `Bearer ${keyBasic.plaintext}` },
  });
  assert.equal(allowed.status, 200);

  const revoke = await call('/admin/api/debug/authorizations', {
    method: 'POST',
    headers: adminHeaders(),
    body: { keyId: keyBasic.id, enabled: false },
  });
  assert.equal((await revoke.json()).key.debugEnabled, false);

  const denied = await call('/admin/api/debug/catalog', {
    headers: { authorization: `Bearer ${keyBasic.plaintext}` },
  });
  assert.equal(denied.status, 403);
});

test('审计：授权与清空历史留痕', async () => {
  const audits = store.listAudit({ limit: 50 });
  assert.ok(audits.some((item) => item.action === 'debug.auth.grant'));
  assert.ok(audits.some((item) => item.action === 'debug.auth.revoke'));
});

test('debug.record_metering=true 时调测才写入业务流水（并标记 data_source=debug）', async () => {
  config.debug.recordMetering = true;
  try {
    const before = store.listRequestLogs({ dataSource: 'debug' }, { limit: 200 }).length;
    const response = await runChatNonStream({ params: { prompt: '计量验证', stream: false, maxTokens: 8 } });
    assert.equal(response.status, 200);
    const logs = store.listRequestLogs({ dataSource: 'debug' }, { limit: 200 });
    assert.equal(logs.length, before + 1, 'metering 队列 flushIntervalMs=0，应立即落库');
    assert.equal(logs[0].dataSource, 'debug');
    assert.equal(logs[0].status, 'success');
    assert.ok(logs[0].latencyMs >= 0);
  } finally {
    config.debug.recordMetering = false;
  }
});

test('store_content=false：历史隐藏正文与 Prompt，但保留路由结构', async () => {
  config.debug.storeContent = false;
  try {
    const response = await run({
      scenarioId: 'route-preview',
      identity: { tenantId: 't001', userId: 'u001', businessId: 'b001' },
      modelId: 'stub-openai',
      params: { prompt: '机密内容-XYZ', stream: false },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    // 调测结果本身不裁剪：用户刚发出去的内容要能原样看到
    assert.equal(body.result.output.request.body.messages[0].content.includes('机密内容-XYZ'), true);
    const detail = await (await call(`/admin/api/debug/runs/${body.run.id}`, {
      headers: adminHeaders(),
    })).json();
    // 历史里：结构保留、正文留长度
    assert.equal(detail.output.decision.endpointId, 'ep-stub-openai');
    assert.equal(detail.output.request.body.messages[0].content, null);
    assert.ok(detail.output.request.body.messages[0].contentLength > 0);
    assert.ok(String(detail.params.prompt).includes('机密内容-XYZ'), false);
  } finally {
    config.debug.storeContent = true;
  }
});
