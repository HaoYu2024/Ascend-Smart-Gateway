#!/usr/bin/env node
/**
 * 在线备份 SQLite（VACUUM INTO，不阻塞读写，产出一致性快照）。
 *
 *   node scripts/backup.mjs --profile local
 *   node scripts/backup.mjs --profile blank --out D:\backup\gateway-20261211.db
 */
import path from 'node:path';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { profile: 'local', out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--out') out.out = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
loadEnvFiles({ rootDir: ROOT, profile: args.profile });
const config = loadConfig({ rootDir: ROOT, profile: args.profile });

const source = config.storage.path;
if (!existsSync(source)) {
  console.error(`数据库不存在: ${source}`);
  process.exit(2);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const target = args.out
  ? path.resolve(args.out)
  : path.join(config.dataDir, `backup-${stamp}.db`);

mkdirSync(path.dirname(target), { recursive: true });

const db = openDatabase({ file: source, journalMode: config.storage.journalMode, busyTimeoutMs: 10_000 });
try {
  const escaped = target.replace(/'/g, "''");
  db.exec(`vacuum into '${escaped}'`);
  const check = db.prepare('pragma integrity_check').get();
  const bytes = statSync(target).size;
  console.log(`✓ 备份完成: ${target}`);
  console.log(`  大小: ${(bytes / 1024 / 1024).toFixed(2)} MB   完整性: ${check?.integrity_check ?? 'unknown'}`);
  if (check?.integrity_check !== 'ok') process.exitCode = 1;
} catch (e) {
  console.error(`备份失败: ${e.message}`);
  process.exitCode = 1;
} finally {
  closeDatabase(db);
}
