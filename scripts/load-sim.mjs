#!/usr/bin/env node
/**
 * 用户平台流量模拟器。
 *
 * 用真实业务形态的流量验证网关：多轮智能体、实时风控、知识库检索、批量分类，
 * 并包含少量鉴权失败、模型不存在与客户端中断，用于校验计量与错误归集。
 *
 * 用法：
 *   node scripts/load-sim.mjs --profile local --duration 30 --concurrency 12
 *   node scripts/load-sim.mjs --profile local --scenario agent --max 40
 *   node scripts/load-sim.mjs --profile local --base http://127.0.0.1:3333 --key t001-u003-b007-xxx
 */
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.mjs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = {
    profile: 'local', base: null, duration: 20, concurrency: 8,
    max: 400, scenario: null, key: null, quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile') out.profile = argv[++i];
    else if (arg === '--base') out.base = argv[++i];
    else if (arg === '--duration') out.duration = Number(argv[++i]);
    else if (arg === '--concurrency') out.concurrency = Number(argv[++i]);
    else if (arg === '--max') out.max = Number(argv[++i]);
    else if (arg === '--scenario') out.scenario = argv[++i];
    else if (arg === '--key') out.key = argv[++i];
    else if (arg === '--quiet') out.quiet = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const BASE = (args.base || `http://127.0.0.1:${loadConfig({ rootDir: ROOT, profile: args.profile }).server.port}`).replace(/\/+$/, '');

function loadKeys() {
  const file = path.join(ROOT, 'data', args.profile, 'api-keys.json');
  if (!existsSync(file)) {
    console.error(`找不到演示密钥: ${file}，请先运行 npm run seed:local`);
    process.exit(2);
  }
  return JSON.parse(readFileSync(file, 'utf8'));
}

const keys = loadKeys();
const keyByBusiness = new Map(keys.map((k) => [k.businessId, k]));

function authKey(businessId) {
  return args.key && !businessId ? args.key : (keyByBusiness.get(businessId)?.apiKey || args.key || keys[0].apiKey);
}

/* ------------------------------------------------------------------ */

const PROMPTS = {
  agent: [
    '帮我查一下 3 号楼会议室今天下午的占用情况，如果空闲就预订两小时。',
    '上一个问题里，如果 3 号楼没有空会议室，优先推荐 5 号楼。',
    '把刚才的结论整理成一段给行政同事的邮件正文。',
  ],
  risk: [
    '交易金额 12800 元，收款方为新注册账户，近 10 分钟有 4 次密码错误，请判断风险等级并给出理由。',
    '同一设备 3 分钟内登录 5 个不同账户，交易金额均在 500 元以下，判断是否为团伙行为。',
  ],
  kb: [
    '根据《园区企业扶持政策（2026 版）》，研发投入超过 500 万元的企业可以申请哪些补贴？请引用条款。',
    '对比 2025 与 2026 年的租金减免政策，列出主要变化点。',
  ],
  summary: [
    '请把下面这段市民来电记录压缩成 80 字以内的工作摘要，并标注工单类型：来电人反映小区门口夜间施工噪音持续一周，多次与物业沟通未果，希望相关部门介入处理。',
  ],
  classify: [
    '垃圾短信判定：恭喜您获得一等奖，点击链接领取 5000 元现金红包。',
    '垃圾短信判定：您的水费账单已生成，请登录市民服务 App 查看。',
  ],
};

const SCENARIOS = {
  agent: { businessId: 'b007', model: 'qwen-agent', weight: 3, stream: true, maxTokens: 400, prompt: 'agent', tools: true },
  risk: { businessId: 'b001', model: 'risk-s1', weight: 4, stream: false, maxTokens: 40, prompt: 'risk' },
  kb: { businessId: 'b003', model: 'qwen-general', weight: 2, stream: true, maxTokens: 500, prompt: 'kb' },
  embed: { businessId: 'b003', model: 'embedding', weight: 1, embedding: true, prompt: 'kb' },
  summary: { businessId: 'b009', model: 'qwen-general', weight: 1, stream: false, maxTokens: 300, prompt: 'summary' },
  classify: { businessId: 'b012', model: 'risk-s2', weight: 2, stream: false, maxTokens: 30, prompt: 'classify' },
};

const WEATHER_TOOL = [{
  type: 'function',
  function: {
    name: 'get_meeting_room',
    description: '查询指定楼宇的会议室占用情况',
    parameters: { type: 'object', properties: { building: { type: 'string' }, date: { type: 'string' } }, required: ['building'] },
  },
}];

const stats = {
  total: 0, success: 0, error: 0, cancelled: 0,
  latencies: [], ttfts: [], inputTokens: 0, outputTokens: 0,
  byScenario: new Map(),
  errors: new Map(),
};

function recordScenario(name, ok, latency, ttft, input, output) {
  const entry = stats.byScenario.get(name) || { total: 0, success: 0, error: 0, cancelled: 0, tokens: 0 };
  entry.total += 1;
  if (ok === 'success') entry.success += 1;
  else if (ok === 'cancelled') entry.cancelled += 1;
  else entry.error += 1;
  entry.tokens += (input || 0) + (output || 0);
  stats.byScenario.set(name, entry);
}

function pickScenario() {
  if (args.scenario && SCENARIOS[args.scenario]) return [args.scenario, SCENARIOS[args.scenario]];
  const entries = Object.entries(SCENARIOS);
  const total = entries.reduce((sum, [, s]) => sum + s.weight, 0);
  let r = Math.random() * total;
  for (const [name, scenario] of entries) {
    r -= scenario.weight;
    if (r <= 0) return [name, scenario];
  }
  return entries[0];
}

function pickPrompt(scenario) {
  const list = PROMPTS[scenario.prompt] || PROMPTS.agent;
  return list[Math.floor(Math.random() * list.length)];
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

async function runEmbedding(scenario, key) {
  const started = Date.now();
  const response = await fetch(`${BASE}/v1/embeddings`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: scenario.model, input: [pickPrompt(scenario)] }),
  });
  const body = await response.json().catch(() => ({}));
  const latency = Date.now() - started;
  if (!response.ok) {
    return { ok: 'error', latency, code: body?.error?.code || `http_${response.status}` };
  }
  return {
    ok: 'success', latency, ttft: null,
    input: body.usage?.prompt_tokens || 0, output: 0,
  };
}

