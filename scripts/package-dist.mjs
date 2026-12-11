#!/usr/bin/env node
/**
 * 产出两个可交付版本：
 *   dist/ascend-smart-gateway-local-0.1.0   （本地环境版：演示数据 + OpenCode Zen 上游）
 *   dist/ascend-smart-gateway-blank-0.1.0   （空白版：空库 + 初始化向导）
 * 并打包为 zip（Windows 使用 Compress-Archive，其它平台尝试 zip）。
 */
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const DIST = path.join(ROOT, 'dist');
const TARGET = process.env.SMART_GATE_TARGET || '';
const DIST_NAME = TARGET ? `ascend-smart-gateway-${TARGET}` : 'ascend-smart-gateway';

const INCLUDE = ['package.json', 'README.md', 'SKILL.md', '.env.example', 'src', 'config', 'scripts', 'docs', 'docker'];
// 任意层级都要排除的目录（依赖与版本控制产物）。
const SKIP_DIRS_ANY = new Set(['node_modules', '.git']);
// 只在仓库顶层排除的目录（运行时数据、构建产物、探针、测试）。
// 必须按相对 ROOT 的路径判断：按 basename 匹配会连 src/data 这类源码目录一起滤掉。
const SKIP_DIRS_ROOT = new Set(['data', 'dist', '_probe', 'tests']);
const RUNTIME_DIR = process.env.SMART_GATE_NODE_RUNTIME
  ? path.resolve(process.env.SMART_GATE_NODE_RUNTIME)
  : null;
// 内置运行时的平台：win 包只带 node.exe，posix 包只带 bin/node。
const RUNTIME_KIND = RUNTIME_DIR
  ? (existsSync(path.join(RUNTIME_DIR, 'node.exe')) ? 'win' : 'posix')
  : null;

function copyTree(source, target) {
  cpSync(source, target, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(ROOT, src);
      if (!rel) return true;
      const segments = rel.split(path.sep);
      if (SKIP_DIRS_ROOT.has(segments[0])) return false;
      if (segments.some((seg) => SKIP_DIRS_ANY.has(seg))) return false;
      const base = segments[segments.length - 1];
      return !base.endsWith('.log') && !base.endsWith('.db');
    },
  });
}

// 读取 profile 配置里的真实监听端口，避免 START-HERE 与 config 漂移。
function profilePort(profile) {
  const file = path.join(ROOT, 'config', `gateway.${profile}.yaml`);
  if (!existsSync(file)) return 8080;
  const match = readFileSync(file, 'utf8').match(/^\s*port:\s*(\d+)/m);
  return match ? Number(match[1]) : 8080;
}

// 打包后自检：包内每个相对 import 都必须真实存在。
// 漏拷源码目录（例如 src/data）会在这里失败，而不是等客户运行时报 ERR_MODULE_NOT_FOUND。
function verifyPackage(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== 'runtime') walk(path.join(current, entry.name));
      } else if (/\.(mjs|cjs|js)$/.test(entry.name)) {
        files.push(path.join(current, entry.name));
      }
    }
  };
  walk(dir);

  const missing = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const specs = source.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g);
    for (const [, spec] of specs) {
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), spec);
      const candidates = [target, `${target}.mjs`, `${target}.js`, `${target}.cjs`,
        path.join(target, 'index.mjs'), path.join(target, 'index.js')];
      if (!candidates.some((c) => existsSync(c))) {
        missing.push(`${path.relative(dir, file)} -> ${spec}`);
      }
    }
  }
  if (missing.length) {
    throw new Error(`交付包缺少源码文件（相对 import 无法解析）：\n  ${missing.join('\n  ')}`);
  }
  return files.length;
}

