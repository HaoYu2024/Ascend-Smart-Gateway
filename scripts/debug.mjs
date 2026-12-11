#!/usr/bin/env node
/**
 * 调测沙盒命令行（代码调测的零依赖入口）。
 *
 * 用途：CI / 运维脚本 / 智能体在没有浏览器时，也能以任意身份跑一次模型调测，
 * 并把结果与性能数据落到 stdout（或 --json 给下游程序解析）。
 *
 * 用法：
 *   node scripts/debug.mjs --profile local                       # 看场景目录与选项
 *   node scripts/debug.mjs --profile local --scenario chat --prompt "你好"
 *   node scripts/debug.mjs --profile local --scenario chat --prompt "你好" \
 *        --tenant t001 --user u003 --business b007 --model qwen-general --no-stream
 *   node scripts/debug.mjs --profile local --scenario batch --count 4 --batch-size 2
 *   node scripts/debug.mjs --profile local --scenario route-preview --prompt "预演"
 *   node scripts/debug.mjs --profile local --history 5
 *   node scripts/debug.mjs --profile local --grant key_xxx --enable
 *   node scripts/debug.mjs --base http://127.0.0.1:3333 --key <令牌> --scenario chat --prompt hi --json
 *
 * 令牌来源（优先级从高到低）：--key > SMART_GATE_ADMIN_TOKEN > data/<profile>/admin-token.txt
 * 退出码：0 成功；1 调测执行失败（上游报错/超时）；2 参数或令牌错误。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDebugClient } from '../src/debug/sdk.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const args = {
    profile: process.env.SMART_GATE_PROFILE || 'local',
    base: null,
    key: null,
    scenario: null,
    model: null,
    endpoint: null,
    tenant: null,
    user: null,
    business: null,
    prompt: null,
    system: null,
    stream: true,
    json: false,
    history: null,
    detail: null,
    grant: null,
    revoke: null,
    enable: true,
    clear: false,
    stats: false,
    list: false,
    help: false,
    params: {},
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--profile': args.profile = next(); break;
      case '--base': args.base = next(); break;
      case '--key': case '--token': args.key = next(); break;
      case '--scenario': case '-s': args.scenario = next(); break;
      case '--model': case '-m': args.model = next(); break;
      case '--endpoint': args.endpoint = next(); break;
      case '--tenant': case '--tenant-id': args.tenant = next(); break;
      case '--user': case '--user-id': args.user = next(); break;
      case '--business': case '--business-id': args.business = next(); break;
      case '--prompt': case '-p': args.prompt = next(); break;
      case '--system': args.system = next(); break;
      case '--stream': args.stream = true; break;
      case '--no-stream': args.stream = false; break;
      case '--json': args.json = true; break;
      case '--history': args.history = Number(next()) || 10; break;
      case '--detail': args.detail = next(); break;
      case '--grant': args.grant = next(); break;
      case '--revoke': args.revoke = next(); break;
      case '--enable': args.enable = true; break;
      case '--disable': args.enable = false; break;
      case '--clear': args.clear = true; break;
      case '--stats': args.stats = true; break;
      case '--list': case '-l': args.list = true; break;
      case '--param': {
        const pair = next() || '';
        const index = pair.indexOf('=');
        if (index <= 0) throw new Error(`--param 需要 key=value 形式：${pair}`);
        args.params[pair.slice(0, index)] = coerceCliValue(pair.slice(index + 1));
        break;
      }
      case '--help': case '-h': args.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    }
  }
  return args;
}

function coerceCliValue(raw) {
  const text = String(raw);
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text !== '' && Number.isFinite(Number(text)) && /^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

function usage() {
  return [
    '调测沙盒 CLI',
    '',
    '用法: node scripts/debug.mjs [选项]',
    '',
    '  --profile <local|blank|perf>  读取哪个 profile 的端口与管理员令牌（默认 local）',
    '  --base <url>                  直接指定网关地址（默认按 profile 端口拼装）',
    '  --key <token>                 管理令牌 / 被授权调测的 API Key',
    '  --list                        列出场景目录与可模拟的身份/模型',
    '  --scenario <id>               要执行的场景（chat / route-preview / batch / protocol-convert ...）',
    '  --model <id>                  逻辑模型 ID',
    '  --tenant / --user / --business  模拟的身份（留空取默认）',
    '  --prompt <text>               用户消息',
    '  --system <text>               System 提示',
    '  --no-stream                   非流式（默认流式）',
    '  --param key=value             透传场景参数（可重复）',
    '  --json                        输出完整 JSON（给下游程序）',
    '  --history [n]                 查看最近 n 条调测历史',
    '  --detail <runId>              查看某条历史详情',
    '  --stats                       查看近 7 天统计',
    '  --grant <keyId> / --revoke <keyId>  授权 / 取消授权某个 API Key',
    '  --clear                       清空调测历史（仅平台管理员）',
    '',
    '示例:',
    '  node scripts/debug.mjs --profile local --list',
    '  node scripts/debug.mjs --profile local -s chat -p "你好" -m qwen-general --no-stream',
    '  node scripts/debug.mjs --profile local -s batch -p "压测" --param count=4 --param batchSize=2',
  ].join('\n');
}

function resolveToken(args) {
  if (args.key) return args.key;
  if (process.env.SMART_GATE_ADMIN_TOKEN) return process.env.SMART_GATE_ADMIN_TOKEN;
  const file = path.join(ROOT, 'data', args.profile, 'admin-token.txt');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  throw new Error(`找不到管理员令牌：请传 --key，或确认 ${file} 存在`);
}

/** profile → 默认端口（与 README「端口规划」一致） */
function resolveBase(args) {
  if (args.base) return args.base.replace(/\/+$/, '');
  const ports = { local: 3333, blank: 3334, perf: 18080 };
  const port = ports[args.profile] || 3333;
  return `http://127.0.0.1:${port}`;
}

