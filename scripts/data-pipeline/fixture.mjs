import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/db.mjs';
import { initializeSource, initializeTarget, sourcePort, targetPort } from './sqlite-pair.mjs';

export function makePair() {
  const dir = mkdtempSync(path.join(tmpdir(), 'smart-gate-pipeline-'));
  const sourceFile = path.join(dir, 'source.db');
  const targetFile = path.join(dir, 'target.db');
  const origin = openDatabase({ file: sourceFile });
  const destination = openDatabase({ file: targetFile, busyTimeoutMs: 50 });
  for (const db of [origin, destination]) db.exec('pragma synchronous=FULL');
  initializeSource(origin);
  const source = sourcePort(origin);
  initializeTarget(destination, source.watermark().streamId);
  return {
    sourceFile, targetFile, origin, destination, source, target: targetPort(destination),
    close() {
      origin.close();
      destination.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function sampleEvent(i) {
  const at = new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString();
  const key = '模拟配置-' + Math.floor(i / 10) % 17;
  switch (i % 10) {
    case 0: return { type: 'setting.put', key, value: '初始值', at };
    case 1: return { type: 'setting.put', key, value: i % 3 ? '更新\n值' : null, at };
    case 2: return i % 20 === 2 ? { type: 'setting.delete', key } :
      { type: 'setting.put', key, value: '', at };
    default: return {
      type: 'meter.finalized',
      entry: {
        requestId: 'req-' + i, tenantId: 't' + i % 3, businessId: 'b' + i % 5,
        createdAt: at, completedAt: at, modelId: 'm' + i % 2,
        inputTokens: i % 4 === 0 ? null : i % 300, outputTokens: i % 19,
        latencyMs: i % 1000, status: i % 7 ? 'success' : 'error',
      },
    };
  }
}
