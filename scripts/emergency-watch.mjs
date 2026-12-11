#!/usr/bin/env node
/**
 * 应急通道外部看门狗（Break-glass watchdog）。
 *
 * 为什么需要它：进程内自检只能发现"后端不可用"，发现不了"网关进程本身崩了"。
 * 这个脚本是独立进程（建议交给 systemd / supervisor / cron），不依赖网关的 HTTP 服务，
 * 只依赖数据库与 .env —— 网关挂掉时它仍然能把裸金属平台 Key 发出去。
 *
 * 用法：
 *   node scripts/emergency-watch.mjs --profile blank \
 *     --gateway http://127.0.0.1:3334 \
 *     --interval 30 --failures 3
 *
 *   # 只检查一次（适合 cron / systemd timer）
 *   node scripts/emergency-watch.mjs --profile blank --once
 *
 *   # 演练：只看会发什么，不真发
 *   node scripts/emergency-watch.mjs --profile blank --once --dry-run
 *
 * 退出码：0 健康（或已成功投递告警）；1 检测到不健康；2 参数/配置错误。
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { configureLogging, log } from '../src/log.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { EmergencyService } from '../src/emergency/service.mjs';
import { isoNow } from '../src/util.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_VERSION = '0.13.4';

function parseArgs(argv) {
  const args = {
    profile: null,
    config: null,
    env: null,
    gateway: null,
    pythonUrl: null,
    interval: 30,
    failures: 3,
    once: false,
    dryRun: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--profile': args.profile = argv[++i]; break;
      case '--config': args.config = argv[++i]; break;
      case '--env': args.env = argv[++i]; break;
      case '--gateway': args.gateway = argv[++i]; break;
      case '--python-url': args.pythonUrl = argv[++i]; break;
      case '--interval': args.interval = Number(argv[++i]); break;
      case '--failures': args.failures = Number(argv[++i]); break;
      case '--once': args.once = true; break;
      case '--dry-run': args.dryRun = true; break;
      case '--json': args.json = true; break;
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
    `昇腾智能网关 · 应急通道看门狗 V${APP_VERSION}`,
    '',
    '用法: node scripts/emergency-watch.mjs [选项]',
    '',
    '  --profile <local|blank>   选择配置档（默认 local）',
    '  --config <path>           指定配置文件',
    '  --env <path>              指定额外 .env',
    '  --gateway <url>           网关地址（默认取配置里的 public_url）',
    '  --python-url <url>        额外探测 Python 推理服务健康地址',
    '  --interval <秒>           检查周期（默认 30）',
    '  --failures <n>            连续失败几次才告警（默认 3）',
    '  --once                    只检查一次（适合 cron / systemd timer）',
    '  --dry-run                 只打印将要发送的内容，不真正投递',
    '  --json                    以 JSON 输出检查结果',
    '  -h, --help                显示帮助',
    '',
    '退出码: 0 健康 / 已投递；1 检测到不健康；2 参数或配置错误',
  ].join('\n');
}

async function probeGateway(url, timeoutMs = 3000) {
  const target = `${String(url || '').replace(/\/+$/, '')}/readyz`;
  try {
    const signal = AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    const res = await fetch(target, { signal, headers: { 'user-agent': 'smart-gate-emergency-watchdog' } });
    const body = await res.json().catch(() => null);
    return {
      ok: res.ok && (!body || body.status === 'ready' || body.status === 'ok'),
      status: res.status,
      body,
      target,
      error: res.ok ? null : `HTTP ${res.status} ${body?.status || ''}`.trim(),
    };
  } catch (e) {
    return { ok: false, status: null, body: null, target, error: e.message };
  }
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
  loadEnvFiles({ rootDir: ROOT_DIR, profile, envFile: args.env });
  configureLogging({});
  if (process.env.SMART_GATE_LOG_LEVEL) {
    // 看门狗默认安静：只保留 warn/error，避免 cron 每分钟一堆日志
    configureLogging({ level: process.env.SMART_GATE_LOG_LEVEL });
  }

  let config;
  try {
    config = loadConfig({ rootDir: ROOT_DIR, profile, configFile: args.config });
  } catch (e) {
    console.error(`配置加载失败: ${e.message}`);
    process.exit(2);
  }

  const gatewayUrl = args.gateway || config.server.publicUrl;
  if (args.pythonUrl) config.emergency.policy.probeUrl = args.pythonUrl;
  const failThreshold = Math.max(1, Number(args.failures) || 3);
  const intervalMs = Math.max(5, Number(args.interval) || 30) * 1000;

  if (!existsSync(config.storage.path)) {
    console.error(`数据库不存在: ${config.storage.path}（网关至少启动过一次后才有应急通道数据）`);
    process.exit(2);
  }

  const db = openDatabase({
    file: config.storage.path,
    journalMode: config.storage.journalMode,
    busyTimeoutMs: config.storage.busyTimeoutMs,
  });
  const store = new Store(db, config);
  const emergency = new EmergencyService({ store, config, dataDir: config.dataDir, logger: log });

  const state = { consecutiveFailures: 0, lastIncidentAt: null, checks: 0 };
  let stopping = false;

  const runOnce = async () => {
    state.checks += 1;
    const gateway = await probeGateway(gatewayUrl, config.emergency.policy.probeTimeoutMs);
    const health = await emergency.healthCheck({ gatewayProbeUrl: gateway.target });
    // healthCheck 已把网关探测算作一项 check；这里只做去重，避免出现 "gateway, gateway"
    const reasons = [...new Set([...health.reasons, ...(gateway.ok ? [] : ['gateway'])])];

    const result = {
      at: isoNow(),
      gateway,
      health,
      ok: reasons.length === 0,
      reasons,
      consecutiveFailures: state.consecutiveFailures,
      node: emergency.nodeId,
    };

    if (result.ok) {
      if (state.consecutiveFailures > 0) log.info('网关恢复健康', { afterFailures: state.consecutiveFailures });
      state.consecutiveFailures = 0;
      // 健康时顺手把别的节点留下的 delegated 事件投递掉
      try {
        const pending = await emergency.processPending();
        if (pending.processed > 0) result.pending = pending;
      } catch (e) {
        log.warn('处理待投递事件失败', { error: e.message });
      }
      return result;
    }

    state.consecutiveFailures += 1;
    result.consecutiveFailures = state.consecutiveFailures;

    if (state.consecutiveFailures >= failThreshold) {
      const summary = `网关不可用：连续 ${state.consecutiveFailures} 次探测失败（${reasons.join('、')}）`;
      const detail = {
        网关地址: gatewayUrl,
        探测结果: gateway.error || `HTTP ${gateway.status}`,
        健康检查: health.checks,
        连续失败次数: state.consecutiveFailures,
        说明: '由外部看门狗脚本判断，说明网关进程或其后端已经不可用。',
      };
      try {
        if (args.dryRun) {
          const recipients = emergency.recipients();
          result.dryRun = {
            summary,
            detail,
            recipients: recipients.map((item) => ({ email: item.email, role: item.role })),
            includeKey: emergency.effective().policy.includeKey,
            keySet: Boolean(emergency.effective().baremetal.key),
          };
        } else {
          const dispatched = await emergency.dispatch({
            kind: 'gateway_down',
            severity: 'critical',
            summary,
            detail,
            triggerSource: 'watchdog-cli',
            dedupeKey: 'gateway_down',
            includeKey: true,
          });
          result.dispatch = {
            eventId: dispatched.event?.id,
            status: dispatched.event?.status,
            delivered: dispatched.delivered || 0,
            failed: dispatched.failed || 0,
            suppressed: Boolean(dispatched.suppressed),
            delegated: Boolean(dispatched.delegated),
          };
          if (dispatched.event) state.lastIncidentAt = dispatched.event.id;
          log.warn('已触发应急告警', result.dispatch);
        }
      } catch (e) {
        result.dispatchError = e.message;
        log.error('应急告警发送失败', { error: e.message, code: e.code });
      }
    }
    return result;
  };

  const print = (result) => {
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const mark = result.ok ? 'OK  ' : 'FAIL';
    const detail = result.ok
      ? '网关与依赖服务健康'
      : `不健康：${result.reasons.join(', ')}（连续 ${result.consecutiveFailures} 次）`;
    console.log(`[${result.at}] ${mark} ${detail}`);
    for (const check of result.health.checks) {
      console.log(`  ${check.ok ? '✔' : '✘'} ${check.label}：${check.detail}`);
    }
    if (!result.gateway.ok) console.log(`  ✘ 网关 /readyz：${result.gateway.error || result.gateway.status}`);
    if (result.dryRun) {
      console.log('  [dry-run] 将发送：', result.dryRun.summary);
      console.log('  [dry-run] 收件人：', result.dryRun.recipients.map((item) => `${item.email}(${item.role})`).join(', ') || '(空)');
      console.log('  [dry-run] 附带密钥：', result.dryRun.includeKey && result.dryRun.keySet ? '是' : '否');
    }
    if (result.dispatch) {
      console.log(`  已触发：${result.dispatch.eventId} 状态=${result.dispatch.status} 成功=${result.dispatch.delivered} 失败=${result.dispatch.failed}`);
    }
    if (result.dispatchError) console.log(`  告警发送失败：${result.dispatchError}`);
  };

  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    log.info('收到退出信号，停止看门狗', { signal });
    try {
      closeDatabase(db);
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  try {
    const first = await runOnce();
    print(first);

    if (args.once) {
      closeDatabase(db);
      process.exit(first.ok ? 0 : 1);
    }

    let lastOk = first.ok;
    const timer = setInterval(async () => {
      if (stopping) return;
      try {
        const result = await runOnce();
        // 只在状态变化或触发告警时打印，避免 cron/日志被刷屏
        if (result.ok !== lastOk || result.dispatch || result.consecutiveFailures === 1) print(result);
        lastOk = result.ok;
      } catch (e) {
        log.error('看门狗检查异常', { error: e.message });
      }
    }, intervalMs);
    timer.unref?.();

    // 保持进程存活（timer 已 unref，这里用信号监听挂住事件循环）
    process.stdin.resume();
  } catch (e) {
    log.error('看门狗启动失败', { error: e.message, stack: e.stack });
    closeDatabase(db);
    process.exit(2);
  }
}

main().catch((e) => {
  console.error('看门狗异常退出:', e.message);
  process.exit(2);
});