function writeStartScripts(dir, profile) {
  const cmd = [
    '@echo off',
    'setlocal',
    'cd /d "%~dp0"',
    'if exist "%~dp0runtime\\node.exe" set "PATH=%~dp0runtime;%PATH%"',
    `node --version >nul 2>&1 || (echo [错误] 未找到 Node.js，请先安装 Node.js 22.5+ 后重试 & exit /b 1)`,
    `echo 启动昇腾智能网关（${profile === 'local' ? '本地环境版' : '空白版'}）...`,
    `node src\\main.mjs --profile ${profile}`,
    'endlocal',
    '',
  ].join('\r\n');
  writeFileSync(path.join(dir, `start-${profile}.cmd`), cmd, 'utf8');

  const sh = [
    '#!/usr/bin/env sh',
    'set -e',
    'cd "$(dirname "$0")"',
    'if [ -x "$(dirname "$0")/runtime/bin/node" ]; then PATH="$(dirname "$0")/runtime/bin:$PATH"; export PATH; fi',
    'command -v node >/dev/null 2>&1 || { echo "[错误] 未找到 Node.js，请安装 Node.js 22.5+"; exit 1; }',
    `exec node src/main.mjs --profile ${profile}`,
    '',
  ].join('\n');
  writeFileSync(path.join(dir, `start-${profile}.sh`), sh, { encoding: 'utf8', mode: 0o755 });
  writeFileSync(path.join(dir, `install-${profile}.sh`), [
    '#!/usr/bin/env sh',
    'set -eu',
    'cd "$(dirname "$0")"',
    '[ -x runtime/bin/node ] || { echo "No bundled Linux Node.js runtime; prepare one with SMART_GATE_NODE_RUNTIME." >&2; exit 1; }',
    `chmod +x runtime/bin/node start-${profile}.sh`,
    `exec ./start-${profile}.sh`,
    '',
  ].join('\n'), { encoding: 'utf8', mode: 0o755 });
  writeFileSync(path.join(dir, `install-${profile}.cmd`), [
    '@echo off', 'setlocal', 'cd /d "%~dp0"',
    'if not exist runtime\\node.exe (echo No bundled Windows Node.js runtime; prepare one with SMART_GATE_NODE_RUNTIME. & exit /b 1)',
    `call start-${profile}.cmd`, '',
  ].join('\r\n'), 'utf8');
}

function startHere(profile) {
  const isLocal = profile === 'local';
  const port = profilePort(profile);
  return [
    `昇腾智能网关 Ascend Smart Gateway V${VERSION} — ${isLocal ? '本地环境版' : '空白版'}`,
    '================================================================',
    '',
    isLocal
      ? '本版本内置 14 天演示流水与 OpenCode Zen Go 上游配置，用于功能演示与联调。'
      : '本版本为交付客户的干净实例：数据库为空，需通过初始化向导建立租户、密钥与模型。',
    '',
    RUNTIME_KIND
      ? `本包已内置 ${RUNTIME_KIND === 'win' ? 'Windows' : 'Linux/macOS'} Node.js 运行时（runtime/），无需预装 Node.js，也无需安装任何 npm 依赖。`
      : '运行要求：Node.js >= 22.5（推荐 24.x），无需安装任何 npm 依赖。',
    '',
    '准备（交付包不含任何真实密钥）：',
    '  cp .env.example .env',
    isLocal
      ? '  编辑 .env，填写 OPENCODE_ZEN_API_KEY（本地版需要上游密钥才能真实调用）'
      : '  编辑 .env 或直接留空；空白版的上游密钥在管理界面录入',
    '',
    '启动：',
    isLocal ? '  Windows: start-local.cmd        Linux/macOS: ./start-local.sh'
            : '  Windows: start-blank.cmd        Linux/macOS: ./start-blank.sh',
    RUNTIME_KIND === 'win'
      ? `  或双击 install-${profile}.cmd（Windows），使用内置运行时启动`
      : RUNTIME_KIND === 'posix'
        ? `  或 ./install-${profile}.sh（Linux/macOS），使用内置运行时启动`
        : '  （本包未内置运行时，install-* 脚本不可用，请先自行安装 Node.js）',
    RUNTIME_KIND === 'win'
      ? '  注意：本包只含 Windows 运行时，Linux/macOS 请自行安装 Node.js 后用 start-*.sh'
      : RUNTIME_KIND === 'posix'
        ? '  注意：本包只含 Linux/macOS 运行时，Windows 请自行安装 Node.js 后用 start-*.cmd'
        : '',
    '',
    '启动后：',
    '  1. 控制台会打印管理员令牌；也可查看 data/<profile>/admin-token.txt',
    `  2. 浏览器打开 http://127.0.0.1:${port}/admin/ ，粘贴令牌登录`,
    isLocal ? '  3. 演示 API Key 位于 data/local/api-keys.json' : '  3. 按「初始化向导」依次创建租户 → 用户 → 业务 → 密钥 → 模型 → 端点',
    '',
    '验证：',
    isLocal
      ? `  node scripts/smoke.mjs --profile local    # 17 项端到端检查`
      : '  登录管理看板 → 初始化向导（租户 → 用户 → 业务 → 密钥 → 模型 → 端点 → SLA）',
    '',
    'Docker：',
    `  cd docker && docker compose -f docker-compose.${profile}.yml up -d --build`,
    '',
    '文档：README.md、docs/design.md、docs/api.md、docs/deployment.md、docs/verification.md',
    '',
  ].filter((line, k, arr) => !(line === '' && arr[k - 1] === '')).join('\n');
}

