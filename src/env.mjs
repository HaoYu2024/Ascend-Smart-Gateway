/**
 * 环境变量加载：读取 .env / .env.<profile> / 显式 envFile。
 * 规则：已存在的 process.env 优先，文件不覆盖真实环境变量。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

function parseEnvFile(text) {
  const out = {};
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    // 行内注释：仅处理未加引号时的 " #"
    if (!/^['"]/.test(line.slice(eq + 1).trim())) {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    if (!(key in process.env)) out[key] = value;
  }
  return out;
}

/** @returns {string[]} 实际加载的文件列表 */
export function loadEnvFiles({ rootDir, profile, envFile } = {}) {
  const loaded = [];
  const candidates = [];
  if (envFile) candidates.push(path.resolve(rootDir, envFile));
  candidates.push(path.join(rootDir, '.env'));
  if (profile) candidates.push(path.join(rootDir, `.env.${profile}`));

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const values = parseEnvFile(readFileSync(file, 'utf8'));
    for (const [k, v] of Object.entries(values)) {
      if (!(k in process.env)) process.env[k] = v;
    }
    loaded.push(file);
  }
  return loaded;
}

/** 展开字符串中的 ${VAR} / ${VAR:-default} */
export function expandEnv(value, env = process.env) {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-?([^}]*))?\}/g, (whole, name, dflt) => {
    const current = env[name];
    if (current !== undefined && current !== '') return current;
    if (dflt !== undefined) return dflt;
    return '';
  });
}
