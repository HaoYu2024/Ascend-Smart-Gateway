#!/usr/bin/env node
/**
 * 昇腾智能网关 V0.1 — 启动入口。
 *
 * 用法：
 *   node src/main.mjs --profile local     本地环境版（含演示数据）
 *   node src/main.mjs --profile blank     空白版（客户交付）
 * 可选：--config <path> --port <n> --host <ip> --reset --no-seed
 */
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadEnvFiles } from './env.mjs';
import { loadConfig, validateConfig } from './config.mjs';
import { log, configureLogging } from './log.mjs';
import { openDatabase, closeDatabase, SCHEMA_VERSION } from './db.mjs';
import { createStore } from './store/index.mjs';
import { SinkManager, loadSink } from './sink/manager.mjs';
import { applyBootstrap } from './bootstrap.mjs';
import { seedLocal, seedBlank } from './seed/local.mjs';
import { MeteringService } from './metering.mjs';
import { Registry } from './registry.mjs';
import { Monitor } from './monitor.mjs';
import { createGatewayServer } from './server.mjs';
import { createDataSourceRegistry } from './data/source.mjs';
import { EmergencyService } from './emergency/service.mjs';
import { createSandbox } from './debug/index.mjs';
import { randomToken, isoNow } from './util.mjs';

const APP_VERSION = '0.14.0';
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const args = { profile: null, config: null, port: null, host: null, reset: false, seed: null, env: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--profile': args.profile = argv[++i]; break;
      case '--config': args.config = argv[++i]; break;
      case '--port': args.port = Number(argv[++i]); break;
      case '--host': args.host = argv[++i]; break;
      case '--env': args.env = argv[++i]; break;
      case '--reset': args.reset = true; break;
      case '--no-seed': args.seed = false; break;
      case '--seed': args.seed = true; break;
      case '--help':
      case '-h': args.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    }
  }
  return args;
}

function usage() {
  return [
    `昇腾智能网关 V${APP_VERSION}`,
    '',
    '用法: node src/main.mjs [选项]',
    '',
    '  --profile <local|blank>  选择交付版本（默认 local）',
    '  --config <path>          指定配置文件（覆盖 profile 默认路径）',
    '  --port <n>               监听端口（默认由 profile 配置）',
    '  --host <ip>              监听地址（默认 127.0.0.1）',
    '  --env <path>             指定额外 .env 文件',
    '  --reset                  启动前清空数据目录中的 SQLite',
    '  --no-seed                跳过演示数据初始化',
    '  -h, --help               显示帮助',
    '',
    '示例:',
    '  node src/main.mjs --profile local',
    '  node src/main.mjs --profile blank --port 9090',
  ].join('\n');
}

