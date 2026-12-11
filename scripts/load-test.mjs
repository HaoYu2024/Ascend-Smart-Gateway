#!/usr/bin/env node
/**
 * 网关压测工具（不依赖第三方库）。
 *
 * 支持 5 种目标：
 *   chat       OpenAI /v1/chat/completions（流式/非流式混合）
 *   messages   Anthropic /v1/messages
 *   embed      /v1/embeddings
 *   echo       /__test/echo 测试端口（不经过模型，只测鉴权+传输+计量）
 *   mixed      以上混合，模拟真实业务构成
 *
 * 示例：
 *   node scripts/load-test.mjs --profile perf --mode echo --concurrency 100 --duration 20
 *   node scripts/load-test.mjs --profile perf --mode chat --concurrency 50 --duration 30 --stream-ratio 1
 *   node scripts/load-test.mjs --profile perf --mode mixed --concurrency 80 --duration 60
 *
 * 判定：默认成功率 < 99% 或出现超时则退出码非 0。
 */
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = {
    profile: 'perf',
    base: 'http://127.0.0.1:18080',
    key: null,
    mode: 'chat',
    concurrency: 32,
    duration: 20,
    warmup: 2,
    streamRatio: 1,
    model: null,
    payloadBytes: 600,
    timeoutMs: 60_000,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile') out.profile = argv[++i];
    else if (arg === '--base') out.base = argv[++i];
    else if (arg === '--key') out.key = argv[++i];
    else if (arg === '--mode') out.mode = argv[++i];
    else if (arg === '--concurrency') out.concurrency = Number(argv[++i]);
    else if (arg === '--duration') out.duration = Number(argv[++i]);
    else if (arg === '--warmup') out.warmup = Number(argv[++i]);
    else if (arg === '--stream-ratio') out.streamRatio = Number(argv[++i]);
    else if (arg === '--model') out.model = argv[++i];
    else if (arg === '--payload-bytes') out.payloadBytes = Number(argv[++i]);
    else if (arg === '--timeout') out.timeoutMs = Number(argv[++i]);
    else if (arg === '--quiet') out.quiet = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const BASE = args.base.replace(/\/+$/, '');

function loadKey() {
  if (args.key) return args.key;
  const file = path.join(ROOT, 'data', args.profile, 'api-keys.json');
  if (existsSync(file)) {
    const keys = JSON.parse(readFileSync(file, 'utf8'));
    if (keys[0]?.apiKey) return keys[0].apiKey;
  }
  throw new Error(`找不到 API Key：请先运行 node scripts/seed.mjs --profile ${args.profile}，或用 --key 指定`);
}

function loadAdminToken() {
  const file = path.join(ROOT, 'data', args.profile, 'admin-token.txt');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}

const stats = {
  total: 0,
  success: 0,
  error: 0,
  timeout: 0,
  cancelled: 0,
  bytes: 0,
  latencies: [],
  ttfts: [],
  errors: new Map(),
  byMode: new Map(),
};

function pickMode() {
  if (args.mode !== 'mixed') return args.mode;
  const r = Math.random();
  if (r < 0.45) return 'chat-stream';
  if (r < 0.70) return 'chat';
  if (r < 0.85) return 'messages';
  if (r < 0.95) return 'echo';
  return 'embed';
}

function record(mode, result) {
  stats.total += 1;
  if (result.ok === 'success') stats.success += 1;
  else if (result.ok === 'timeout') stats.timeout += 1;
  else if (result.ok === 'cancelled') stats.cancelled += 1;
  else {
    stats.error += 1;
    const code = result.code || 'error';
    stats.errors.set(code, (stats.errors.get(code) || 0) + 1);
  }
  if (result.latencyMs) stats.latencies.push(result.latencyMs);
  if (result.ttftMs) stats.ttfts.push(result.ttftMs);
  stats.bytes += result.bytes || 0;
  const bucket = stats.byMode.get(mode) || { total: 0, success: 0, error: 0 };
  bucket.total += 1;
  if (result.ok === 'success') bucket.success += 1;
  else bucket.error += 1;
  stats.byMode.set(mode, bucket);
  if (!args.quiet && stats.total % 20 === 0) process.stdout.write('.');
}

async function withTimeout(promise, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await promise(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function buildChatBody(stream) {
  return {
    model: args.model || 'perf-chat',
    messages: [
      { role: 'system', content: '你是一个压测用助手。' },
      { role: 'user', content: 'x'.repeat(args.payloadBytes) },
    ],
    max_tokens: 256,
    stream,
  };
}

async function runChat(stream, key) {
  const started = performance.now();
  const body = buildChatBody(stream);
  try {
    const response = await withTimeout(
      (signal) => fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      }),
      args.timeoutMs,
    );
    if (!response.ok) {
      const text = await response.text();
      let code = `http_${response.status}`;
      try { code = JSON.parse(text)?.error?.code || code; } catch { /* ignore */ }
      return { ok: 'error', code, latencyMs: performance.now() - started };
    }
    let ttftMs = null;
    let bytes = 0;
    let text;
    if (stream) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        buffer += decoder.decode(value, { stream: true });
        if (ttftMs === null) {
          const idx = buffer.indexOf('\n\n');
          if (idx >= 0) {
            const block = buffer.slice(0, idx);
            if (block.includes('"content"')) ttftMs = performance.now() - started;
          }
        }
      }
      text = buffer;
    } else {
      text = await response.text();
      bytes = text.length;
    }
    if (stream && !text.includes('[DONE]')) return { ok: 'error', code: 'incomplete_stream', latencyMs: performance.now() - started, bytes, ttftMs };
    return { ok: 'success', latencyMs: performance.now() - started, bytes, ttftMs };
  } catch (e) {
    const latencyMs = performance.now() - started;
    if (e.name === 'AbortError') return { ok: 'timeout', code: 'client_timeout', latencyMs };
    return { ok: 'error', code: e.cause?.code || e.name || 'fetch_error', latencyMs };
  }
}