async function runChat(scenario, key) {
  const messages = [
    { role: 'system', content: '你是一个简洁、准确的企业级助手。' },
    { role: 'user', content: pickPrompt(scenario) },
  ];
  const body = {
    model: scenario.model,
    messages,
    max_tokens: scenario.maxTokens,
    stream: scenario.stream,
  };
  if (scenario.tools) body.tools = WEATHER_TOOL;

  const started = Date.now();
  const controller = new AbortController();
  const cancelAfterMs = Math.random() < 0.02 ? 900 + Math.random() * 800 : null;
  if (cancelAfterMs) setTimeout(() => controller.abort(), cancelAfterMs);

  let response;
  try {
    response = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    if (e.name === 'AbortError') return { ok: 'cancelled', latency: Date.now() - started, code: 'client_aborted' };
    return { ok: 'error', latency: Date.now() - started, code: 'network_error' };
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let code = `http_${response.status}`;
    try {
      code = JSON.parse(text)?.error?.code || code;
    } catch {
      /* ignore */
    }
    return { ok: 'error', latency: Date.now() - started, code };
  }

  if (!scenario.stream) {
    const json = await response.json().catch(() => ({}));
    return {
      ok: 'success',
      latency: Date.now() - started,
      ttft: null,
      input: json.usage?.prompt_tokens || 0,
      output: json.usage?.completion_tokens || 0,
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let ttft = null;
  let content = '';
  let usage = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const line = block.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          const delta = json.choices?.[0]?.delta;
          if (delta?.content) {
            if (ttft == null) ttft = Date.now() - started;
            content += delta.content;
          }
          if (json.usage) usage = json.usage;
        } catch {
          /* ignore */
        }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      return { ok: 'cancelled', latency: Date.now() - started, ttft, input: 0, output: 0, code: 'client_aborted' };
    }
    return { ok: 'error', latency: Date.now() - started, code: 'stream_error' };
  }
  return {
    ok: 'success',
    latency: Date.now() - started,
    ttft,
    input: usage?.prompt_tokens || 0,
    output: usage?.completion_tokens || Math.max(1, Math.round(content.length / 3)),
  };
}

async function badAuth() {
  const response = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer t000-u000-b000-invalid', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen-general', messages: [{ role: 'user', content: 'hello' }] }),
  });
  await response.text().catch(() => '');
  return { ok: 'error', latency: 0, code: 'invalid_api_key' };
}

