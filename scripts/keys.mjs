#!/usr/bin/env node
/**
 * API Key 运维工具。
 *   node scripts/keys.mjs --profile local --list
 *   node scripts/keys.mjs --profile local --issue t001 u003 b007 --label "新业务密钥" [--days 7 | --expires-on 2027-01-31]
 *   node scripts/keys.mjs --profile local --pause key_xxxx --reason "计费对账"
 *   node scripts/keys.mjs --profile local --resume key_xxxx
 *   node scripts/keys.mjs --profile local --revoke key_xxxx
 *   node scripts/keys.mjs --profile local --remove key_xxxx [--purge]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = {
    profile: 'local',
    list: false,
    issue: null,
    label: null,
    revoke: null,
    tenant: null,
    pause: null,
    resume: null,
    remove: null,
    purge: false,
    reason: null,
    days: null,
    expiresOn: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile') out.profile = argv[++i];
    else if (arg === '--list') out.list = true;
    else if (arg === '--issue') out.issue = [argv[++i], argv[++i], argv[++i]];
    else if (arg === '--label') out.label = argv[++i];
    else if (arg === '--days') out.days = Number(argv[++i]);
    else if (arg === '--expires-on') out.expiresOn = argv[++i];
    else if (arg === '--revoke') out.revoke = argv[++i];
    else if (arg === '--pause') out.pause = argv[++i];
    else if (arg === '--resume') out.resume = argv[++i];
    else if (arg === '--remove' || arg === '--delete') out.remove = argv[++i];
    else if (arg === '--purge') out.purge = true;
    else if (arg === '--reason') out.reason = argv[++i];
    else if (arg === '--tenant') out.tenant = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
loadEnvFiles({ rootDir: ROOT, profile: args.profile });
const config = loadConfig({ rootDir: ROOT, profile: args.profile });
const db = openDatabase({ file: config.storage.path });
const store = new Store(db, config);

if (args.issue) {
  const [tenantId, userId, businessId] = args.issue;
  const created = store.createApiKey({
    tenantId,
    userId,
    businessId,
    label: args.label || null,
    validForDays: args.days,
    expiresOn: args.expiresOn,
  });
  store.appendAudit({ actor: 'cli', action: 'key.create', targetType: 'api_key', targetId: created.id, detail: { businessId, expiresOn: created.expiresOn } });
  console.log(JSON.stringify({
    id: created.id,
    maskedKey: created.maskedKey,
    expiresOn: created.expiresOn || null,
    apiKey: created.plaintext,
  }, null, 2));
  console.log(created.expiresOn
    ? `\n⚠ 明文密钥只显示这一次；有效日期 ${created.expiresOn}（到期日当天仍可用）。`
    : '\n⚠ 明文密钥只显示这一次，请立即保存（永久有效）。');
} else if (args.pause) {
  const key = store.pauseApiKey(args.pause, { reason: args.reason });
  store.appendAudit({ actor: 'cli', action: 'key.pause', targetType: 'api_key', targetId: key.id, detail: { reason: key.pauseReason } });
  console.log(`已暂停: ${key.id} (${key.maskedKey})${key.pauseReason ? ` · ${key.pauseReason}` : ''}`);
} else if (args.resume) {
  const key = store.resumeApiKey(args.resume);
  store.appendAudit({ actor: 'cli', action: 'key.resume', targetType: 'api_key', targetId: key.id, detail: null });
  console.log(`已恢复: ${key.id} (${key.maskedKey})`);
} else if (args.revoke) {
  const key = store.revokeApiKey(args.revoke);
  store.appendAudit({ actor: 'cli', action: 'key.revoke', targetType: 'api_key', targetId: key.id, detail: null });
  console.log(`已吊销: ${key.id} (${key.maskedKey})`);
} else if (args.remove) {
  const { key, purged } = store.deleteApiKey(args.remove, { purge: args.purge });
  store.appendAudit({
    actor: 'cli', action: 'key.delete', targetType: 'api_key', targetId: args.remove,
    detail: { purge: purged, maskedKey: key.maskedKey },
  });
  console.log(purged ? `已彻底删除: ${args.remove}` : `已删除（软删除，保留流水与审计）: ${args.remove}`);
} else {
  const keys = store.listApiKeys({ tenantId: args.tenant || undefined });
  if (keys.length === 0) {
    console.log('没有 API Key。使用 --issue <tenant> <user> <business> 创建。');
  } else {
    console.log(['ID', 'TENANT', 'USER', 'BUSINESS', 'MASKED', 'STATUS', 'EXPIRES ON', 'REQUESTS', 'LAST USED', 'PAUSED AT'].join('\t'));
    for (const key of keys) {
      console.log([
        key.id, key.tenantId, key.userId, key.businessId, key.maskedKey,
        key.expired && key.status === 'active' ? 'expired' : key.status,
        key.expiresOn || (key.expiresAt ? `${key.expiresAt} (24h)` : 'permanent'),
        key.requestCount, key.lastUsedAt || '-', key.pausedAt || '-',
      ].join('\t'));
    }
  }
}

closeDatabase(db);