async function runMessages(key) {
  const started = performance.now();
  try {
    const response = await withTimeout(
      (signal) => fetch(`${BASE}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: args.model || 'perf-anthropic',
          max_tokens: 256,
          stream: true,
          messages: [{ role: 'user', content: 'x'.repeat(args.payloadBytes) }],
        }),
        signal,
      }),
      args.timeoutMs,
    );
    if (!response.ok) return { ok: 'error', code: `http_${response.status}`, latencyMs: performance.now() - started };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let bytes = 0;
    let ttftMs = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      buffer += decoder.decode(value, { stream: true });
      if (ttftMs === null && buffer.includes('content_block_delta')) ttftMs = performance.now() - started;
    }
    if (!buffer.includes('message_stop')) {
      return { ok: 'error', code: 'incomplete_stream', latencyMs: performance.now() - started, bytes, ttftMs };
    }
    return { ok: 'success', latencyMs: performance.now() - started, bytes, ttftMs };
  } catch (e) {
    const latencyMs = performance.now() - started;
    if (e.name === 'AbortError') return { ok: 'timeout', code: 'client_timeout', latencyMs };
    return { ok: 'error', code: e.cause?.code || e.name || 'fetch_error', latencyMs };
  }
}

async function runEmbed(key) {
  const started = performance.now();
  try {
    const response = await withTimeout(
      (signal) => fetch(`${BASE}/v1/embeddings`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: args.model || 'perf-embed', input: ['x'.repeat(args.payloadBytes)] }),
        signal,
      }),
      args.timeoutMs,
    );
    const text = await response.text();
    if (!response.ok) return { ok: 'error', code: `http_${response.status}`, latencyMs: performance.now() - started };
    return { ok: 'success', latencyMs: performance.now() - started, bytes: text.length };
  } catch (e) {
    const latencyMs = performance.now() - started;
    if (e.name === 'AbortError') return { ok: 'timeout', code: 'client_timeout', latencyMs };
    return { ok: 'error', code: e.cause?.code || e.name || 'fetch_error', latencyMs };
  }
}

async function runEcho(key) {
  const started = performance.now();
  const payload = JSON.stringify({ nonce: randomBytes(8).toString('hex'), data: 'y'.repeat(args.payloadBytes) });
  const expected = createHash('sha256').update(payload).digest('hex');
  try {
    const response = await withTimeout(
      (signal) => fetch(`${BASE}/__test/echo`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: payload,
        signal,
      }),
      args.timeoutMs,
    );
    const text = await response.text();
    if (!response.ok) return { ok: 'error', code: `http_${response.status}`, latencyMs: performance.now() - started };
    const json = JSON.parse(text);
    if (json.sha256 !== expected) return { ok: 'error', code: 'integrity_mismatch', latencyMs: performance.now() - started };
    return { ok: 'success', latencyMs: performance.now() - started, bytes: text.length };
  } catch (e) {
    const latencyMs = performance.now() - started;
    if (e.name === 'AbortError') return { ok: 'timeout', code: 'client_timeout', latencyMs };
    return { ok: 'error', code: e.cause?.code || e.name || 'fetch_error', latencyMs };
  }
}

async function oneTask(mode, key) {
  if (mode === 'chat-stream') return runChat(true, key);
  if (mode === 'chat') return runChat(false, key);
  if (mode === 'messages') return runMessages(key);
  if (mode === 'embed') return runEmbed(key);
  if (mode === 'echo') return runEcho(key);
  return runChat(true, key);
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index] * 10) / 10;
}

function summaryLine(label, values) {
  if (values.length === 0) return `${label}  —`;
  return `${label}  P50 ${percentile(values, 50)}ms  P90 ${percentile(values, 90)}ms  P95 ${percentile(values, 95)}ms  P99 ${percentile(values, 99)}ms  max ${Math.round(Math.max(...values))}ms`;
}

async function readGatewayStats(adminToken) {
  if (!adminToken) return null;
  try {
    const response = await fetch(`${BASE}/__test/stats`, { headers: { 'x-admin-token': adminToken } });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function main() {
  const key = loadKey();
  const adminToken = loadAdminToken();
  const before = await readGatewayStats(adminToken);

  console.log(`\n压测 ${BASE}  mode=${args.mode}  concurrency=${args.concurrency}  duration=${args.duration}s  payload=${args.payloadBytes}B`);
  if (args.warmup > 0) {
    console.log(`预热 ${args.warmup}s ...`);
    const warmDeadline = Date.now() + args.warmup * 1000;
    await Promise.all(Array.from({ length: Math.min(args.concurrency, 8) }, async () => {
      while (Date.now() < warmDeadline) await oneTask(pickMode(), key).catch(() => {});
    }));
    stats.total = 0; stats.success = 0; stats.error = 0; stats.timeout = 0; stats.cancelled = 0;
    stats.latencies.length = 0; stats.ttfts.length = 0; stats.errors.clear(); stats.byMode.clear(); stats.bytes = 0;
  }

  const started = Date.now();
  const deadline = started + args.duration * 1000;
  await Promise.all(Array.from({ length: args.concurrency }, async () => {
    while (Date.now() < deadline) {
      const mode = pickMode();
      // eslint-disable-next-line no-await-in-loop
      const result = await oneTask(mode, key);
      record(mode, result);
    }
  }));
  const elapsed = (Date.now() - started) / 1000;
  const after = await readGatewayStats(adminToken);

  if (!args.quiet) process.stdout.write('\n');
  const rps = stats.total / elapsed;
  const successRate = stats.total ? stats.success / stats.total : 0;

  console.log('\n──────────────── 结果 ────────────────');
  console.log(`总请求 ${stats.total}   成功 ${stats.success}   失败 ${stats.error}   超时 ${stats.timeout}   取消 ${stats.cancelled}`);
  console.log(`成功率 ${(successRate * 100).toFixed(2)}%   持续 ${elapsed.toFixed(1)}s   吞吐 ${rps.toFixed(2)} req/s   带宽 ${(stats.bytes / elapsed / 1024).toFixed(1)} KB/s`);
  console.log(summaryLine('延迟 ', stats.latencies));
  if (stats.ttfts.length > 0) console.log(summaryLine('TTFT ', stats.ttfts));

  if (stats.byMode.size > 1) {
    console.log('\n按模式：');
    for (const [mode, bucket] of [...stats.byMode.entries()].sort((a, b) => b[1].total - a[1].total)) {
      const rate = bucket.total ? (bucket.success / bucket.total) * 100 : 0;
      console.log(`  ${mode.padEnd(14)} 请求 ${String(bucket.total).padStart(5)}  成功 ${String(bucket.success).padStart(5)}  失败 ${String(bucket.error).padStart(4)}  成功率 ${rate.toFixed(1)}%`);
    }
  }

  if (stats.errors.size > 0) {
    console.log('\n错误分布：');
    for (const [code, count] of [...stats.errors.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${code.padEnd(28)} ${count}`);
    }
  }

  if (after) {
    console.log('\n网关进程：');
    console.log(`  RSS ${before?.rssMb ?? '-'} -> ${after.rssMb} MB   heapUsed ${before?.heapUsedMb ?? '-'} -> ${after.heapUsedMb} MB`);
    console.log(`  流水条数 ${before?.counts?.logs ?? '-'} -> ${after.counts.logs}   计量队列 ${JSON.stringify(after.metering)}`);
  }

  if (successRate < 0.99 || stats.timeout > 0) {
    console.error('\n未达到 99% 成功率或无超时的门槛');
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('压测异常：', e);
  process.exit(1);
});
