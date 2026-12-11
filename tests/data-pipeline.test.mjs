import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { MeteringService } from '../src/metering.mjs';
import { Store } from '../src/repo.mjs';
import { transfer } from '../src/data/transfer.mjs';
import { makePair, sampleEvent } from '../scripts/data-pipeline/fixture.mjs';
import { reconcile, targetPort } from '../scripts/data-pipeline/sqlite-pair.mjs';

function setup(t, count = 17) {
  const p = makePair();
  t.after(() => p.close());
  p.source.append(Array.from({ length: count }, (_, i) => sampleEvent(i)));
  return p;
}

test('atomic source publication and bounded snapshot: late writes stay pending', async t => {
  const p = setup(t, 0);
  assert.equal((await transfer(p.source, p.target)).applied, 0);
  assert.throws(() => p.source.append([sampleEvent(0), { type: 'unknown' }]));
  assert.equal(p.source.watermark().head, 0);
  assert.equal(p.origin.prepare('select count(*) n from settings').get().n, 0);
  p.source.append([sampleEvent(0)]);
  const target = { ...p.target, commit(...args) {
    p.source.append([sampleEvent(1)]);
    return p.target.commit(...args);
  } };
  assert.equal((await transfer(p.source, target)).head, 1);
  assert.equal((await transfer(p.source, p.target)).applied, 1);
  assert.deepEqual(reconcile(p.destination, p.sourceFile), []);
});

test('mid-batch failure rolls back logs, aggregates, settings and cursor', async t => {
  const p = setup(t);
  p.destination.exec("create trigger fail before insert on request_logs when new.request_id='req-6' begin select raise(abort,'injected'); end");
  await assert.rejects(transfer(p.source, p.target), /injected/);
  for (const table of ['settings','request_logs','usage_hourly','usage_daily']) {
    assert.equal(p.destination.prepare('select count(*) n from '+table).get().n, 0);
  }
  assert.equal(p.target.position(p.source.watermark().streamId), 0);
  p.destination.exec('drop trigger fail');
  await transfer(p.source, p.target);
  assert.deepEqual(reconcile(p.destination, p.sourceFile), []);
});

test('lost acknowledgement survives reopening, resume skips committed batch', async t => {
  const p = setup(t);
  const target = { ...p.target, commit(...args) {
    p.target.commit(...args);
    throw new Error('ack lost');
  } };
  await assert.rejects(transfer(p.source, target, { batchSize: 5 }), /ack lost/);
  const reopened = new DatabaseSync(p.targetFile);
  try {
    assert.equal((await transfer(p.source, targetPort(reopened))).applied, 12);
    assert.deepEqual(reconcile(reopened, p.sourceFile), []);
  } finally { reopened.close(); }
});

test('two connections race stale batches; lock contention leaves work pending', async t => {
  const p = setup(t, 101);
  const other = new DatabaseSync(p.targetFile);
  try {
    other.exec('begin immediate');
    await assert.rejects(transfer(p.source, p.target), /locked/);
    other.exec('rollback');
    const results = await Promise.all([p.target, targetPort(other)].map(
      port => transfer(p.source, port, { batchSize: 7 })));
    assert.equal(results[0].applied + results[1].applied, 101);
    assert.deepEqual(reconcile(other, p.sourceFile), []);
  } finally { other.close(); }
});

test('missing source events, altered payload, wrong source and rewound head fail closed', async t => {
  const p = setup(t);
  await assert.rejects(transfer({ ...p.source, watermark: () => ({streamId:'other',head:17}) }, p.target), /identity/);
  p.origin.exec("update feed set payload='{}' where seq=5");
  await assert.rejects(transfer(p.source,p.target), /Invalid source event at sequence 5/);
  p.origin.exec('delete from feed where seq=5');
  await assert.rejects(transfer(p.source,p.target), /Incomplete source sequence/);
  assert.equal(p.target.position(p.source.watermark().streamId), 0);
  p.destination.exec('update feed_cursor set position=18');
  await assert.rejects(transfer(p.source,p.target), /ahead/);
});

test('independent reconciliation detects equal-count drift, extras, gaps and aggregate errors', async t => {
  const p = setup(t, 22);
  await transfer(p.source, p.target);
  p.destination.exec("update request_logs set input_tokens=0 where request_id='req-4'; delete from request_logs where request_id='req-5'; update request_logs set request_id='unexpected' where request_id='req-6'; update usage_daily set requests=requests+1; update usage_hourly set output_tokens=output_tokens+1; update settings set value='wrong'");
  const diff = reconcile(p.destination, p.sourceFile);
  assert.deepEqual(new Set(diff.map(d=>d.table)),new Set(['request_logs','settings','usage_hourly','usage_daily']));
  assert.ok(diff.some(d=>d.key.request_id==='unexpected'));
  assert.equal((await transfer(p.source,p.target)).applied, 0);
});

test('conflicting final record and false success acknowledgement are both visible', async t => {
  const p = setup(t);
  const target = { ...p.target, commit: () => ({ applied: true, position: 17 }) };
  await assert.rejects(transfer(p.source,target), /exceeds stored position/);
  new Store(p.destination, { metering: {} }).insertRequestLog({ ...sampleEvent(3).entry, outputTokens: 999 });
  await assert.rejects(transfer(p.source,p.target), /UNIQUE constraint/);
  assert.equal(p.target.position(p.source.watermark().streamId), 0);
  assert.equal(p.destination.prepare('select output_tokens from request_logs').get().output_tokens, 999);
});

test('worker exits during uncommitted write; fresh connection resumes safely', async t => {
  const p = setup(t);
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData);
    db.exec("begin immediate; insert into settings(key,value) values('uncommitted','x'); update feed_cursor set position=6");
    parentPort.postMessage('writes pending');
    parentPort.on('message', () => db.close());
  `, { eval: true, workerData: p.targetFile });
  try {
    assert.deepEqual(await once(worker, 'message'), ['writes pending']);
  } finally { await worker.terminate(); }
  assert.equal(p.destination.prepare("select count(*) n from settings where key='uncommitted'").get().n, 0);
  assert.equal(p.target.position(p.source.watermark().streamId), 0);
  await transfer(p.source, p.target);
  assert.deepEqual(reconcile(p.destination, p.sourceFile), []);
});

test('gateway metering retains more than 5000 entries on write failure and retries while idle', async t => {
  const p = setup(t, 0);
  const config = { storage: { flushIntervalMs: 10 }, aggregation: { incremental: true }, metering: {} };
  const service = new MeteringService({ store: new Store(p.origin, config), config });
  p.origin.exec("create trigger unavailable before insert on request_logs begin select raise(abort,'test unavailable'); end");
  try {
    const { entry } = sampleEvent(3);
    for (let i = 0; i < 5002; i++) service.record({ ...entry, requestId: 'queued-' + i });
    assert.equal(service.queue.length, 5002);
    assert.equal(service.stats.written, 0);
    p.origin.exec('drop trigger unavailable');
    const deadline = performance.now() + 5000;
    while (!service.stats.written && performance.now() < deadline) await delay(20);
    assert.equal(service.stats.written, 5002);
    assert.equal(p.origin.prepare('select count(*) n from request_logs').get().n, 5002);
    assert.equal(p.origin.prepare('select sum(requests) n from usage_daily').get().n, 5002);
  } finally { service.close(); }
});
