#!/usr/bin/env node
/**
 * 网关附加开销测量。
 *
 * 方法：在 127.0.0.1 启动一个固定时延的桩上游（5ms 返回固定 JSON），
 * 分别「直连桩」与「经网关」，交替采样。桩消除了模型生成时间与公网抖动，
 * 因此差值即为网关自身附加开销：HTTP 解析、三级身份鉴权、模型路由、
 * 上游转发、响应回写、计量入队（不写盘）。
 *
 *   node scripts/bench.mjs --profile local --samples 30
 *
 * 说明：该数字是「网关处理开销」，不含真实推理时间；
 * 端到端时延仍以上游推理为主。生产验收需在本地 vLLM-Ascend 上重跑。
 */
import http from 'node:http';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { profile: 'local', samples: 30, base: null, delayMs: 5 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--samples') out.samples = Number(argv[++i]);
    else if (argv[i] === '--base') out.base = argv[++i];
    else if (argv[i] === '--delay') out.delayMs = Number(argv[++i]);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
loadEnvFiles({ rootDir: ROOT, profile: args.profile });
const config = loadConfig({ rootDir: ROOT, profile: args.profile });
args.base ??= `http://127.0.0.1:${config.server.port}`;
const db = openDatabase({ file: config.storage.path });
const store = new Store(db, config);

const MODEL_ID = 'bench-local';
const ENDPOINT_ID = 'ep-bench-local';

function startStub() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'bench-1',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'bench-local',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 },
          }));
        }, args.delayMs);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function post(url, headers, body) {
  const started = performance.now();
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { ms: performance.now() - started, status: response.status, text };
}

async function main() {
  const keysFile = path.join(config.dataDir, 'api-keys.json');
  if (!existsSync(keysFile)) {
    console.error(`找不到演示密钥 ${keysFile}`);
    process.exit(2);
  }
  const clientKey = JSON.parse(readFileSync(keysFile, 'utf8'))[0].apiKey;

  const stub = await startStub();
  const stubPort = stub.address().port;
  const stubBase = `http://127.0.0.1:${stubPort}/v1`;

  store.upsertModel({
    id: MODEL_ID,
    backendModel: 'bench-local-model',
    protocol: 'openai',
    engine: 'bench-stub',
    hardware: 'local',
    description: '仅用于开销测量的本地桩模型',
    aliases: [],
    enabled: true,
  });
  store.upsertEndpoint({
    id: ENDPOINT_ID,
    modelId: MODEL_ID,
    baseUrl: stubBase,
    protocol: 'openai',
    apiKey: 'stub-key',
    weight: 100,
    enabled: true,
  });

  const body = { model: MODEL_ID, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 };
  console.log(`\n网关附加开销测量（桩上游固定时延 ${args.delayMs}ms，样本 ${args.samples}）`);
  console.log(`直连 ${stubBase}/chat/completions  <->  网关 ${args.base}/v1/chat/completions\n`);

  const direct = [];
  const proxied = [];
  for (let i = 0; i < args.samples; i += 1) {
    const d = await post(`${stubBase}/chat/completions`, { authorization: 'Bearer stub-key' }, body);
    const g = await post(`${args.base}/v1/chat/completions`, { authorization: `Bearer ${clientKey}` }, body);
    if (d.status !== 200 || g.status !== 200) {
      console.error(`第 ${i + 1} 次采样失败：direct=${d.status} gateway=${g.status}`);
      console.error(`  ${(g.text || '').slice(0, 200)}`);
      process.exitCode = 1;
      break;
    }
    direct.push(d.ms);
    proxied.push(g.ms);
    if (i % 5 === 0) {
      process.stdout.write(`#${String(i + 1).padStart(2)} ${d.ms.toFixed(1)}ms / ${g.ms.toFixed(1)}ms  \n`);
    }
  }

  try {
    store.deleteModel(MODEL_ID);
  } catch {
    /* ignore */
  }
  stub.close();

  if (proxied.length === 0) {
    db.close();
    return;
  }

  const delta = proxied.map((v, i) => v - direct[i]);
  const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  console.log('\n---------------- 结果 ----------------');
  console.log(`直连桩    P50 ${percentile(direct, 50).toFixed(2)}ms   P95 ${percentile(direct, 95).toFixed(2)}ms`);
  console.log(`经网关    P50 ${percentile(proxied, 50).toFixed(2)}ms   P95 ${percentile(proxied, 95).toFixed(2)}ms`);
  console.log(`附加开销  P50 ${percentile(delta, 50).toFixed(2)}ms   P95 ${percentile(delta, 95).toFixed(2)}ms   mean ${mean(delta).toFixed(2)}ms`);
  console.log('\n该开销包含：请求体解析、三级身份鉴权、模型/端点解析、上游转发、响应回写、计量入队；');
  console.log('不包含：真实模型推理时间、磁盘写入（流水按 200ms 批量提交）。\n');
  db.close();
}

main().catch((e) => {
  console.error(e);
  try {
    db.close();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
