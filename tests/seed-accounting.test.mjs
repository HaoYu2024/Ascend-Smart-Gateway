import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { applyBootstrap } from '../src/bootstrap.mjs';
import { seedLocal } from '../src/seed/local.mjs';

test('重复生成演示数据时小时、日、体验和密钥计数都与新流水对齐', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gateway-seed-'));
  const db = openDatabase({ file: path.join(dir, 'sample.db') });
  try {
    const config = loadConfig({ rootDir: process.cwd(), profile: 'local' });
    config.dataDir = dir;
    config.seed = { demoDays: 4, demoVolume: 12 };
    const store = new Store(db, config);
    applyBootstrap(config, store);
    for (const force of [false, true]) {
      const { backfill } = seedLocal({ store, config, force });
      assert.ok(backfill.requests > 0);
      for (const table of ['usage_hourly', 'usage_daily', 'experience_hourly']) {
        assert.equal(store.get(`select sum(requests) as n from ${table}`).n, backfill.requests, table);
      }
      assert.equal(store.get('select count(*) as n from request_logs').n, backfill.requests);
      assert.equal(store.get(`select count(*) as n from api_keys k where request_count <>
        (select count(*) from request_logs where api_key_id = k.id)`).n, 0);
    }
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});
