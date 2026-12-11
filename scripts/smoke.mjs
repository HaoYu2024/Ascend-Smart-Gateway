#!/usr/bin/env node
/**
 * 端到端冒烟测试：验证统一入口、三级身份、协议转换、流式计量与看板数据。
 *
 * 用法：
 *   node scripts/smoke.mjs --profile local
 *   node scripts/smoke.mjs --base http://127.0.0.1:3333 --key t001-u003-b007-xxxx
 *
 * 退出码 0 表示全部通过；非 0 表示存在失败项（CI 可直接使用）。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { profile: 'local', base: null, key: null, admin: null, model: null, skipUpstream: false };
  for (let i = 0; i < argv.length; i += 1) {
    switch (argv[i]) {
      case '--profile': out.profile = argv[++i]; break;
      case '--base': out.base = argv[++i]; break;
      case '--key': out.key = argv[++i]; break;
      case '--admin': out.admin = argv[++i]; break;
      case '--model': out.model = argv[++i]; break;
      case '--skip-upstream': out.skipUpstream = true; break;
      default: break;
    }
  }
  return out;
}

const results = [];
function record(name, ok, detail = '', ms = null) {
  results.push({ name, ok, detail, ms });
  const mark = ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
  console.log(`${mark} ${name}${ms != null ? ` (${ms}ms)` : ''}${detail ? `  ${detail}` : ''}`);
}

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    record(name, true, detail || '', Date.now() - started);
    return true;
  } catch (e) {
    record(name, false, e.message, Date.now() - started);
    return false;
  }
}

/**
 * 上游在公网时偶发连接超时（UND_ERR_CONNECT_TIMEOUT）会被网关如实返回 502/504。
 * 冒烟测试验证的是网关行为，不是上游可用性，因此对 5xx 做一次重试。
 */
async function fetchWithRetry(url, init = {}, retries = 1) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(url, init);
      if ([502, 503, 504].includes(response.status) && attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      return response;
    } catch (e) {
      lastError = e;
      if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw lastError || new Error('请求失败');
}

function loadKeys(profile) {
  const file = path.join(ROOT, 'data', profile, 'api-keys.json');
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8'));
}