function buildProfile(profile) {
  const dir = path.join(DIST, `${DIST_NAME}-${profile}-${VERSION}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  for (const item of INCLUDE) {
    const source = path.join(ROOT, item);
    if (!existsSync(source)) continue;
    copyTree(source, path.join(dir, item));
  }

  // 交付包绝不包含 .env / 任何真实密钥。
  // 调用方需要自行复制 .env.example 并填入上游密钥（见 START-HERE.txt）。
  rmSync(path.join(dir, '.env'), { force: true });

  writeStartScripts(dir, profile);
  writeFileSync(path.join(dir, 'START-HERE.txt'), startHere(profile), 'utf8');
  if (RUNTIME_DIR) {
    if (!existsSync(path.join(RUNTIME_DIR, 'bin', 'node')) && !existsSync(path.join(RUNTIME_DIR, 'node.exe'))) {
      throw new Error(`SMART_GATE_NODE_RUNTIME must point to an extracted Node.js runtime directory: ${RUNTIME_DIR}`);
    }
    cpSync(RUNTIME_DIR, path.join(dir, 'runtime'), { recursive: true });
  }
  mkdirSync(path.join(dir, 'data', profile), { recursive: true });
  writeFileSync(path.join(dir, 'data', profile, '.gitkeep'), '', 'utf8');

  const checked = verifyPackage(dir);
  console.log(`  自检：${checked} 个 JS/MJS 相对 import 全部可解析`);

  return dir;
}

function zipDir(dir) {
  const zipPath = `${dir}.zip`;
  rmSync(zipPath, { force: true });
  const result = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path '${dir}' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`], { stdio: 'pipe' })
    : spawnSync('tar', ['-a', '-c', '-f', zipPath, '-C', DIST, path.basename(dir)], { stdio: 'pipe' });
  if (result.status !== 0) {
    console.warn('打包失败（缺少 zip 命令）');
    return null;
  }
  return zipPath;
}

function main() {
  mkdirSync(DIST, { recursive: true });

  const results = [];
  for (const profile of ['local', 'blank']) {
    const dir = buildProfile(profile);
    const zip = zipDir(dir);
    results.push({ profile, dir, zip, sizeBytes: 0 });
    console.log(`✓ ${profile.padEnd(5)} → ${path.relative(ROOT, dir)}${zip ? `  (${path.basename(zip)})` : ''}`);
  }

  const manifest = {
    name: DIST_NAME,
    version: VERSION,
    generatedAt: new Date().toISOString(),
    profiles: results.map((r) => ({
      profile: r.profile,
      directory: path.basename(r.dir),
      archive: r.zip ? path.basename(r.zip) : null,
    })),
  };
  writeFileSync(path.join(DIST, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`\n产物目录: ${path.relative(ROOT, DIST)}`);
  console.log(JSON.stringify(manifest, null, 2));
}

main();


