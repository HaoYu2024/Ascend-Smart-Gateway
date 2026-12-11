#!/usr/bin/env node
/**
 * 出站 sink 一致性验收（客户二次开发自检）。
 *
 *   node scripts/conformance.mjs --sink ./sinks/my-pg.mjs
 *   node scripts/conformance.mjs --sink ./sinks/my-pg.mjs --profile blank --verbose
 *
 * 它只回答一个问题：**这个 sink 能不能接进网关而不把网关拖坏。**
 * 检查项与 tests/sink-contract.test.mjs 对应，但面向"客户自己的实现"，
 * 不需要跑整套测试框架，也不需要网关在运行。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { loadSink, SinkManager } from '../src/sink/manager.mjs';
import { assertSink, SINK_PORT_VERSION } from '../src/sink/port.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { sink: null, profile: 'blank', verbose: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--sink') out.sink = argv[++i];
    else if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--verbose') out.verbose = true;
    else if (argv[i] === '--help' || argv[i] === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.sink) {
  console.log(`出站 sink 一致性验收 v${SINK_PORT_VERSION}

用法:
  node scripts/conformance.mjs --sink <模块路径> [--profile blank] [--verbose]

说明:
  模块需默认导出一个满足 src/sink/port.mjs 的实例（或类）。
  验收通过不代表对端库表结构正确，只代表契约行为正确。`);
  process.exit(args.help ? 0 : 2);
}

const results = [];
async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '', ms: Date.now() - started });
  } catch (e) {
    results.push({ name, ok: false, detail: e?.message || String(e), ms: Date.now() - started });
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** 一个最小的假存储：只实现出站需要的三个方法 */
function fakeStore() {
  let cursor = 0;
  return {
    getSinkCursor: () => cursor,
    setSinkCursor: (_id, value) => {
      cursor = value;
      return value;
    },
    listUndeliveredLogs: () => [],
    get cursor() {
      return cursor;
    },
  };
}

const sample = (i) => ({
  requestId: `conformance-${Date.now()}-${i}`,
  localId: i,
  tenantId: 't-conformance',
  userId: 'u-conformance',
  businessId: 'b-conformance',
  modelId: 'm-conformance',
  status: 'success',
  inputTokens: 10,
  outputTokens: 5,
  latencyMs: 123,
  createdAt: new Date().toISOString(),
  dataSource: 'conformance',
});

let sink = null;

await check('模块可加载且满足端口契约', async () => {
  loadEnvFiles({ rootDir: ROOT, profile: args.profile });
  const config = loadConfig({ rootDir: ROOT, profile: args.profile });
  config.backfill.sink = args.sink;
  config.backfill.enabled = true;
  sink = assertSink(await loadSink(config, { rootDir: ROOT }), args.sink);
  const info = sink.describe();
  return `id=${info.id} type=${info.type}`;
});

await check('ensure() 建连成功', async () => {
  assert(sink, 'sink 未加载');
  await sink.ensure?.();
  return 'ok';
});

await check('write() 接受单条流水', async () => {
  assert(sink, 'sink 未加载');
  await sink.write([sample(1)], { timeoutMs: 5000 });
  return 'ok';
});

await check('重复投递不破坏连接（至少一次语义）', async () => {
  assert(sink, 'sink 未加载');
  const entry = sample(2);
  await sink.write([entry], { timeoutMs: 5000 });
  await sink.write([entry], { timeoutMs: 5000 });
  return 'ok';
});

await check('经框架引擎投递：批量 + 游标推进', async () => {
  assert(sink, 'sink 未加载');
  const store = fakeStore();
  const manager = new SinkManager({
    sink,
    config: {
      backfill: {
        enabled: true, sink: args.sink, batchSize: 2, intervalMs: 20, timeoutMs: 5000,
        maxBacklog: 100, onOverflow: 'drop_oldest', onFailure: 'retry',
        retryBaseMs: 20, retryMaxMs: 100, catchUp: false, deadLetterPath: '.conformance-dead.ndjson',
      },
    },
    store,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  manager.enqueue([
    { localId: 1, entry: sample(11) },
    { localId: 2, entry: sample(12) },
    { localId: 3, entry: sample(13) },
  ]);
  const deadline = Date.now() + 8000;
  while (manager.stats.delivered < 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await manager.stop();
  assert(manager.stats.delivered === 3, `期望投递 3 条，实际 ${manager.stats.delivered}`);
  assert(store.cursor === 3, `期望游标推进到 3，实际 ${store.cursor}`);
  return `delivered=${manager.stats.delivered} cursor=${store.cursor}`;
});

await check('close() 正常释放', async () => {
  assert(sink, 'sink 未加载');
  await sink.close?.();
  return 'ok';
});

/* ------------------------------ 报告 ------------------------------ */

const width = Math.max(...results.map((r) => r.name.length)) + 2;
console.log(`\n出站 sink 一致性验收 · 端口 v${SINK_PORT_VERSION}\n`);
for (const r of results) {
  const mark = r.ok ? '✓' : '✗';
  console.log(`${mark} ${r.name.padEnd(width)} ${r.ms}ms  ${args.verbose || !r.ok ? r.detail : ''}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log('\n失败项需要先修好再接进网关；契约细节见 docs/porting.md 与 src/sink/port.mjs。');
  process.exit(1);
}
