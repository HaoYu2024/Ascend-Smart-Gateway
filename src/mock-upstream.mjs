#!/usr/bin/env node
/**
 * 模拟上游（测试端口）：不调用任何真实模型，用于压测、协议联调与故障注入。
 *
 * 支持 OpenAI /v1/chat/completions、/v1/embeddings、/v1/responses 与 Anthropic
 * /v1/messages，流式与非流式都有。行为可通过请求体或 HTTP 头控制：
 *
 *   x-mock-ttft-ms: 首个内容之前的延迟（模拟首 Token 时延）
 *   x-mock-interval-ms: 流式事件间隔
 *   x-mock-tokens: 输出 token 数
 *   x-mock-error: http_500 | rate_limit | stream_abort | malformed
 *
 * 也可用 --ttft / --interval / --tokens 设默认值。
 *
 *   node scripts/mock-upstream.mjs --port 18090
 *   node scripts/mock-upstream.mjs --port 18090 --ttft 20 --tokens 64 --interval 5
 */
import http from 'node:http';

function parseArgs(argv) {
  const out = { port: 18090, host: '127.0.0.1', ttftMs: 15, intervalMs: 6, tokens: 32, verbose: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') out.port = Number(argv[++i]);
    else if (arg === '--host') out.host = argv[++i];
    else if (arg === '--ttft') out.ttftMs = Number(argv[++i]);
    else if (arg === '--interval') out.intervalMs = Number(argv[++i]);
    else if (arg === '--tokens') out.tokens = Number(argv[++i]);
    else if (arg === '--verbose') out.verbose = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

const stats = {
  startedAt: Date.now(),
  requests: 0,
  streams: 0,
  aborted: 0,
  errors: 0,
  byPath: {},
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function numeric(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function sse(res, event, data) {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

function usageFor(promptTokens, completionTokens) {
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    prompt_tokens_details: { cached_tokens: Math.floor(promptTokens * 0.2) },
    completion_tokens_details: { reasoning_tokens: 0 },
    cost: 0,
  };
}

function estimatePromptTokens(body) {
  const text = JSON.stringify(body?.messages || body?.input || '');
  return Math.max(8, Math.ceil(text.length / 4));
}

async function handleChat(req, res, body) {
  // mock-slow 模拟长流：约 10 秒输出，用于验证长连接下的内存与并发表现
  const slow = body.model === 'mock-slow';
  const ttft = slow ? 200 : numeric(req.headers['x-mock-ttft-ms'], numeric(body.mock_ttft_ms, args.ttftMs));
  const interval = slow ? 100 : numeric(req.headers['x-mock-interval-ms'], numeric(body.mock_interval_ms, args.intervalMs));
  const tokenCount = slow ? 100 : Math.min(4096, numeric(req.headers['x-mock-tokens'], numeric(body.mock_tokens, args.tokens)));
  const errorMode = req.headers['x-mock-error'] || body.mock_error || null;
  const promptTokens = estimatePromptTokens(body);

  if (errorMode === 'http_500') {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock upstream 500', type: 'server_error' } }));
    return;
  }
  if (errorMode === 'rate_limit') {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
    res.end(JSON.stringify({ error: { message: 'mock rate limit', type: 'rate_limit_error' } }));
    return;
  }

  const text = 'mock '.repeat(Math.ceil(tokenCount / 2)).trim().slice(0, tokenCount * 5);
  const id = `chatcmpl-mock-${Math.random().toString(36).slice(2, 10)}`;

  if (body.stream) {
    stats.streams += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-transform' });
    sse(res, null, {
      id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model,
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
    });
    await sleep(ttft);
    if (errorMode === 'stream_abort') {
      stats.errors += 1;
      res.destroy();
      return;
    }
    for (let i = 0; i < tokenCount; i += 1) {
      if (res.destroyed) { stats.aborted += 1; return; }
      sse(res, null, {
        id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model,
        choices: [{ index: 0, delta: { content: 'tok ' }, finish_reason: null }],
      });
      if (interval > 0) await sleep(interval);
    }
    sse(res, null, {
      id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    sse(res, null, {
      id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model,
      choices: [], usage: usageFor(promptTokens, tokenCount),
    });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  await sleep(ttft);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: usageFor(promptTokens, tokenCount),
  }));
}

async function handleResponses(req, res, body) {
  const ttft = numeric(req.headers['x-mock-ttft-ms'], numeric(body.mock_ttft_ms, args.ttftMs));
  const tokenCount = Math.min(4096, numeric(req.headers['x-mock-tokens'], numeric(body.mock_tokens, args.tokens)));
  const errorMode = req.headers['x-mock-error'] || body.mock_error || null;
  const promptTokens = estimatePromptTokens(body);
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sse(res, 'response.created', { type: 'response.created', response: { id: 'resp_mock', status: 'in_progress' } });
    await sleep(ttft);
    if (errorMode === 'stream_abort') { res.destroy(); return; }
    for (let i = 0; i < Math.min(tokenCount, 64); i += 1) {
      sse(res, 'response.output_text.delta', { type: 'response.output_text.delta', delta: 'tok ' });
      if (args.intervalMs > 0) await sleep(args.intervalMs);
    }
    if (errorMode === 'failed') {
      sse(res, 'response.failed', {
        type: 'response.failed',
        response: { id: 'resp_mock', status: 'failed', error: { code: 'mock_error', message: 'mock failed' } },
      });
    } else if (errorMode === 'incomplete') {
      sse(res, 'response.incomplete', {
        type: 'response.incomplete',
        response: { id: 'resp_mock', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
      });
    } else {
      sse(res, 'response.completed', {
        type: 'response.completed',
        response: { id: 'resp_mock', status: 'completed', usage: { input_tokens: promptTokens, output_tokens: tokenCount } },
      });
    }
    res.end();
    return;
  }
  await sleep(ttft);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'resp_mock', status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'mock' }] }],
    usage: { input_tokens: promptTokens, output_tokens: tokenCount },
  }));
}