async function unknownModel(key) {
  const response = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'not-a-real-model', messages: [{ role: 'user', content: 'hello' }] }),
  });
  await response.text().catch(() => '');
  return { ok: 'error', latency: 0, code: 'model_not_found' };
}

async function oneRequest() {
  const [name, scenario] = pickScenario();
  if (Math.random() < 0.01) {
    const result = await badAuth();
    applyResult('auth', result);
    return;
  }
  if (Math.random() < 0.01) {
    const result = await unknownModel(authKey(null));
    applyResult('unknown-model', result);
    return;
  }
  const key = authKey(scenario.businessId);
  const result = scenario.embedding ? await runEmbedding(scenario, key) : await runChat(scenario, key);
  applyResult(name, result);
}

function applyResult(name, result) {
  stats.total += 1;
  if (result.ok === 'success') stats.success += 1;
  else if (result.ok === 'cancelled') stats.cancelled += 1;
  else {
    stats.error += 1;
    stats.errors.set(result.code, (stats.errors.get(result.code) || 0) + 1);
  }
  if (result.latency) stats.latencies.push(result.latency);
  if (result.ttft) stats.ttfts.push(result.ttft);
  stats.inputTokens += result.input || 0;
  stats.outputTokens += result.output || 0;
  recordScenario(name, result.ok, result.latency, result.ttft, result.input, result.output);
  if (!args.quiet) {
    const mark = result.ok === 'success' ? '·' : result.ok === 'cancelled' ? 'x' : '!';
    process.stdout.write(mark);
  }
}

async function worker(deadline) {
  while (Date.now() < deadline && stats.total < args.max) {
    try {
      await oneRequest();
    } catch (e) {
      stats.total += 1;
      stats.error += 1;
      stats.errors.set(e.name || 'exception', (stats.errors.get(e.name || 'exception') || 0) + 1);
    }
  }
}

async function main() {
  console.log(`\n模拟用户平台流量 → ${BASE}`);
  console.log(`并发 ${args.concurrency}，时长 ${args.duration}s，上限 ${args.max} 次请求${args.scenario ? `，场景 ${args.scenario}` : ''}\n`);

  const started = Date.now();
  const deadline = started + args.duration * 1000;
  await Promise.all(Array.from({ length: args.concurrency }, () => worker(deadline)));
  const elapsed = (Date.now() - started) / 1000;

  if (!args.quiet) process.stdout.write('\n');
  const successRate = stats.total ? stats.success / stats.total : 0;
  console.log('──────────────── 汇总 ────────────────');
  console.log(`总请求      ${stats.total}   成功 ${stats.success}   失败 ${stats.error}   取消 ${stats.cancelled}`);
  console.log(`成功率      ${(successRate * 100).toFixed(2)}%   吞吐 ${(stats.total / elapsed).toFixed(2)} req/s`);
  console.log(`时延        P50 ${percentile(stats.latencies, 50)}ms   P95 ${percentile(stats.latencies, 95)}ms`);
  console.log(`TTFT        P50 ${percentile(stats.ttfts, 50)}ms   P95 ${percentile(stats.ttfts, 95)}ms（${stats.ttfts.length} 个流式样本）`);
  console.log(`Token       输入 ${stats.inputTokens}   输出 ${stats.outputTokens}   合计 ${stats.inputTokens + stats.outputTokens}`);

  console.log('\n按场景：');
  for (const [name, entry] of [...stats.byScenario.entries()].sort((a, b) => b[1].total - a[1].total)) {
    const rate = entry.total ? (entry.success / entry.total) * 100 : 0;
    console.log(`  ${name.padEnd(14)} 请求 ${String(entry.total).padStart(4)}  成功 ${String(entry.success).padStart(4)}  失败 ${String(entry.error).padStart(3)}  取消 ${String(entry.cancelled).padStart(3)}  成功率 ${rate.toFixed(1).padStart(5)}%  Token ${entry.tokens}`);
  }
  if (stats.errors.size > 0) {
    console.log('\n错误分布：');
    for (const [code, count] of [...stats.errors.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${code.padEnd(24)} ${count}`);
    }
  }
  console.log('');

  if (successRate < 0.9 && stats.total > 5) {
    console.error('成功率低于 90%，请检查上游可用性');
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('模拟器异常：', e);
  process.exit(1);
});