function fmt(value, digits = 1) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : value.toFixed(digits);
  }
  return String(value);
}

function printCatalog(catalog) {
  console.log(`\n调测沙盒 · ${catalog.profile} · v${catalog.version || '—'} · 运行身份 ${catalog.actor.name}（${catalog.actor.via}）`);
  console.log(`限额：超时 ${catalog.limits.timeoutMs}ms · 批上限 ${catalog.limits.maxBatchSize} · 并发 ${catalog.limits.maxConcurrency}\n`);
  for (const group of catalog.groups) {
    console.log(`[${group}]`);
    for (const scenario of catalog.scenarios.filter((item) => item.group === group)) {
      console.log(`  ${scenario.id.padEnd(18)} ${scenario.title}  — ${scenario.description}`);
    }
  }
  const models = catalog.options.models.map((model) => `${model.id}(${model.endpoints.length} 端点)`);
  console.log(`\n可用模型：${models.join(', ') || '（无）'}`);
  const tenants = catalog.options.tenants.map((tenant) => tenant.id);
  console.log(`可模拟租户：${tenants.join(', ') || '（无）'}`);
  console.log(`默认身份：${catalog.defaults.tenantId || '—'} / ${catalog.defaults.userId || '—'} / ${catalog.defaults.businessId || '—'}`);
  console.log('');
}

function printRun(result) {
  const { run, result: payload } = result;
  console.log('');
  console.log(`运行 ${run.id}  ${run.status === 'success' ? '✔ 成功' : '✘ 失败'}  ${run.scenarioTitle}（${run.scenarioId}）`);
  console.log(`身份：${run.identity.tenantId} / ${run.identity.userId} / ${run.identity.businessId}`);
  if (run.model) console.log(`模型：${run.model.id} → ${run.model.backendModel}（${run.model.protocol}）`);
  if (run.endpoint) console.log(`端点：${run.endpoint.id}  ${run.endpoint.baseUrl}`);
  if (run.error) console.log(`错误：${run.error.code}  ${run.error.message}`);
  const perf = payload.perf || {};
  console.log('');
  console.log('性能');
  console.log(`  首字 TTFT     : ${fmt(perf.ttftMs)} ms`);
  console.log(`  响应头 TTFB   : ${fmt(perf.ttfbMs)} ms`);
  console.log(`  端到端        : ${fmt(perf.latencyMs)} ms`);
  console.log(`  生成阶段      : ${fmt(perf.generationMs)} ms`);
  console.log(`  Token 输入/输出: ${fmt(perf.inputTokens)} / ${fmt(perf.outputTokens)}（${perf.usageSource || '—'}）`);
  console.log(`  输出速率      : ${fmt(perf.tokensPerSecond, 2)} token/s`);
  const content = payload.output && payload.output.content;
  if (content) {
    console.log('\n回答');
    console.log(content.split('\n').map((line) => `  ${line}`).join('\n'));
  }
  const aggregate = payload.output && payload.output.aggregate;
  if (aggregate && aggregate.requests) {
    console.log('\n批聚合');
    console.log(`  请求 ${aggregate.requests} · 成功 ${aggregate.successes} · 成功率 ${fmt((aggregate.successRate || 0) * 100, 1)}%`);
    console.log(`  墙钟 ${fmt(aggregate.wallMs)}ms · ${fmt(aggregate.requestsPerSecond, 2)} req/s · ${fmt(aggregate.tokensPerSecond, 2)} token/s`);
    console.log(`  TTFT p50/p95 ${fmt(aggregate.ttft?.p50)} / ${fmt(aggregate.ttft?.p95)} ms`);
    console.log(`  端到端 p95 ${fmt(aggregate.latency?.p95)} ms`);
  }
  const trace = payload.trace || [];
  if (trace.length) {
    console.log('\n阶段');
    for (const entry of trace) {
      console.log(`  +${String(entry.at).padStart(7)}ms  ${entry.name}`);
    }
  }
  console.log('');
}

