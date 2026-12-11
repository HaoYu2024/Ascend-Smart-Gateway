#!/usr/bin/env node
/**
 * 打印当前 profile 的管理令牌与一键登录地址。
 * 管理令牌不会过期；本地版 / 空白版 / 压测版各有独立令牌，混用会 401。
 *
 *   node scripts/token.mjs --profile local
 */
import path from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { profile: 'local' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile') out.profile = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const dataRoot = path.join(ROOT, 'data');
const profiles = existsSync(dataRoot)
  ? readdirSync(dataRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  : [];

const fileFor = (profile) => path.join(dataRoot, profile, 'admin-token.txt');
if (!existsSync(fileFor(args.profile))) {
  console.error(`找不到 ${fileFor(args.profile)}。该 profile 是否已启动过？`);
  process.exit(2);
}

const token = readFileSync(fileFor(args.profile), 'utf8').trim();
const port = process.env.SMART_GATE_PORT || (args.profile === 'perf' ? '8080' : '8080');
const url = `http://127.0.0.1:${port}/admin/?token=${token}`;

console.log(`profile : ${args.profile}`);
console.log(`token   : ${token}`);
console.log(`一键登录: ${url}`);
console.log('');
console.log('提示：');
console.log('  * 管理令牌不会过期；401 通常是用了其他 profile 的令牌，或浏览器里残留了旧令牌。');
console.log('  * 轮换：停止服务 → 删除 data/<profile>/admin-token.txt → 重启（会自动生成新令牌），');
console.log('          或在启动前设置环境变量 SMART_GATE_ADMIN_TOKEN。');
if (profiles.length > 1) {
  const others = profiles
    .filter((p) => p !== args.profile && existsSync(fileFor(p)))
    .map((p) => `${p}=${readFileSync(fileFor(p), 'utf8').trim().slice(0, 8)}…`);
  if (others.length) console.log(`  * 其他 profile 的令牌（不要混用）：${others.join('  ')}`);
}