function loadAdminToken(profile) {
  const file = path.join(ROOT, 'data', profile, 'admin-token.txt');
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8').trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const keys = loadKeys(args.profile);
  const key = args.key || keys[0]?.apiKey || process.env.SMART_GATE_KEY;
  const admin = args.admin || loadAdminToken(args.profile) || process.env.SMART_GATE_ADMIN_TOKEN;
  const base = (args.base || `http://127.0.0.1:${loadConfig({ rootDir: ROOT, profile: args.profile }).server.port}`).replace(/\/+$/, '');

  console.log(`\n昇腾智能网关冒烟测试  base=${base}  profile=${args.profile}\n`);

  if (!key) {
    console.error('缺少 API Key：请先运行 npm run seed:local，或用 --key 指定');
    process.exit(2);
  }
  if (!admin) {
    console.error('缺少管理令牌：请从 data/<profile>/admin-token.txt 读取，或用 --admin 指定');
    process.exit(2);
  }

  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const adminHeaders = { 'x-admin-token': admin, 'content-type': 'application/json' };

  await check('健康检查 /healthz', async () => {
    const r = await fetchWithRetry(`${base}/healthz`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    return `profile=${j.profile}`;
  });

  await check('未授权请求被拒绝（401）', async () => {
    const r = await fetchWithRetry(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'qwen-general', messages: [{ role: 'user', content: 'hi' }] }),
    });
    if (r.status !== 401) throw new Error(`期望 401，实际 ${r.status}`);
    const j = await r.json();
    return `code=${j.error?.code}`;
  });

  await check('伪造密钥被拒绝（401）', async () => {
    const r = await fetchWithRetry(`${base}/v1/models`, { headers: { authorization: 'Bearer t001-u003-b007-FORGED' } });
    if (r.status !== 401) throw new Error(`期望 401，实际 ${r.status}`);
    return 'ok';
  });

  let modelId = args.model;
  await check('模型列表 /v1/models', async () => {
    const r = await fetchWithRetry(`${base}/v1/models`, { headers });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (!Array.isArray(j.data) || j.data.length === 0) throw new Error('模型列表为空');
    const preferred = ['qwen-general', 'qwen-agent', 'risk-s1', 'risk-s2'];
    modelId = modelId
      || preferred.find((id) => j.data.some((m) => m.id === id))
      || j.data.find((m) => m.id !== 'embedding')?.id
      || j.data[0].id;
    return `${j.data.length} 个模型，选用 ${modelId}`;
  });

  if (!args.skipUpstream) {
    await check('OpenAI 非流式对话', async () => {
      const r = await fetchWithRetry(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: '用一句话说明什么是算力网关。' }],
          max_tokens: 120,
          temperature: 0.2,
        }),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
      const j = JSON.parse(text);
      const content = j.choices?.[0]?.message?.content || '';
      if (!content) throw new Error('返回内容为空');
      const usage = j.usage || {};
      return `model=${j.model} tokens=${usage.prompt_tokens}+${usage.completion_tokens} 用法来源=${r.headers.get('x-smart-gate-usage-source')}`;
    });

    await check('OpenAI 流式对话 + TTFT', async () => {
      const r = await fetchWithRetry(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: '数一下 1 到 5，用空格分隔。' }],
          max_tokens: 120,
          stream: true,
        }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const ct = r.headers.get('content-type') || '';
      if (!ct.includes('text/event-stream')) throw new Error(`content-type=${ct}`);
      const requestId = r.headers.get('x-request-id');
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let chunks = 0;
      let content = '';
      let leakedUsageChunk = false;
      let done = false;
      const t0 = Date.now();
      let first = null;
      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 2);
          const line = block.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') { done = true; break; }
          const json = JSON.parse(payload);
          const delta = json.choices?.[0]?.delta;
          if (json.usage && Array.isArray(json.choices) && json.choices.length === 0) leakedUsageChunk = true;
          if (delta?.content) {
            if (first == null) first = Date.now() - t0;
            content += delta.content;
          }
          chunks += 1;
        }
      }
      if (!content) throw new Error('流式内容为空');
      if (leakedUsageChunk) throw new Error('usage-only chunk 被泄露给未申请 include_usage 的客户端');
      if (!requestId) throw new Error('缺少 x-request-id，无法核对计量');
      await new Promise((resolve) => setTimeout(resolve, 350));
      const detail = await fetchWithRetry(`${base}/admin/api/requests?search=${requestId}&limit=1`, { headers: adminHeaders });
      const logJson = await detail.json();
      const row = logJson.rows?.[0];
      if (!row) throw new Error('流式请求没有写入流水');
      if (row.usageSource !== 'observed') throw new Error(`usage 来源降级为 ${row.usageSource}`);
      if (!(row.ttftMs > 0)) throw new Error('TTFT 未记录');
      return `${chunks} 个 chunk，首字 ${first}ms，落库 TTFT ${Math.round(row.ttftMs)}ms，usage=${row.inputTokens}+${row.outputTokens}`;
    });

    await check('Anthropic /v1/messages 非流式', async () => {
      const r = await fetchWithRetry(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: modelId,
          max_tokens: 128,
          messages: [{ role: 'user', content: '回复"收到"两个字即可。' }],
        }),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
      const j = JSON.parse(text);
      if (!Array.isArray(j.content)) throw new Error('缺少 content 数组');
      return `type=${j.type} stop=${j.stop_reason} usage=${j.usage?.input_tokens}+${j.usage?.output_tokens}`;
    });

    await check('Anthropic /v1/messages 流式', async () => {
      const r = await fetchWithRetry(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: modelId,
          max_tokens: 128,
          stream: true,
          messages: [{ role: 'user', content: '只回复：pong' }],
        }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      if (!text.includes('message_start')) throw new Error('缺少 message_start 事件');
      if (!text.includes('message_stop')) throw new Error('缺少 message_stop 事件');
      const events = (text.match(/^event:/gm) || []).length;
      return `${events} 个事件`;
    });

    await check('Anthropic → OpenAI 上游（跨协议）', async () => {
      // claude-haiku 是 Anthropic 原生端点；用 OpenAI 客户端请求应被转换
      const r = await fetchWithRetry(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'claude-haiku',
          messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
          max_tokens: 64,
        }),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 300)}`);
      const j = JSON.parse(text);
      if (!j.choices?.[0]?.message) throw new Error('响应缺少 choices');
      return `finish=${j.choices[0].finish_reason}`;
    });

    await check('跨协议工具调用（OpenAI 客户端 → Anthropic 上游）', async () => {
      const r = await fetchWithRetry(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'claude-haiku',
          max_tokens: 256,
          messages: [{ role: 'user', content: 'What is the weather in Beijing? Use the tool.' }],
          tools: [{
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get current weather for a city',
              parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            },
          }],
          tool_choice: 'auto',
        }),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 300)}`);
      const j = JSON.parse(text);
      const calls = j.choices?.[0]?.message?.tool_calls;
      if (!calls || calls.length === 0) throw new Error('上游未返回 tool_calls（可能是模型未选择工具）');
      return `${calls[0].function.name}(${calls[0].function.arguments})`;
    });

    await check('Embeddings', async () => {
      const r = await fetchWithRetry(`${base}/v1/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'embedding', input: ['你好', 'hello'] }),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
      const j = JSON.parse(text);
      if (!j.data?.[0]?.embedding) throw new Error('缺少向量');
      return `dim=${j.data[0].embedding.length}`;
    });
  }

  await check('Anthropic 模型列表形状', async () => {
    const r = await fetchWithRetry(`${base}/v1/models`, { headers: { 'x-api-key': key } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (!Array.isArray(j.data) || j.has_more === undefined) throw new Error('不是 Anthropic 形状');
    return `has_more=${j.has_more}`;
  });

  await check('count_tokens 估算', async () => {
    const r = await fetchWithRetry(`${base}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: '这是一段用于估算 token 的中文文本。' }] }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (!Number.isFinite(j.input_tokens)) throw new Error('缺少 input_tokens');
    return `input_tokens=${j.input_tokens}`;
  });

  await check('管理总览接口', async () => {
    const r = await fetchWithRetry(`${base}/admin/api/overview?window=24h`, { headers: adminHeaders });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (!j.kpis || j.kpis.requests === undefined) throw new Error('缺少 KPI');
    return `24h 请求 ${j.kpis.requests}，成功率 ${(j.kpis.successRate * 100).toFixed(2)}%，P95 TTFT ${j.kpis.p95TtftMs}ms`;
  });

  await check('管理鉴权拒绝无效令牌', async () => {
    const r = await fetchWithRetry(`${base}/admin/api/overview`, { headers: { 'x-admin-token': 'wrong' } });
    if (r.status !== 401) throw new Error(`期望 401，实际 ${r.status}`);
    return 'ok';
  });

  await check('流水已写入计量库', async () => {
    await new Promise((r) => setTimeout(r, 400)); // 等待批量落盘
    const r = await fetchWithRetry(`${base}/admin/api/requests?limit=5`, { headers: adminHeaders });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (!j.rows?.length) throw new Error('没有流水');
    const latest = j.rows[0];
    if (!latest.tenantId || !latest.businessId) throw new Error('流水缺少三级身份');
    return `最新流水 ${latest.requestId.slice(0, 8)} status=${latest.status} ttft=${latest.ttftMs ?? '-'}ms`;
  });

  await check('导出 CSV', async () => {
    const r = await fetchWithRetry(`${base}/admin/api/export?kind=usage&group_by=business&format=csv&window=24h`, { headers: adminHeaders });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (!text.startsWith('key,')) throw new Error('CSV 表头异常');
    return `${text.trim().split('\n').length - 1} 行`;
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) {
    console.log('失败项：');
    for (const item of failed) console.log(`  - ${item.name}: ${item.detail}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('冒烟测试异常终止：', e);
  process.exit(1);
});