function printHistory(payload) {
  console.log(`\n调测历史（共 ${payload.total} 条，显示 ${payload.runs.length} 条）`);
  console.log('时间                 场景              状态    身份                   模型            TTFT     端到端    ID');
  for (const item of payload.runs) {
    console.log([
      (item.createdAt || '').padEnd(20),
      String(item.scenarioId).padEnd(17),
      String(item.status).padEnd(7),
      `${item.tenantId || '-'}/${item.userId || '-'}/${item.businessId || '-'}`.padEnd(22),
      String(item.modelId || '-').padEnd(15),
      `${fmt(item.ttftMs)}`.padStart(8),
      `${fmt(item.latencyMs)}`.padStart(9),
      item.id,
    ].join(' '));
  }
  console.log('');
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (args.help) {
    console.log(usage());
    return;
  }
  let client;
  try {
    client = createDebugClient({ baseUrl: resolveBase(args), token: resolveToken(args) });
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }

  try {
    if (args.list || (!args.scenario && !args.history && !args.stats && !args.detail && !args.grant && !args.revoke && !args.clear)) {
      const catalog = await client.catalog();
      if (args.json) console.log(JSON.stringify(catalog, null, 2));
      else printCatalog(catalog);
      return;
    }
    if (args.stats) {
      const stats = await client.stats();
      if (args.json) {
        console.log(JSON.stringify(stats, null, 2));
      } else {
        const s = stats.stats;
        console.log(`\n近 ${s.sinceDays} 天：${s.total} 次调测 · 成功率 ${s.successRate === null ? '—' : `${(s.successRate * 100).toFixed(1)}%`} · 平均 TTFT ${fmt(s.avgTtftMs)}ms`);
        for (const item of s.byScenario) console.log(`  ${item.scenarioId.padEnd(18)} ${item.runs} 次  最近 ${item.lastAt}`);
        console.log('');
      }
      return;
    }
    if (args.history) {
      const payload = await client.runs({ limit: args.history });
      if (args.json) console.log(JSON.stringify(payload, null, 2));
      else printHistory(payload);
      return;
    }
    if (args.detail) {
      const detail = await client.runDetail(args.detail);
      console.log(JSON.stringify(detail, null, 2));
      return;
    }
    if (args.grant || args.revoke) {
      const keyId = args.grant || args.revoke;
      const result = await client.grant(keyId, Boolean(args.grant) && args.enable !== false);
      if (args.json) console.log(JSON.stringify(result, null, 2));
      else console.log(`${result.key.debugEnabled ? '已授权' : '已取消'}调测：${result.key.id}（${result.key.maskedKey}）`);
      return;
    }
    if (args.clear) {
      const removed = await client.clearRuns();
      console.log(`已删除 ${removed.removed} 条调测历史`);
      return;
    }

    const params = { ...args.params };
    if (args.prompt !== null) params.prompt = args.prompt;
    if (args.system !== null) params.system = args.system;
    if (!('stream' in params)) params.stream = args.stream;
    const identity = {
      ...(args.tenant ? { tenantId: args.tenant } : {}),
      ...(args.user ? { userId: args.user } : {}),
      ...(args.business ? { businessId: args.business } : {}),
    };
    const payload = {
      scenarioId: args.scenario,
      params,
      ...(Object.keys(identity).length ? { identity } : {}),
      ...(args.model ? { modelId: args.model } : {}),
      ...(args.endpoint ? { endpointId: args.endpoint } : {}),
      stream: args.stream,
    };
    const result = await client.run(payload);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else printRun(result);
    if (!result.ok) process.exitCode = 1;
  } catch (e) {
    console.error(`\n调测失败：${e.message}${e.code ? `（${e.code}）` : ''}`);
    if (e.status === 401 || e.status === 403) {
      console.error('提示：令牌需要是平台管理员、租户管理者，或已在看板中被授权调测的 API Key。');
    }
    process.exitCode = e.status && e.status < 500 ? 2 : 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
