import { performance } from 'node:perf_hooks';
import { configureLogging } from '../src/log.mjs';
import { transfer } from '../src/data/transfer.mjs';
import { makePair, sampleEvent } from './data-pipeline/fixture.mjs';
import { reconcile } from './data-pipeline/sqlite-pair.mjs';

configureLogging({ level: 'silent' });
const size = Number(process.argv[2] ?? 250);
if (!Number.isInteger(size) || size < 1 || size > 10000) throw new Error('Expected batch size 1..10000');
for (const count of [1000, 10000, 50000]) {
  const pair = makePair();
  try {
    for (let start = 0; start < count; start += 250) {
      pair.source.append(Array.from({ length: Math.min(250, count-start) }, (_, i) => sampleEvent(start+i)));
    }
    const started = performance.now();
    const result = await transfer(pair.source, pair.target, { batchSize: size });
    const copied = performance.now();
    const differences = reconcile(pair.destination, pair.sourceFile);
    const verified = performance.now();
    const replay = await transfer(pair.source, pair.target);
    if (differences.length || result.applied !== count || replay.applied !== 0) {
      throw new Error(JSON.stringify({ differences, result, replay }));
    }
    console.log(JSON.stringify({
      events: count, batchSize: size, batches: result.batches,
      copyMs: Math.round(copied-started), eventsPerSec: Math.round(count*1000/(copied-started)),
      verifyMs: Math.round(verified-copied), differences: differences.length, replayedWrites: replay.applied,
    }));
  } finally { pair.close(); }
}