async function handleAnthropic(req, res, body) {
  const ttft = numeric(req.headers['x-mock-ttft-ms'], numeric(body.mock_ttft_ms, args.ttftMs));
  const tokenCount = Math.min(4096, numeric(req.headers['x-mock-tokens'], numeric(body.mock_tokens, args.tokens)));
  const promptTokens = estimatePromptTokens(body);
  const id = `msg_mock_${Math.random().toString(36).slice(2, 10)}`;
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sse(res, 'message_start', {
      type: 'message_start',
      message: {
        id, type: 'message', role: 'assistant', model: body.model, content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: promptTokens, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    await sleep(ttft);
    for (let i = 0; i < tokenCount; i += 1) {
      if (res.destroyed) { stats.aborted += 1; return; }
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'tok ' } });
      if (args.intervalMs > 0) await sleep(args.intervalMs);
    }
    sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
    sse(res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: tokenCount },
    });
    sse(res, 'message_stop', { type: 'message_stop' });
    res.end();
    return;
  }
  await sleep(ttft);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id, type: 'message', role: 'assistant', model: body.model,
    content: [{ type: 'text', text: 'mock' }],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: promptTokens, output_tokens: tokenCount, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://mock');
  stats.requests += 1;
  stats.byPath[url.pathname] = (stats.byPath[url.pathname] || 0) + 1;
  if (args.verbose) process.stdout.write(`[mock] ${req.method} ${url.pathname}\n`);

  try {
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'mock-chat', object: 'model', created: 1, owned_by: 'mock' },
          { id: 'mock-anthropic', object: 'model', created: 1, owned_by: 'mock' },
          { id: 'mock-embed', object: 'model', created: 1, owned_by: 'mock' },
        ],
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/__mock/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...stats, uptimeSeconds: Math.round((Date.now() - stats.startedAt) / 1000) }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'method not allowed' } }));
      return;
    }
    const raw = await readBody(req);
    let body;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid json' } }));
      return;
    }
    if (url.pathname.endsWith('/chat/completions')) return await handleChat(req, res, body);
    if (url.pathname.endsWith('/responses')) return await handleResponses(req, res, body);
    if (url.pathname.endsWith('/messages')) return await handleAnthropic(req, res, body);
    if (url.pathname.endsWith('/embeddings')) {
      const inputs = Array.isArray(body.input) ? body.input : [body.input ?? ''];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        model: body.model,
        data: inputs.map((_, index) => ({ object: 'embedding', index, embedding: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] })),
        usage: { prompt_tokens: inputs.length * 4 },
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `mock 未实现: ${url.pathname}` } }));
  } catch (e) {
    stats.errors += 1;
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: e.message } }));
    } else {
      res.destroy();
    }
  }
});

server.listen(args.port, args.host, () => {
  console.log(`mock upstream 监听 http://${args.host}:${args.port}  (ttft=${args.ttftMs}ms interval=${args.intervalMs}ms tokens=${args.tokens})`);
  console.log('  /v1/chat/completions  /v1/embeddings  /v1/responses  /anthropic/v1/messages');
  console.log('  故障注入: x-mock-error: http_500 | rate_limit | stream_abort | failed | incomplete');
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
