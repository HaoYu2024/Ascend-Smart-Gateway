// Reference ports for the two-file experiment. Only initialize new temporary databases.
import { createHash, randomUUID } from 'node:crypto';
import { withTransaction } from '../../src/db.mjs';
import { Store } from '../../src/repo.mjs';

const checksum = (streamId, seq, payload) =>
  createHash('sha256').update(JSON.stringify([streamId, seq, payload])).digest('hex');

function writer(db) {
  const store = new Store(db, { aggregation: { incremental: true }, metering: { recordUserAgent: true } });
  const put = db.prepare('insert into settings(key,value,updated_at) values(?,?,?) on conflict(key) do update set value=excluded.value,updated_at=excluded.updated_at');
  const remove = db.prepare('delete from settings where key=?');
  return (event) => {
    switch (event.type) {
      case 'meter.finalized':
        if (!event.entry.requestId || !event.entry.createdAt || !event.entry.completedAt) {
          throw new Error('Finalized entry requires identity and timestamps');
        }
        store.insertRequestLog(event.entry);
        store.accumulateUsage(event.entry);
        break;
      case 'setting.put':
        put.run(event.key, event.value, event.at);
        break;
      case 'setting.delete':
        remove.run(event.key);
        break;
      default: throw new Error('Unsupported event type');
    }
  };
}

export function initializeSource(db) {
  withTransaction(db, () => {
    db.exec('create table feed_state(id integer primary key check(id=1), stream_id text not null, head integer not null); create table feed(seq integer primary key, payload text not null, digest text not null)');
    db.prepare('insert into feed_state values(1,?,0)').run(randomUUID());
  });
}

export function sourcePort(db) {
  const state = db.prepare('select stream_id as streamId, head from feed_state where id=1');
  const read = db.prepare('select seq,payload,digest from feed where seq>? and seq<=? order by seq limit ?');
  const append = db.prepare('insert into feed values(?,?,?)');
  const update = db.prepare('update feed_state set head=? where id=1');
  const write = writer(db);
  return {
    watermark: () => state.get(),
    readAfter: (cursor, head, size) => read.all(cursor, head, size),
    append(events) {
      withTransaction(db, () => {
        let { streamId, head } = state.get();
        for (const event of events) {
          const payload = JSON.stringify(event);
          write(event);
          head++;
          append.run(head, payload, checksum(streamId, head, payload));
        }
        update.run(head);
      });
    },
  };
}

export function initializeTarget(db, streamId) {
  withTransaction(db, () => {
    db.exec('create table feed_cursor(id integer primary key check(id=1), stream_id text not null, position integer not null)');
    db.prepare('insert into feed_cursor values(1,?,0)').run(streamId);
  });
}

export function targetPort(db) {
  const state = db.prepare('select stream_id,position from feed_cursor where id=1');
  const update = db.prepare('update feed_cursor set position=? where id=1');
  const write = writer(db);
  function position(streamId) {
    const row = state.get();
    if (row.stream_id !== streamId) throw new Error('Source identity mismatch');
    return row.position;
  }
  return {
    position,
    commit(streamId, expected, events) {
      return withTransaction(db, () => {
        let cursor = position(streamId);
        if (cursor !== expected) return { applied: false, position: cursor };
        for (const event of events) {
          cursor++;
          if (event.seq !== cursor || checksum(streamId, cursor, event.payload) !== event.digest) {
            throw new Error(`Invalid source event at sequence ${cursor}`);
          }
          write(JSON.parse(event.payload));
        }
        update.run(cursor);
        return { applied: true, position: cursor };
      });
    },
  };
}

// Offline acceptance check. Run after writers have drained. Project every business column.
export function reconcile(db, sourceFile) {
  const keys = {
    request_logs: ['request_id'],
    usage_hourly: ['bucket','tenant_id','user_id','business_id','model_id'],
    usage_daily: ['bucket','tenant_id','user_id','business_id','model_id'],
    settings: ['key'],
  };
  const differences = [];
  db.prepare('attach database ? as origin').run(sourceFile);
  try {
    db.exec('begin');
    try {
      const watermark = db.prepare('select stream_id,head from origin.feed_state').get();
      const cursor = db.prepare('select stream_id,position from main.feed_cursor').get();
      if (watermark.stream_id !== cursor.stream_id || watermark.head !== cursor.position) {
        differences.push({ table: 'feed_cursor', head: watermark.head, position: cursor.position });
      }
      for (const [table, key] of Object.entries(keys)) {
        const cols = db.prepare(`pragma main.table_info(${table})`).all()
          .map(row => row.name).filter(name => !(table === 'request_logs' && name === 'id'));
        const valueCols = cols.filter(col => !key.includes(col));
        for (const [left,right] of [['origin','main'],['main','origin']]) {
          const join = key.map(k => `a.${k}=b.${k}`).join(' and ');
          const mismatch = valueCols.map(k => `a.${k} is not b.${k}`).join(' or ');
          const condition = left === 'origin' ? `b.${key[0]} is null or ${mismatch}` : `b.${key[0]} is null`;
          const row = db.prepare(`select ${key.map(k => 'a.'+k).join(',')} from ${left}.${table} a left join ${right}.${table} b on ${join} where ${condition} limit 1`).get();
          if (row) differences.push({ table, side: left, key: { ...row } });
        }
      }
    } finally {
      db.exec('rollback'); // read-only snapshot
    }
  } finally {
    db.exec('detach database origin');
  }
  return differences;
}
