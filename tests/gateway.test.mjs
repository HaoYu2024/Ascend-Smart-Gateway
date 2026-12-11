import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { MeteringService } from '../src/metering.mjs';
import { Registry } from '../src/registry.mjs';
import { Monitor } from '../src/monitor.mjs';
import { applyBootstrap } from '../src/bootstrap.mjs';
import { createGatewayServer } from '../src/server.mjs';

const ROOT = process.cwd();
const ADMIN_TOKEN = 'integration-admin-token';

let tmpDir;
let stub;
let stubPort;
let gateway;
let gatewayPort;
let db;
let store;
let metering;
let config;
let clientKey;
const stubState = { hangAborted: 0, hangStarted: 0 };

/* ----------------------------- 上游桩服务 ----------------------------- */

function sseWrite(res, event, data) {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function startStub() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://stub');
      const bodyText = await readBody(req);
      const body = bodyText ? JSON.parse(bodyText) : {};

      if (url.pathname === '/chat/completions' && body.model === 'stub-hang') {
        // 永不返回响应头，用于验证客户端断开是否真正传导到上游
        stubState.hangStarted += 1;
        const onGone = () => { stubState.hangAborted += 1; };
        res.on('close', onGone);
        req.on('aborted', onGone);
        return;
      }

      if (url.pathname === '/openai/chat/completions') {
        const slow = body.model === 'stub-slow';
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (body.messages?.[0]?.content === 'premature-eof') {
            sseWrite(res, null, {
              id: 'stub-truncated', object: 'chat.completion.chunk', created: 1, model: body.model,
              choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
            });
            res.end();
            return;
          }
          sseWrite(res, null, {
            id: 'stub-1', object: 'chat.completion.chunk', created: 1, model: body.model,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
          });
          if (slow) await wait(300);
          for (const piece of ['pong', ',', ' slow', ' stream']) {
            sseWrite(res, null, {
              id: 'stub-1', object: 'chat.completion.chunk', created: 1, model: body.model,
              choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
            });
            if (slow) await wait(300);
          }
          sseWrite(res, null, {
            id: 'stub-1', object: 'chat.completion.chunk', created: 1, model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          });
          sseWrite(res, null, {
            id: 'stub-1', object: 'chat.completion.chunk', created: 1, model: body.model,
            choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } },
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'stub-1', object: 'chat.completion', created: 1, model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } },
        }));
        return;
      }

      if (url.pathname === '/openai/embeddings') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          object: 'list', model: body.model,
          data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }],
          usage: { prompt_tokens: 3 },
        }));
        return;
      }

      if (url.pathname === '/anthropic/messages') {
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          sseWrite(res, 'message_start', {
            type: 'message_start',
            message: {
              id: 'msg_stub', type: 'message', role: 'assistant', model: body.model, content: [],
              stop_reason: null, stop_sequence: null,
              usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 6 },
            },
          });
          sseWrite(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } });
          sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
          sseWrite(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } });
          sseWrite(res, 'message_stop', { type: 'message_stop' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_stub', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 2, cache_read_input_tokens: 6, cache_creation_input_tokens: 0 },
        }));
        return;
      }

      if (url.pathname === '/openai/responses') {
        const model = body.model;
        const stream = body.stream;
        if (stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          sseWrite(res, 'response.created', { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } });
          sseWrite(res, 'response.output_text.delta', { type: 'response.output_text.delta', delta: 'hello' });
          if (model === 'stub-resp-failed') {
            sseWrite(res, 'response.failed', {
              type: 'response.failed',
              response: { id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'upstream exploded' } },
            });
          } else if (model === 'stub-resp-incomplete') {
            sseWrite(res, 'response.incomplete', {
              type: 'response.incomplete',
              response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
            });
          } else if (model === 'stub-resp-premature') {
            // 故意不发终态事件
          } else {
            sseWrite(res, 'response.completed', {
              type: 'response.completed',
              response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 12, output_tokens: 3 } },
            });
          }
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (model === 'stub-resp-json-failed') {
          res.end(JSON.stringify({ id: 'resp_2', status: 'failed', error: { code: 'server_error', message: 'json failed' }, usage: { input_tokens: 5, output_tokens: 0 } }));
          return;
        }
        res.end(JSON.stringify({
          id: 'resp_2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }],
          usage: { input_tokens: 12, output_tokens: 3 },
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

/* ----------------------------- 网关启动 ----------------------------- */

before(async () => {
  await startStub();
  tmpDir = mkdtempSync(path.join(tmpdir(), 'smart-gate-it-'));

  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.profile = 'test';
  config.storage.path = path.join(tmpDir, 'gateway.db');
  config.storage.flushIntervalMs = 0;
  config.seed.enabled = false;
  config.security.adminToken = ADMIN_TOKEN;
  config.metering.injectStreamUsage = true;
  config.upstream.timeoutMs = 15000;
  config.server.testEndpoints = true;
  config.bootstrap.models = [
    {
      id: 'stub-openai', backendModel: 'stub-openai-model', protocol: 'openai',
      endpoints: [{ id: 'ep-stub-openai', baseUrl: `http://127.0.0.1:${stubPort}/openai`, protocol: 'openai', apiKey: 'sk-stub', weight: 100 }],
    },
    {
      id: 'stub-anthropic', backendModel: 'stub-anthropic-model', protocol: 'anthropic',
      endpoints: [{ id: 'ep-stub-anthropic', baseUrl: `http://127.0.0.1:${stubPort}/anthropic`, protocol: 'anthropic', apiKey: 'sk-stub', weight: 100 }],
    },
    {
      id: 'stub-slow', backendModel: 'stub-slow', protocol: 'openai',
      endpoints: [{ id: 'ep-stub-slow', baseUrl: `http://127.0.0.1:${stubPort}/openai`, protocol: 'openai', apiKey: 'sk-stub', weight: 100 }],
    },
    ...['stub-resp', 'stub-resp-failed', 'stub-resp-incomplete', 'stub-resp-premature', 'stub-resp-json-failed'].map((id) => ({
      id,
      backendModel: id,
      protocol: 'openai',
      endpoints: [{ id: `ep-${id}`, baseUrl: `http://127.0.0.1:${stubPort}/openai`, protocol: 'openai', apiKey: 'sk-stub', weight: 100 }],
    })),
    {
      id: 'stub-hang', backendModel: 'stub-hang', protocol: 'openai',
      endpoints: [{ id: 'ep-stub-hang', baseUrl: `http://127.0.0.1:${stubPort}`, protocol: 'openai', apiKey: 'sk-stub', weight: 100 }],
    },
  ];
  config.bootstrap.services = [];

  db = openDatabase({ file: config.storage.path });
  store = new Store(db, config);
  applyBootstrap(config, store);

  store.upsertTenant({ id: 't001', name: '集成测试租户' });
  store.upsertUser({ id: 'u001', tenantId: 't001', name: '服务账号', role: 'service' });
  store.upsertBusiness({ id: 'b001', tenantId: 't001', name: '集成测试业务' });
  const key = store.createApiKey({ tenantId: 't001', userId: 'u001', businessId: 'b001', label: 'it' });
  clientKey = key.plaintext;

  metering = new MeteringService({ store, config });
  const registry = new Registry({ store, config });
  const monitor = new Monitor({ store, config });
  const ctx = { config, store, metering, registry, monitor, version: '0.1.0', startedAt: Date.now() };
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

function api(pathname, { method = 'GET', headers = {}, body } = {}) {
  return fetch(`http://127.0.0.1:${gatewayPort}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const clientHeaders = () => ({ authorization: `Bearer ${clientKey}` });
const adminHeaders = () => ({ 'x-admin-token': ADMIN_TOKEN });

test('历史样例只在演示页面使用样例窗口，实际业务始终使用实时时间', async () => {
  const original = config.profile;
  const createdAt = '2020-01-02T03:04:05Z';
  store.insertRequestLog({ requestId: 'historical-demo', createdAt, status: 'success', dataSource: 'seed' });
  try {
    config.profile = 'local';
    const overview = await (await api('/admin/api/overview?sample=1&window=1h', { headers: adminHeaders() })).json();
    assert.equal(overview.dataSource.seed, 1);
    assert.equal(overview.window.to, '2020-01-02T03:04:06Z');
    config.profile = 'blank';
    const business = await (await api('/admin/api/overview?sample=1&window=1h', { headers: adminHeaders() })).json();
    assert.equal(business.dataSource.seed, 0);
  } finally {
    config.profile = original;
  }
});

function parseSseBlocks(text) {
  return text.split('\n\n').map((block) => {
    const lines = block.split('\n');
    const event = lines.find((l) => l.startsWith('event:'))?.slice(6).trim() || null;
    const data = lines.find((l) => l.startsWith('data:'))?.slice(5).trim() || null;
    return { event, data };
  }).filter((b) => b.data || b.event);
}

/* ----------------------------- 用例 ----------------------------- */

test('未授权请求返回 401 且不触达上游', async () => {
  const response = await api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'stub-openai', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(response.status, 401);
  const json = await response.json();
  assert.equal(json.error.code, 'missing_credentials');
});

test('非法密钥返回 401', async () => {
  const response = await api('/v1/models', { headers: { authorization: 'Bearer t001-u001-b001-AAAA' } });
  assert.equal(response.status, 401);
});

test('OpenAI 非流式：逻辑模型名回写 + usage 观测', async () => {
  const response = await api('/v1/chat/completions', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'stub-openai', messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
  });
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.choices[0].message.content, 'pong');
  assert.equal(json.model, 'stub-openai', '必须回写对外逻辑模型名');
  assert.equal(json.usage.prompt_tokens, 10);
  assert.equal(response.headers.get('x-smart-gate-usage-source'), 'observed');

  const log = store.listRequestLogs({}, { limit: 1 })[0];
  assert.equal(log.status, 'success');
  assert.equal(log.tenantId, 't001');
  assert.equal(log.businessId, 'b001');
  assert.equal(log.modelId, 'stub-openai');
  assert.equal(log.actualModelId, 'stub-openai-model');
  assert.equal(log.inputTokens, 10);
  assert.equal(log.outputTokens, 2);
  assert.equal(log.cachedTokens, 4);
  assert.equal(log.usageSource, 'observed');
});

test('OpenAI 流式：逐事件转发、usage 注入但不泄露给客户端', async () => {
  const response = await api('/v1/chat/completions', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'stub-openai', messages: [{ role: 'user', content: 'ping' }], stream: true },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const requestId = response.headers.get('x-request-id');
  assert.ok(requestId);

  const text = await response.text();
  const blocks = parseSseBlocks(text);
  const dataBlocks = blocks.filter((b) => b.data && b.data !== '[DONE]').map((b) => JSON.parse(b.data));
  assert.equal(dataBlocks.some((b) => b.choices?.[0]?.delta?.content === 'pong'), true);
  assert.equal(dataBlocks.some((b) => Array.isArray(b.choices) && b.choices.length === 0), false, 'usage-only chunk 不应泄露');
  assert.ok(text.trimEnd().endsWith('data: [DONE]'));

  const log = store.getRequestLog(requestId);
  assert.equal(log.status, 'success');
  assert.equal(log.usageSource, 'observed');
  assert.equal(log.outputTokens, 2);
  assert.ok(log.ttftMs >= 0);
  assert.equal(log.stream, true);
});

test('OpenAI 流式：上游提前 EOF 记为失败', async () => {
  const response = await api('/v1/chat/completions', {
    method: 'POST', headers: clientHeaders(),
    body: { model: 'stub-openai', messages: [{ role: 'user', content: 'premature-eof' }], stream: true },
  });
  const requestId = response.headers.get('x-request-id');
  await response.text();
  const log = store.getRequestLog(requestId);
  assert.equal(log.status, 'error');
  assert.equal(log.errorCode, 'upstream_stream_error');
});

test('OpenAI 客户端 → Anthropic 上游：协议转换（非流式）', async () => {
  const response = await api('/v1/chat/completions', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'stub-anthropic', messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 },
  });
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.object, 'chat.completion');
  assert.equal(json.choices[0].message.content, 'pong');
  assert.equal(json.choices[0].finish_reason, 'stop');
  assert.equal(json.model, 'stub-anthropic');
  // Anthropic 输入 12 + 缓存 6
  assert.equal(json.usage.prompt_tokens, 18);
  assert.equal(json.usage.completion_tokens, 2);
  assert.equal(json.usage.prompt_tokens_details.cached_tokens, 6);
});

test('OpenAI 客户端 → Anthropic 上游：流式转换与 include_usage', async () => {
  const response = await api('/v1/chat/completions', {
    method: 'POST',
    headers: clientHeaders(),
    body: {
      model: 'stub-anthropic',
      messages: [{ role: 'user', content: 'ping' }],
      stream: true,
      stream_options: { include_usage: true },
    },
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const blocks = parseSseBlocks(text);
  const dataBlocks = blocks.filter((b) => b.data && b.data !== '[DONE]').map((b) => JSON.parse(b.data));
  assert.equal(dataBlocks.some((b) => b.choices?.[0]?.delta?.content === 'pong'), true);
  assert.equal(dataBlocks.some((b) => b.choices?.[0]?.finish_reason === 'stop'), true);
  const usageChunk = dataBlocks.find((b) => b.usage && b.choices.length === 0);
  assert.ok(usageChunk, '申请 include_usage 时应补发 usage chunk');
  assert.equal(usageChunk.usage.prompt_tokens, 18);
});

test('Anthropic 客户端 → OpenAI 上游：消息事件转换', async () => {
  const response = await api('/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': clientKey, 'anthropic-version': '2023-06-01' },
    body: { model: 'stub-openai', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'ping' }] },
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const blocks = parseSseBlocks(text);
  const events = blocks.map((b) => b.event).filter(Boolean);
  assert.ok(events.includes('message_start'));
  assert.ok(events.includes('content_block_delta'));
  assert.ok(events.includes('message_delta'));
  assert.ok(events.includes('message_stop'));

  const start = blocks.find((b) => b.event === 'message_start');
  assert.equal(JSON.parse(start.data).message.role, 'assistant');
  const delta = blocks.find((b) => b.event === 'message_delta');
  const deltaJson = JSON.parse(delta.data);
  assert.equal(deltaJson.delta.stop_reason, 'end_turn');
  assert.equal(deltaJson.usage.output_tokens, 2);
  const contentDelta = blocks.find((b) => b.event === 'content_block_delta');
  assert.equal(JSON.parse(contentDelta.data).delta.text, 'pong');
});

test('Anthropic 客户端 → Anthropic 上游：直通并记录缓存 token', async () => {
  const response = await api('/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': clientKey, 'anthropic-version': '2023-06-01' },
    body: {
      model: 'stub-anthropic', max_tokens: 32,
      messages: [{ role: 'user', content: 'ping' }],
    },
  });
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.type, 'message');
  assert.equal(json.content[0].text, 'pong');
  assert.equal(json.usage.cache_read_input_tokens, 6);

  const log = store.listRequestLogs({}, { limit: 1 })[0];
  assert.equal(log.status, 'success');
  assert.equal(log.protocol, 'anthropic');
  assert.equal(log.upstreamProtocol, 'anthropic');
  assert.equal(log.cachedTokens, 6);
  assert.equal(log.inputTokens, 18, '输入 token 应含缓存读取');
});

test('Embeddings 透传并计量', async () => {
  const response = await api('/v1/embeddings', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'stub-openai', input: ['a', 'b'] },
  });
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.data[0].embedding.length, 3);
  assert.equal(json.model, 'stub-openai');
});

test('模型不存在返回 404 且错误流水被记录', async () => {
  const before = store.countRequestLogs({});
  const response = await api('/v1/chat/completions', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'nope', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(response.status, 404);
  const json = await response.json();
  assert.equal(json.error.code, 'model_not_found');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(store.countRequestLogs({}) >= before + 1);
});

test('管理端看板数据与鉴权', async () => {
  const ok = await api('/admin/api/overview?window=24h', { headers: adminHeaders() });
  assert.equal(ok.status, 200);
  const overview = await ok.json();
  assert.ok(overview.kpis.requests >= 5);
  assert.ok(overview.kpis.successRate > 0);
  assert.ok(Array.isArray(overview.series));

  const denied = await api('/admin/api/overview?window=24h', { headers: { 'x-admin-token': 'bad' } });
  assert.equal(denied.status, 401);

  const requests = await api('/admin/api/requests?limit=5', { headers: adminHeaders() });
  assert.equal(requests.status, 200);
  const payload = await requests.json();
  assert.ok(payload.total >= 5);
  assert.ok(payload.rows[0].requestId);
});

test('健康检查与自身指标', async () => {
  const health = await api('/healthz');
  assert.equal(health.status, 200);
  const metrics = await api('/metrics');
  assert.equal(metrics.status, 200);
  const text = await metrics.text();
  assert.match(text, /smart_gate_up 1/);
});

test('客户端中断流式请求会被标记为 cancelled', async () => {
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'stub-slow', messages: [{ role: 'user', content: 'ping' }], stream: true }),
    signal: controller.signal,
  });
  const requestId = response.headers.get('x-request-id');
  assert.ok(requestId);
  const reader = response.body.getReader();
  await reader.read();
  controller.abort();
  try {
    await reader.cancel();
  } catch {
    /* ignore */
  }
  await new Promise((r) => setTimeout(r, 600));
  const log = store.getRequestLog(requestId);
  assert.ok(log, '中断的请求也应留下流水');
  assert.equal(log.status, 'cancelled');
  assert.equal(log.errorCode, 'client_cancelled');
});

/* ----------------------------- V0.11 回归 ----------------------------- */

test('客户端时延头与 ITL 写入流水', async () => {
  const response = await api('/v1/chat/completions', {
    method: 'POST',
    headers: {
      ...clientHeaders(),
      'x-timing-dns-ms': '3',
      'x-timing-connect-ms': '12',
      'x-timing-ttfb-ms': '400',
      'x-timing-total-ms': '900',
      'x-timing-speed-bps': '20000',
    },
    body: { model: 'stub-openai', messages: [{ role: 'user', content: 'ping' }], stream: true },
  });
  const requestId = response.headers.get('x-request-id');
  await response.text();
  const log = store.getRequestLog(requestId);
  assert.equal(log.clientDnsMs, 3);
  assert.equal(log.clientConnectMs, 12);
  assert.equal(log.clientTtfbMs, 400);
  assert.equal(log.clientTotalMs, 900);
  assert.equal(log.timingSource, 'header');
  assert.ok(log.ttfbMs >= 0, '应记录上游首字节');
  assert.ok(log.chunkCount > 0, '应记录 chunk 数');
  assert.ok(log.itlMeanMs >= 0, '应记录 ITL');
});

test('Responses：response.failed 必须记为失败', async () => {
  const response = await api('/v1/responses', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'stub-resp-failed', stream: true, input: 'hi' },
  });
  assert.equal(response.status, 200);
  const requestId = response.headers.get('x-request-id');
  const text = await response.text();
  assert.match(text, /response\.failed/);
  const log = store.getRequestLog(requestId);
  assert.equal(log.status, 'error');
  assert.equal(log.errorCode, 'response_failed');
});

test('Responses：response.incomplete 记为失败', async () => {
  const response = await api('/v1/responses', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'stub-resp-incomplete', stream: true, input: 'hi' },
  });
  const requestId = response.headers.get('x-request-id');
  await response.text();
  const log = store.getRequestLog(requestId);
  assert.equal(log.status, 'error');
  assert.equal(log.errorCode, 'response_incomplete');
});

test('Responses：提前断流（无终态事件）记为失败', async () => {
  const response = await api('/v1/responses', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'stub-resp-premature', stream: true, input: 'hi' },
  });
  const requestId = response.headers.get('x-request-id');
  await response.text();
  const log = store.getRequestLog(requestId);
  assert.equal(log.status, 'error');
  assert.equal(log.errorCode, 'upstream_stream_error');
});

test('Responses：response.completed 记为成功并落 usage', async () => {
  const response = await api('/v1/responses', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'stub-resp', stream: true, input: 'hi' },
  });
  const requestId = response.headers.get('x-request-id');
  await response.text();
  const log = store.getRequestLog(requestId);
  assert.equal(log.status, 'success');
  assert.equal(log.inputTokens, 12);
  assert.equal(log.outputTokens, 3);
});

test('Responses：非流式 status=failed 记为失败', async () => {
  const response = await api('/v1/responses', {
    method: 'POST',
    headers: clientHeaders(),
    body: { model: 'stub-resp-json-failed', input: 'hi' },
  });
  const requestId = response.headers.get('x-request-id');
  await response.text();
  const log = store.getRequestLog(requestId);
  assert.equal(log.status, 'error');
  assert.equal(log.errorCode, 'response_failed');
});

test('测试端口：echo 完成数据交换且校验哈希', async () => {
  const payload = { hello: '世界', n: 42 };
  const wire = JSON.stringify(payload);
  const response = await api('/__test/echo', {
    method: 'POST',
    headers: clientHeaders(),
    body: payload,
  });
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.ok, true);
  assert.equal(json.receivedBytes, Buffer.byteLength(wire));
  assert.equal(json.sha256, createHash('sha256').update(wire).digest('hex'));
  assert.equal(json.identity.businessId, 'b001');
});

test('测试端口：echo 仍然要求鉴权', async () => {
  const response = await api('/__test/echo', { method: 'POST', body: '{}' });
  assert.equal(response.status, 401);
});

test('测试端口：stats 需要管理员令牌', async () => {
  const denied = await api('/__test/stats');
  assert.equal(denied.status, 401);
  const ok = await api('/__test/stats', { headers: adminHeaders() });
  assert.equal(ok.status, 200);
  const json = await ok.json();
  assert.ok(json.counts.models >= 1);
  assert.ok(Number.isFinite(json.rssMb));
});

test('就绪检查返回 inflight 计数', async () => {
  const response = await api('/readyz');
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.ok(Number.isFinite(json.inflight));
});

test('客户端在等待响应头期间断开，上游连接必须被中止', async () => {
  const before = stubState.hangAborted;
  const controller = new AbortController();
  const pending = fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'stub-hang', messages: [{ role: 'user', content: 'hi' }] }),
    signal: controller.signal,
  });
  pending.catch(() => {});
  await new Promise((r) => setTimeout(r, 250));
  controller.abort();
  await new Promise((r) => setTimeout(r, 800));
  assert.ok(stubState.hangStarted >= 1, '上游应收到该请求');
  assert.ok(stubState.hangAborted > before, '上游连接应被中止，而不是继续等待');
});