function ensureAdminToken(config) {
  if (config.security.adminToken) {
    log.info('使用环境变量 SMART_GATE_ADMIN_TOKEN 中的管理令牌');
    return { token: config.security.adminToken, generated: false };
  }
  const file = config.security.adminTokenFile;
  if (existsSync(file)) {
    const token = readFileSync(file, 'utf8').trim();
    if (token) {
      config.security.adminToken = token;
      return { token, generated: false };
    }
  }
  const token = randomToken(24);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  config.security.adminToken = token;
  return { token, generated: true };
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

  const profile = args.profile || process.env.SMART_GATE_PROFILE || 'local';
  const envFiles = loadEnvFiles({ rootDir: ROOT_DIR, profile, envFile: args.env });
  configureLogging({});

  let config;
  try {
    config = loadConfig({ rootDir: ROOT_DIR, profile, configFile: args.config });
  } catch (e) {
    console.error(`配置加载失败: ${e.message}`);
    process.exit(2);
  }
  config.envFile = envFiles[envFiles.length - 1] || null;
  if (Number.isFinite(args.port) && args.port > 0) {
    config.server.port = args.port;
    config.server.publicUrl = `http://${config.server.host}:${config.server.port}`;
  }
  if (args.host) {
    config.server.host = args.host;
    config.server.publicUrl = `http://${config.server.host}:${config.server.port}`;
  }

  const problems = validateConfig(config);
  for (const warning of config.warnings) log.warn(`配置提示: ${warning}`);
  if (problems.length > 0) {
    for (const problem of problems) log.error(`配置错误: ${problem}`);
    process.exit(2);
  }

  if (args.reset) {
    for (const suffix of ['', '-wal', '-shm']) {
      const file = `${config.storage.path}${suffix}`;
      if (existsSync(file)) {
        try {
          const { unlinkSync } = await import('node:fs');
          unlinkSync(file);
          log.warn('已删除旧数据库文件', { file });
        } catch (e) {
          log.warn('删除旧数据库失败', { file, error: e.message });
        }
      }
    }
  }

  mkdirSync(config.dataDir, { recursive: true });

  const db = openDatabase({
    file: config.storage.path,
    journalMode: config.storage.journalMode,
    busyTimeoutMs: config.storage.busyTimeoutMs,
  });
  const store = createStore({ driver: config.storage.driver, db, config });

  const bootstrap = applyBootstrap(config, store);

  // 交付包不含密钥：本地/压测版本如果没有配置上游密钥，启动时明确提示，
  // 而不是等到业务调用时才出现一串 502。
  const missingUpstreamKeys = store.listEndpoints()
    .filter((endpoint) => endpoint.enabled)
    .filter((endpoint) => !store.endpointApiKey(endpoint)).length;

  const shouldSeed = args.seed ?? config.seed.enabled;
  let seedResult = null;
  try {
    if (profile === 'local' && shouldSeed) {
      seedResult = seedLocal({ store, config });
    } else if (profile === 'blank') {
      seedBlank({ store, config });
    }
  } catch (e) {
    log.error('初始化演示数据失败', { error: e.message, stack: e.stack?.split('\n').slice(0, 3).join(' | ') });
  }

  const { token: adminToken, generated } = ensureAdminToken(config);

  /**
   * 出站补投：默认关闭（仅本地）。
   * 加载客户实现失败时退回仅本地模式——"推不出去"不应该让网关起不来。
   */
  let sink = new SinkManager({
    sink: { describe: () => ({ id: 'none', type: 'none', capabilities: {} }), write: async () => ({}) },
    config,
    store,
  });
  if (config.backfill.enabled) {
    try {
      const sinkModule = await loadSink(config, { rootDir: config.rootDir });
      sink = new SinkManager({ sink: sinkModule, config, store });
    } catch (e) {
      log.error('加载出站 sink 失败，退回仅本地模式', {
        sink: config.backfill.sink, error: e.message,
      });
    }
  }
  const sinkStart = await sink.start();
  if (config.backfill.enabled) {
    log.info('出站补投状态', { ...sinkStart, state: sink.state, sink: sink.stats.sink });
  }

  const metering = new MeteringService({
    store,
    config,
    onFlushed: (items) => {
      sink.enqueue(items);
    },
  });
  const registry = new Registry({ store, config });
  const monitor = new Monitor({ store, config });
  monitor.start();
  // 数据源：本机 SQLite + 可选的远端数据源（通过端口读对端分析接口）
  const sources = createDataSourceRegistry({ config, store });

  /**
   * 应急密钥（Break-glass）：即使未启用也实例化 —— 管理员可以随时在设置页启用，
   * 不需要重启网关。自检循环本身很轻：禁用时每次 tick 直接返回。
   */
  const emergency = new EmergencyService({ store, config, dataDir: config.dataDir });
  emergency.start();

  /**
   * 调测沙盒：不启任何后台循环，只有请求进来才动。
   * 与业务流量共用模型注册表与上游能力，但运行记录独立落库（debug_runs）。
   */
  const sandbox = createSandbox({ store, config, registry, metering, version: APP_VERSION });
  const debugKeyCount = config.debug.enabled
    ? store.listApiKeys({ debug: true, limit: 2000 }).filter((key) => key.status === 'active').length
    : 0;

  const ctx = { config, store, metering, registry, monitor, sources, sink, emergency, sandbox, version: APP_VERSION, startedAt: Date.now() };
  const server = createGatewayServer(ctx);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.server.port, config.server.host, resolve);
  });

  const counts = store.entityCounts();
  const banner = [
    '',
    '  ┌───────────────────────────────────────────────────────────────┐',
    `  │ 昇腾智能网关 Ascend Smart Gateway  V${APP_VERSION}  (${profile})`.padEnd(66) + '│',
    '  └───────────────────────────────────────────────────────────────┘',
    `  监听地址   : http://${config.server.host}:${config.server.port}`,
    `  管理看板   : http://${config.server.host}:${config.server.port}${config.server.adminPath}/`,
    `  管理员令牌 : ${adminToken}${generated ? '  (新生成)' : ''}`,
    `  一键登录   : ${(config.server.host === '0.0.0.0' ? 'http://127.0.0.1' : `http://${config.server.host}`)}:${config.server.port}${config.server.adminPath}/?token=${adminToken}`,
    `  令牌文件   : ${config.security.adminTokenFile}`,
    `  数据库     : ${config.storage.path}   (schema v${SCHEMA_VERSION})`,
    `  配置文件   : ${config.configFile}`,
    `  逻辑模型   : ${counts.models} 个 / 端点 ${counts.endpoints} 个 / 租户 ${counts.tenants} 个 / 业务 ${counts.businesses} 个`,
    `  请求流水   : ${counts.logs} 条${seedResult && !seedResult.skipped ? `（本次生成演示数据 ${seedResult.backfill?.requests ?? 0} 条）` : ''}`,
    `  应急通道   : ${config.emergency.enabled ? '已启用' : '未启用'}${config.emergency.mail.url ? ` · HTTP ${(() => { try { return new URL(config.emergency.mail.url).host; } catch { return '已配置'; } })()}` : ''}${config.emergency.smtp.host ? ` · SMTP ${config.emergency.smtp.host}:${config.emergency.smtp.port}` : ''}`,
    `  调测沙盒   : ${config.debug.enabled ? `已启用 · 授权密钥 ${debugKeyCount} 个` : '已关闭（debug.enabled=false）'}`,
    '',
  ];
  if (counts.models === 0) {
    banner.push('  ⚠ 还没有注册任何模型：打开管理看板完成初始化向导，或编辑 config 后重启。');
    banner.push('');
  }
  if (missingUpstreamKeys > 0) {
    banner.push(`  ⚠ 有 ${missingUpstreamKeys} 个启用端点没有上游密钥：请复制 .env.example 为 .env 并填写 OPENCODE_ZEN_API_KEY，`);
    banner.push('    或在管理界面「模型与服务」中为端点录入密钥。');
    banner.push('');
    log.warn('上游密钥缺失', { endpoints: missingUpstreamKeys });
  }
  if (profile === 'local') {
    banner.push(`  演示密钥   : ${path.join(config.dataDir, 'api-keys.json')}`);
    banner.push('');
  }
  console.log(banner.join('\n'));

  log.info('网关已启动', {
    profile, host: config.server.host, port: config.server.port,
    models: counts.models, endpoints: counts.endpoints, bootstrap,
  });

  // 定期清理过期流水与应用层聚合
  const pruneTimer = setInterval(() => {
    try {
      const result = store.pruneOldData({
        logRetentionDays: config.storage.retentionDays,
        aggregationRetentionDays: config.aggregation.retentionDays,
      });
      if (result.logs > 0) log.info('清理过期流水', result);
      const debugRuns = store.pruneDebugRuns({ retentionDays: config.debug.retentionDays });
      if (debugRuns > 0) log.info('清理过期调测记录', { runs: debugRuns });
    } catch (e) {
      log.warn('清理过期数据失败', { error: e.message });
    }
  }, 6 * 3_600_000);
  pruneTimer.unref?.();

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // 先停止接流：readyz 立即返回 503，负载均衡不再分配新请求；
    // 已建立的长流继续跑完，避免滚动发布把用户回答截断。
    ctx.draining = true;
    const inflight = ctx.inflight || 0;
    const graceMs = config.server.shutdownGraceMs;
    log.info('收到退出信号，开始排空', { signal, inflight, graceMs });

    let finished = false;
    const finish = (reason) => {
      if (finished) return;
      finished = true;
      (async () => {
        try {
          metering.close();
          monitor.stop();
          sources.close();
          emergency.stop();
          // 出站：在宽限期内尽量把队尾投完，再关库；投不出去只告警，不阻塞退出
          await sink.stop();
        } catch (e) {
          log.warn('关闭资源时出错', { error: e.message });
        }
        try {
          closeDatabase(db);
        } catch (e) {
          log.warn('关闭数据库时出错', { error: e.message });
        }
        log.info('网关已停止', { reason, inflight: ctx.inflight || 0 });
        process.exit(0);
      })();
    };

    server.close(() => finish('connections-drained'));
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if ((ctx.inflight || 0) === 0) {
        clearInterval(timer);
        finish('inflight-zero');
        return;
      }
      if (Date.now() - startedAt >= graceMs) {
        clearInterval(timer);
        log.warn('排空超时，强制关闭剩余连接', { inflight: ctx.inflight });
        try {
          server.closeAllConnections?.();
        } catch {
          /* ignore */
        }
        finish('grace-timeout');
      }
    }, 200);
    timer.unref?.();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  log.error('启动失败', { error: e.message, stack: e.stack });
  console.error(e);
  process.exit(1);
});
