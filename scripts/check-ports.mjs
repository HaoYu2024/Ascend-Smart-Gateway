#!/usr/bin/env node
/**
 * 端口与密钥关系自检。
 *
 * 期望的部署关系：
 *   3333（demo，local）与 8080（demo 别名，local）共享同一套 API Key —— 同一个 SQLite；
 *   3334（真实业务，blank）使用独立数据库与独立 API Key。
 *   18080（压测，perf）默认不参与业务，独立数据库。
 *
 *   node scripts/check-ports.mjs
 *   node scripts/check-ports.mjs --ports 3333,3334,8080,18080
 *
 * 退出码 0 表示关系符合预期；1 表示有端口在跑但 profile/密钥关系不符合。
 */
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { ports: '3333,3334,8080,18080', demoKey: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--ports') out.ports = argv[++i];
    else if (argv[i] === '--demo-key') out.demoKey = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const PROFILE_PORTS = { local: 3333, blank: 3334, perf: 18080 };

function loadProfile(profile) {
  loadEnvFiles({ rootDir: ROOT, profile });
  const config = loadConfig({ rootDir: ROOT, profile });
  const keysFile = path.join(config.dataDir, 'api-keys.json');
  let keys = [];
  if (existsSync(keysFile)) {
    try { keys = JSON.parse(readFileSync(keysFile, 'utf8')); } catch { keys = []; }
  }
  return { profile, config, keys, keysFile };
}

async function probe(port) {
  try {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2500) });
    if (!health.ok) return { up: true, profile: null, status: health.status };
    const json = await health.json();
    return { up: true, profile: json.profile || null };
  } catch {
    return { up: false, profile: null };
  }
}

async function tryKey(port, key) {
  if (!key) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5000),
    });
    await response.text();
    return response.status;
  } catch {
    return 0;
  }
}

function token(profile) {
  const file = path.join(ROOT, 'data', profile, 'admin-token.txt');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}

async function main() {
  const profiles = ['local', 'blank', 'perf'].map(loadProfile);
  const demo = args.demoKey || profiles[0].keys[0]?.apiKey || null;
  const ports = args.ports.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));

  console.log('\n端口与密钥关系自检\n');
  console.log('profile  配置端口  数据目录        Key 数量  运行状态');
  console.log('-------  --------  --------------  --------  --------');
  for (const item of profiles) {
    const port = item.config.server.port;
    const live = await probe(port);
    const keyCount = item.keys.length;
    const state = live.up ? `运行中（profile=${live.profile || '?'}）` : '未运行';
    console.log(
      `${item.profile.padEnd(7)}  ${String(port).padEnd(8)}  ${path.relative(ROOT, item.config.dataDir).padEnd(14)}  ${String(keyCount).padEnd(8)}  ${state}`,
    );
  }

  console.log('\n实际监听端口：');
  const results = [];
  for (const port of ports) {
    const live = await probe(port);
    if (!live.up) {
      console.log(`  ${port}: 未监听`);
      continue;
    }
    const demoStatus = await tryKey(port, demo);
    const tokenStatus = live.profile ? await (async () => {
      const t = token(live.profile);
      if (!t) return null;
      try {
        const r = await fetch(`http://127.0.0.1:${port}/admin/api/whoami`, { headers: { 'x-admin-token': t } });
        return r.status;
      } catch { return 0; }
    })() : null;
    results.push({ port, profile: live.profile, demoStatus });
    console.log(
      `  ${String(port).padEnd(6)} profile=${String(live.profile || '?').padEnd(7)} 演示 Key 访问=${demoStatus == null ? '无 Key' : demoStatus}  管理令牌=${tokenStatus ?? '-'}`,
    );
  }

  const problems = [];
  for (const r of results) {
    if (r.profile === 'local' && r.demoStatus !== 200) {
      problems.push(`${r.port} 是 local 实例，但演示 Key 访问返回 ${r.demoStatus}（应共享同一套 Key）`);
    }
    if (r.profile === 'blank' && r.demoStatus === 200) {
      problems.push(`${r.port} 是 blank 实例，却接受了演示 Key（密钥未隔离）`);
    }
    if (r.profile && PROFILE_PORTS[r.profile] && r.port !== PROFILE_PORTS[r.profile] && r.port !== 8080) {
      problems.push(`${r.port} 运行的是 ${r.profile}，但该 profile 的配置端口是 ${PROFILE_PORTS[r.profile]}`);
    }
  }

  console.log('\n结论：');
  if (problems.length === 0) {
    console.log('  ✓ 3333 与 8080（若在运行）使用同一套演示 Key；3334 使用独立 Key。');
  } else {
    for (const p of problems) console.log(`  ✗ ${p}`);
  }
  console.log('');
  process.exitCode = problems.length === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error('自检异常：', e);
  process.exit(1);
});
