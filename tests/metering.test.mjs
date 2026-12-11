import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MeteringService } from '../src/metering.mjs';

const row = (requestId, extra = {}) => ({ requestId, apiKeyId: 'key-1', requestBody: '{secret}', responseBody: '{secret}', ...extra });

test('metering isolates and durably saves a constraint-failing row without content', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metering-'));
  const written = [];
  const store = {
    transaction(fn) { fn(); },
    insertRequestLog(entry) {
      if (entry.requestId === 'bad') { const e = new Error('constraint'); e.code = 'ERR_SQLITE_ERROR'; e.errcode = 2067; throw e; }
      written.push(entry.requestId);
      return written.length;
    },
    accumulateUsage() {},
    touchApiKey() {},
  };
  const meter = new MeteringService({ store, config: { storage: { flushIntervalMs: 0 }, dataDir } });
  meter.record(row('bad'));
  meter.record(row('good'));
  meter.flush({ retry: false });
  assert.deepEqual(written, ['good']);
  assert.equal(meter.queue.length, 0);
  const saved = fs.readFileSync(path.join(dataDir, 'metering-failures.ndjson'), 'utf8');
  assert.match(saved, /"requestId":"bad"/);
  assert.doesNotMatch(saved, /secret/);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('metering retries transient failures and commits key counters with rows', () => {
  let fail = true;
  const touched = [];
  const committed = [];
  const store = {
    transaction(fn) { if (fail) { const e = new Error('busy'); e.code = 'SQLITE_BUSY'; throw e; } fn(); },
    insertRequestLog(entry) { committed.push(entry.requestId); return 1; },
    accumulateUsage() {},
    touchApiKey(id) { touched.push(id); },
  };
  const meter = new MeteringService({ store, config: { storage: { flushIntervalMs: 0 }, dataDir: os.tmpdir() } });
  meter.record(row('later'));
  meter.flush({ retry: false });
  assert.equal(meter.queue.length, 1);
  assert.deepEqual(touched, []);
  fail = false;
  meter.flush({ retry: false });
  assert.deepEqual(committed, ['later']);
  assert.deepEqual(touched, ['key-1']);
});
