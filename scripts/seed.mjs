#!/usr/bin/env node
/**
 * 数据初始化脚本。
 *
 *   node scripts/seed.mjs --profile local --reset      # 重建演示数据（会清空 SQLite）
 *   node scripts/seed.mjs --profile blank --reset      # 空库初始化（仅建表 + 引导配置）
 */
import path from 'node:path';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { applyBootstrap } from '../src/bootstrap.mjs';
import { seedLocal, seedBlank } from '../src/seed/local.mjs';
import { isoNow } from '../src/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { profile: 'local', reset: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--reset') out.reset = true;
    else if (argv[i] === '--force') out.force = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
loadEnvFiles({ rootDir: ROOT, profile: args.profile });
const config = loadConfig({ rootDir: ROOT, profile: args.profile });

if (args.reset) {
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${config.storage.path}${suffix}`;
    if (existsSync(file)) {
      unlinkSync(file);
      console.log(`已删除 ${file}`);
    }
  }
}

const db = openDatabase({
  file: config.storage.path,
  journalMode: config.storage.journalMode,
  busyTimeoutMs: config.storage.busyTimeoutMs,
});
const store = new Store(db, config);

const bootstrap = applyBootstrap(config, store);
console.log('引导数据:', JSON.stringify(bootstrap));

if (args.profile === 'local') {
  const result = seedLocal({ store, config, force: args.force });
  console.log('演示数据:', JSON.stringify({ requests: result.backfill?.requests, keys: result.keys?.length }));
  if (result.keys?.length) {
    console.log('\n演示 API Key（明文，仅本地演示环境）：');
    for (const key of result.keys) {
      console.log(`  ${key.businessId}  ${key.businessName.padEnd(16)}  ${key.apiKey}`);
    }
    console.log(`\n密钥文件: ${path.join(config.dataDir, 'api-keys.json')}`);
  }
} else if (args.profile === 'perf') {
  // 压测环境：只要一套身份与密钥，不生成演示流水
  store.upsertTenant({ id: 't900', name: '压测环境', contact: 'perf@local' });
  store.upsertUser({ id: 'u901', tenantId: 't900', name: '压测客户端', role: 'service' });
  store.upsertBusiness({ id: 'b901', tenantId: 't900', name: '压测流量' });
  const key = store.createApiKey({
    tenantId: 't900', userId: 'u901', businessId: 'b901', label: '压测密钥',
  });
  store.upsertSlaPolicy({
    scopeType: 'global', scopeId: '*', name: '压测 SLA', targetSuccessRate: 0.99, targetTtftP95Ms: 2000,
  });
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(path.join(config.dataDir, 'api-keys.json'), `${JSON.stringify([{
    tenantId: 't900', userId: 'u901', businessId: 'b901', keyId: key.id, apiKey: key.plaintext,
  }], null, 2)}\n`, 'utf8');
  console.log(`压测密钥已写入 ${path.join(config.dataDir, 'api-keys.json')}`);
  console.log(`  ${key.plaintext}`);
} else {
  seedBlank({ store, config });
  console.log('空白版初始化完成：无租户、无密钥、无模型。');
  console.log('下一步：打开管理看板完成初始化向导，或使用 /admin/api 创建租户与模型。');
}

store.appendAudit({
  actor: 'cli', action: 'seed.script', targetType: 'profile', targetId: args.profile,
  detail: { at: isoNow(), reset: args.reset },
});
closeDatabase(db);
console.log(`\n完成。数据库: ${config.storage.path}`);
