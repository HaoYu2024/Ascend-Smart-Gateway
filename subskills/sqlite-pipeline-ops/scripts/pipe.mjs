#!/usr/bin/env node
/**
 * pipe.mjs —— 对接管道（backfill / SinkPort）的运维与开发辅助。
 *
 * 网关把本地已落库的 request_logs 推给客户的主库/数仓/HTTP 接口：
 *
 *   request_logs(row id)  --[backfill 队列]-->  SinkPort.write(batch)  -->  远端
 *                       ^                        |
 *                       └── sink_cursors.cursor ←┘（成功投递才推进）
 *
 * 所以"管道健不健康"只看四件事，本脚本把它们一次算出来：
 *   1. 配置是否真的启用了管道（enabled / sink）
 *   2. 游标在哪里、停了多久（sink_cursors）
 *   3. 积压多少条（id > cursor 的行数）、最早一条是什么时候
 *   4. 死信文件有没有在长（on_failure=dead_letter 时）
 *
 * 子命令：
 *   status    管道现状（可 --base 读运行中网关的 /metrics）
 *   verify    对账：游标位置 vs 本地流水，可选和远端库逐表、逐日对比
 *   tail      看积压里最前面几条（排查"推上去的数据长什么样"）
 *   scaffold  生成一个新 sink 实现的骨架（对接开发从这里开始）
 *
 * 通用选项：--profile local|blank|perf  --db <库文件>  --json  --base <http://...>
 */
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');

process.stdout.on('error', (e) => {
  if (e && e.code === 'EPIPE') process.exit(0);
});

/* ------------------------------------------------------------------ 参数 */

function parseArgs(argv) {
  const out = {
    cmd: null,
    profile: process.env.SMART_GATE_PROFILE || 'local',
    db: null,
    base: null,
    json: false,
    remoteDb: null,
    days: 14,
    limit: 20,
    id: null,
    type: 'http',
    outFile: null,
    force: false,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`参数 ${a} 需要一个值`);
      i += 1;
      return v;
    };
    if (a === '--profile' || a === '-p') out.profile = next();
    else if (a === '--db' || a === '-d') out.db = next();
    else if (a === '--base' || a === '-b') out.base = next();
    else if (a === '--json') out.json = true;
    else if (a === '--remote-db') out.remoteDb = next();
    else if (a === '--days') out.days = Number(next());
    else if (a === '--limit' || a === '-n') out.limit = Number(next());
    else if (a === '--id') out.id = next();
    else if (a === '--type') out.type = next();
    else if (a === '--out' || a === '-o') out.outFile = next();
    else if (a === '--force') out.force = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('-')) throw new Error(`未知参数：${a}`);
    else positional.push(a);
  }
  out.cmd = positional[0] || 'status';
  return out;
}

const USAGE = `pipe.mjs —— 对接管道运维 v1.0

  node pipe.mjs status   [--profile local] [--db <file>] [--base http://127.0.0.1:3333] [--json]
  node pipe.mjs verify   [--profile local] [--db <file>] [--remote-db <远端库快照>] [--days 14] [--json]
  node pipe.mjs tail     [--profile local] [--limit 20] [--json]
  node pipe.mjs scaffold --id <sink-id> [--type http|sqlite|ndjson] --out <file.mjs> [--force]

约定：
  * 游标 = request_logs.id 的最大已投递值，存在 sink_cursors(sink_id, cursor, updated_at)。
  * 积压 = select count(*) from request_logs where id > cursor。
  * verify 有差异时退出码为 1，可直接接进定时任务。
`;

const ident = (n) => `"${String(n).replace(/"/g, '""')}"`;
const num = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US'));
const ago = (iso) => {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${(s / 3600).toFixed(1)} 小时前`;
  return `${(s / 86400).toFixed(1)} 天前`;
};

/* -------------------------------------------------------------- 配置/连接 */

async function loadConfigSafe(profile, warnings) {
  try {
    const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'config.mjs')).href);
    return mod.loadConfig({ rootDir: ROOT, profile });
  } catch (e) {
    warnings.push(`读不到 src/config.mjs（${e.message}），本次只按库文件判断`);
    return null;
  }
}

function openDb(file) {
  if (!existsSync(file)) throw new Error(`库不存在：${file}`);
  return new DatabaseSync(file, { readOnly: true });
}

function hasTable(db, name) {
  return Boolean(db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name));
}

function readCursor(db, sinkId) {
  if (!hasTable(db, 'sink_cursors')) return { exists: false, rows: [] };
  const rows = db.prepare('select sink_id, cursor, updated_at from sink_cursors order by sink_id').all();
  if (sinkId) {
    const hit = rows.find((r) => r.sink_id === sinkId);
    return { exists: Boolean(hit), cursor: hit ? Number(hit.cursor) : 0, updatedAt: hit?.updated_at, rows };
  }
  // 没指定 sink：取游标最大的那条（通常只有一条）
  const best = rows.reduce((a, b) => (Number(b.cursor) > Number(a?.cursor ?? -1) ? b : a), null);
  return {
    exists: Boolean(best),
    sinkId: best?.sink_id,
    cursor: best ? Number(best.cursor) : 0,
    updatedAt: best?.updated_at,
    rows,
  };
}

function logStats(db) {
  const maxId = Number(db.prepare('select max(id) as m from request_logs').get()?.m ?? 0);
  const total = Number(db.prepare('select count(*) as c from request_logs').get()?.c ?? 0);
  const newest = db.prepare('select created_at from request_logs order by id desc limit 1').get()?.created_at;
  const oldest = db.prepare('select created_at from request_logs order by id asc limit 1').get()?.created_at;
  return { maxId, total, newest, oldest };
}

/* ------------------------------------------------------------- status */

async function cmdStatus(opts) {
  const warnings = [];
  const config = await loadConfigSafe(opts.profile, warnings);
  const dbFile = path.resolve(opts.db || config?.storage?.path || path.join(ROOT, 'data', opts.profile, 'gateway.db'));
  const db = openDb(dbFile);
  try {
    const log = logStats(db);
    const backfill = config?.backfill || {};
    const cur = readCursor(db, null);
    // 演示数据（data_source='seed'）不参与补投，积压统计必须保持一致，否则会虚报
    const backlog = Number(
      db.prepare("select count(*) as c from request_logs where id > ? and data_source <> 'seed'").get(cur.cursor)?.c ?? 0,
    );
    const seedRows = Number(
      db.prepare("select count(*) as c from request_logs where data_source = 'seed'").get()?.c ?? 0,
    );
    const headRow = db
      .prepare("select id, created_at from request_logs where id > ? and data_source <> 'seed' order by id asc limit 1")
      .get(cur.cursor);

    let live = null;
    if (opts.base) live = await readMetrics(opts.base);

    const deadLetter = backfill.deadLetterPath || null;
    const deadInfo = deadLetter && existsSync(deadLetter)
      ? { path: deadLetter, size: statSync(deadLetter).size, lines: countLines(deadLetter) }
      : null;

    const verdict = [];
    if (config) {
      if (!backfill.enabled) verdict.push('管道未启用（backfill.enabled=false）：数据只留在本地库');
      if (backfill.sink === 'none') verdict.push('backfill.sink=none：没有实现模块，不会推送');
      if (!backfill.catchUp) verdict.push('backfill.catch_up=false：重启后不会补投旧流水');
    }
    if (cur.cursor && backlog === 0) verdict.push('已追平：游标 = 本地最大 id');
    if (backlog > 0 && cur.cursor) {
      const age = cur.updatedAt ? (Date.now() - Date.parse(cur.updatedAt)) / 60000 : null;
      if (age !== null && age > 10) verdict.push(`游标 ${age.toFixed(0)} 分钟没推进，而积压还有 ${num(backlog)} 条：怀疑对端不可用或 sink 报错`);
    }
    if (deadInfo && deadInfo.lines > 0) verdict.push(`死信文件有 ${num(deadInfo.lines)} 行：这批数据对端永久拒收，需人工处理`);
    if (live && live.smart_gate_sink_pending !== undefined && Number(live.smart_gate_sink_pending) > 0) {
      verdict.push(`运行中实例 pending=${live.smart_gate_sink_pending}：队列还没排空`);
    }

    const report = {
      profile: opts.profile,
      dbFile,
      configLoaded: Boolean(config),
      backfill: {
        enabled: backfill.enabled ?? null,
        sink: backfill.sink ?? null,
        batchSize: backfill.batchSize ?? null,
        intervalMs: backfill.intervalMs ?? null,
        timeoutMs: backfill.timeoutMs ?? null,
        onFailure: backfill.onFailure ?? null,
        onOverflow: backfill.onOverflow ?? null,
        catchUp: backfill.catchUp ?? null,
        deadLetterPath: deadLetter,
      },
      logs: log,
      sinkCursor: {
        exists: cur.exists,
        sinkId: cur.sinkId ?? null,
        cursor: cur.cursor,
        updatedAt: cur.updatedAt ?? null,
      },
      backlog,
      seedRows,
      head: headRow || null,
      deadLetter: deadInfo,
      live,
      warnings,
      verdict,
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return backlog > 0 && backfill.enabled ? 1 : 0;
    }

    const lines = [];
    lines.push(`# 对接管道状态 · profile=${opts.profile}`);
    lines.push('');
    lines.push(`库：\`${dbFile}\`${config ? '' : '（未读到配置）'}`);
    if (config) {
      lines.push(
        `配置：enabled=${backfill.enabled ? 'true' : 'false'} · sink=${backfill.sink} · ` +
          `batch=${backfill.batchSize} · interval=${backfill.intervalMs}ms · timeout=${backfill.timeoutMs}ms · ` +
          `on_failure=${backfill.onFailure} · on_overflow=${backfill.onOverflow}`,
      );
    }
    lines.push('');
    lines.push(`| 项 | 值 |`);
    lines.push('|---|---|');
    lines.push(`| 流水总数 | ${num(log.total)} |`);
    lines.push(`| 本地最大 id | ${num(log.maxId)} |`);
    lines.push(`| 游标 | ${cur.exists ? num(cur.cursor) : '无记录'}${cur.updatedAt ? `（${ago(cur.updatedAt)}）` : ''} |`);
    lines.push(`| 积压 | **${num(backlog)}** 条${report.seedRows ? `（另有 ${num(report.seedRows)} 条 seed 演示数据不参与补投）` : ''} |`);
    if (headRow) lines.push(`| 最早未投递 | id=${headRow.id} · ${headRow.created_at ?? '—'} |`);
    lines.push(`| 死信 | ${deadInfo ? `${num(deadInfo.lines)} 行 / ${num(deadInfo.size)} B` : '无'} |`);
    if (live) {
      const pick = ['smart_gate_sink_enabled', 'smart_gate_sink_pending', 'smart_gate_sink_cursor', 'smart_gate_sink_delivered_total', 'smart_gate_sink_failed_batches_total', 'smart_gate_sink_dropped_total'];
      const pairs = pick.filter((k) => live[k] !== undefined).map((k) => `${k.replace('smart_gate_', '')}=${live[k]}`);
      if (pairs.length) lines.push(`| 运行中实例 | ${pairs.join(' ')} |`);
    }
    lines.push('');
    if (cur.rows.length > 1) {
      lines.push('多条游标（多个 sink 共用本地库）：');
      for (const r of cur.rows) lines.push(`- \`${r.sink_id}\` cursor=${num(r.cursor)} ${r.updated_at ?? ''}`);
      lines.push('');
    }
    if (verdict.length > 0) {
      lines.push('判读：');
      for (const v of verdict) lines.push(`- ${v}`);
      lines.push('');
    }
    if (warnings.length > 0) {
      lines.push('提示：');
      for (const w of warnings) lines.push(`- ${w}`);
      lines.push('');
    }
    lines.push('下一步：`node pipe.mjs verify` 对账；`node pipe.mjs tail --limit 5` 看积压内容。');
    console.log(lines.join('\n'));
    return backlog > 0 && backfill.enabled ? 1 : 0;
  } finally {
    db.close();
  }
}

async function readMetrics(base) {
  const url = `${base.replace(/\/+$/, '')}/metrics`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const text = await res.text();
    const out = {};
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const m = /^(smart_gate_sink_[a-z_]+)\s+(.+)$/.exec(line.trim());
      if (m) out[m[1]] = Number(m[2]);
    }
    return out;
  } catch (e) {
    return { error: e.message };
  }
}

function countLines(file) {
  try {
    const text = readFileSync(file, 'utf8');
    if (!text) return 0;
    return text.split('\n').filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

/* ------------------------------------------------------------- verify */

function cmdVerify(opts) {
  const warnings = [];
  const dbFile = path.resolve(
    opts.db || path.join(ROOT, 'data', opts.profile, 'gateway.db'),
  );
  const db = openDb(dbFile);
  const problems = [];
  try {
    const log = logStats(db);
    const cur = readCursor(db, null);
    const pushed = cur.cursor ? Number(
      db.prepare('select count(*) as c from request_logs where id <= ?').get(cur.cursor)?.c ?? 0,
    ) : 0;
    const backlog = cur.cursor
      ? Number(
          db.prepare("select count(*) as c from request_logs where id > ? and data_source <> 'seed'").get(cur.cursor)?.c ?? 0,
        )
      : Number(
          db.prepare("select count(*) as c from request_logs where data_source <> 'seed'").get()?.c ?? 0,
        );

    if (!cur.exists) problems.push('sink_cursors 没有记录：管道从未成功投递过（或从未启动）');
    if (cur.cursor > log.maxId) problems.push(`游标 ${cur.cursor} 大于本地最大 id ${log.maxId}：库被换过或游标被手工改过`);
    const dup = db.prepare('select count(*) as c from (select request_id from request_logs group by 1 having count(*) > 1)').get();
    if (Number(dup?.c ?? 0) > 0) problems.push(`request_logs 有 ${dup.c} 个重复 request_id：违背唯一约束口径`);

    const report = {
      profile: opts.profile,
      dbFile,
      cursor: cur.cursor,
      updatedAt: cur.updatedAt ?? null,
      maxId: log.maxId,
      pushedRows: pushed,
      backlog,
      duplicates: Number(dup?.c ?? 0),
      problems,
      remote: null,
    };

    // 和远端库对比：只比能对上的表，按"总数 + 按天"两级定位漂移
    if (opts.remoteDb) {
      if (!existsSync(opts.remoteDb)) throw new Error(`--remote-db 不存在：${opts.remoteDb}`);
      const remote = openDb(opts.remoteDb);
      try {
        const candidates = ['request_logs', 'usage_hourly', 'usage_daily', 'settings', 'audit_logs'];
        const tables = [];
        for (const name of candidates) {
          if (!hasTable(db, name) || !hasTable(remote, name)) continue;
          const localCount = Number(db.prepare(`select count(*) as c from ${ident(name)}`).get()?.c ?? 0);
          const remoteCount = Number(remote.prepare(`select count(*) as c from ${ident(name)}`).get()?.c ?? 0);
          tables.push({ table: name, local: localCount, remote: remoteCount, delta: localCount - remoteCount });
        }
        const perDay = [];
        if (hasTable(remote, 'request_logs')) {
          const localByDay = db.prepare(
            'select substr(created_at,1,10) as day, count(*) as n from request_logs group by 1 order by 1 desc limit ?',
          ).all(opts.days);
          const remoteStmt = remote.prepare(
            'select count(*) as n from request_logs where substr(created_at,1,10) = ?',
          );
          for (const row of localByDay) {
            const rn = Number(remoteStmt.get(row.day)?.n ?? 0);
            if (rn !== Number(row.n)) perDay.push({ day: row.day, local: Number(row.n), remote: rn, delta: Number(row.n) - rn });
          }
          if (perDay.length > 0) problems.push(`与远端库有 ${perDay.length} 天流水条数不一致（看 remote.perDay）`);
        }
        const remoteCursor = readCursor(remote, null);
        if (remoteCursor.exists && cur.exists && Number(remoteCursor.cursor) !== Number(cur.cursor)) {
          problems.push(`远端游标 ${remoteCursor.cursor} ≠ 本地游标 ${cur.cursor}`);
        }
        for (const t of tables) if (t.delta !== 0) problems.push(`表 ${t.table} 条数不一致：本地 ${t.local} / 远端 ${t.remote}`);
        report.remote = { path: opts.remoteDb, tables, perDay, cursor: remoteCursor.exists ? remoteCursor.cursor : null };
      } finally {
        remote.close();
      }
    }

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return problems.length > 0 ? 1 : 0;
    }

    const lines = [];
    lines.push(`# 管道对账 · profile=${opts.profile}`);
    lines.push('');
    lines.push(`- 库：\`${report.dbFile}\``);
    lines.push(`- 游标：${cur.exists ? num(report.cursor) : '无记录'}${report.updatedAt ? `（${ago(report.updatedAt)}）` : ''}`);
    lines.push(`- 本地最大 id：${num(report.maxId)} · 已投递区间行数：${num(report.pushedRows)}（含 seed）· 积压：${num(report.backlog)}`);
    lines.push('');
    if (report.remote) {
      lines.push(`## 与远端库对比：\`${report.remote.path}\``);
      lines.push('');
      lines.push('| 表 | 本地 | 远端 | 差值 |');
      lines.push('|---|---:|---:|---:|');
      for (const t of report.remote.tables) {
        lines.push(`| ${t.table} | ${num(t.local)} | ${num(t.remote)} | ${t.delta === 0 ? '0' : `**${t.delta}**`} |`);
      }
      if (report.remote.perDay.length > 0) {
        lines.push('');
        lines.push('按天不一致：');
        lines.push('');
        lines.push('| 日期 | 本地 | 远端 | 差值 |');
        lines.push('|---|---:|---:|---:|');
        for (const d of report.remote.perDay.slice(0, 20)) {
          lines.push(`| ${d.day} | ${num(d.local)} | ${num(d.remote)} | **${d.delta}** |`);
        }
      }
      lines.push('');
    }
    if (problems.length === 0) {
      lines.push('结论：**一致**（本地流水与游标、以及远端快照都对得上）');
    } else {
      lines.push('结论：发现下列问题');
      for (const p of problems) lines.push(`- ${p}`);
    }
    if (warnings.length > 0) {
      lines.push('');
      for (const w of warnings) lines.push(`> ${w}`);
    }
    console.log(lines.join('\n'));
    return problems.length > 0 ? 1 : 0;
  } finally {
    db.close();
  }
}

/* --------------------------------------------------------------- tail */

function cmdTail(opts) {
  const dbFile = path.resolve(opts.db || path.join(ROOT, 'data', opts.profile, 'gateway.db'));
  const db = openDb(dbFile);
  try {
    const cur = readCursor(db, null);
    const rows = db
      .prepare(
        `select id, request_id, model_id, status, http_status, created_at
           from request_logs where id > ? and data_source <> 'seed' order by id asc limit ?`,
      )
      .all(cur.cursor || 0, Math.max(1, opts.limit));
    if (opts.json) {
      console.log(JSON.stringify({ cursor: cur.cursor, rows }, null, 2));
      return 0;
    }
    console.log(`# 积压队首（游标 ${cur.cursor || 0} 之后共取 ${rows.length} 条）`);
    console.log('');
    if (rows.length === 0) {
      console.log('（没有积压：游标已经到本地最大 id）');
      return 0;
    }
    console.log('| id | request_id | model | status | http | created_at |');
    console.log('|---:|---|---|---|---:|---|');
    for (const r of rows) {
      console.log(`| ${r.id} | ${r.request_id} | ${r.model_id ?? '—'} | ${r.status} | ${r.http_status ?? '—'} | ${r.created_at} |`);
    }
    return 0;
  } finally {
    db.close();
  }
}

/* ----------------------------------------------------------- scaffold */

const TEMPLATES = {
  http: `/**
 * SinkPort 实现骨架（HTTP 批量投递）—— 由 pipe.mjs scaffold 生成。
 *
 * 必读契约（src/sink/port.mjs）：至少一次投递；同一条流水可能来两次，
 * 幂等靠 batch 里每条都带的 requestId，对端要按它去重。
 */
import { Sink } from '<ABS_PORT>';

export class HttpBatchSink extends Sink {
  constructor({ url = process.env.SG_SINK_URL, id = 'SINK_ID' } = {}) {
    super();
    this.url = url;
    this.id = id;
  }

  describe() {
    return { id: this.id, type: 'http', capabilities: { idempotentKeys: true, batch: true } };
  }

  async ensure() {
    if (!this.url) throw new Error('缺少 SG_SINK_URL');
    // 建议在这里做一次探活（HEAD/POST 空批次），失败就抛，框架会把 sink 标成 down
  }

  async write(batch, { signal } = {}) {
    if (signal?.aborted) throw new Error('aborted before write');
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: batch }),
      signal,
    });
    if (!res.ok) {
      // 抛错 = 整批未接受，框架会整批重投（对端需按 requestId 幂等）
      throw new Error(\`sink HTTP \${res.status}: \${(await res.text()).slice(0, 200)}\`);
    }
    const body = await res.json().catch(() => ({}));
    // 部分接受也能表达：{ accepted, rejected: [{ requestId, retryable }] }
    return { accepted: body.accepted ?? batch.length };
  }

  async close() {}
}

export default new HttpBatchSink();
`,
  sqlite: `/**
 * SinkPort 实现骨架（写另一个 SQLite 库）—— 由 pipe.mjs scaffold 生成。
 *
 * 适用：把本地流水汇到一张中心库；或先在本地验证通路，再换成 PG/HTTP。
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Sink } from '<ABS_PORT>';

export class SqliteSink extends Sink {
  constructor({ file = process.env.SG_SINK_DB, id = 'SINK_ID' } = {}) {
    super();
    this.file = file;
    this.id = id;
    this.db = null;
    this.stmt = null;
  }

  describe() {
    return { id: this.id, type: 'sqlite', capabilities: { idempotentKeys: true, batch: true } };
  }

  async ensure() {
    if (!this.file) throw new Error('缺少 SG_SINK_DB');
    this.db = new DatabaseSync(path.resolve(this.file));
    this.db.exec('pragma journal_mode = wal');
    // 目标表结构按需自建；正式对接时改成"只校验不建表"，由 DBA 管理 DDL
    this.db.exec(\`create table if not exists request_logs_mirror (
      request_id text primary key,
      tenant_id text, user_id text, business_id text, model_id text,
      status text, input_tokens integer, output_tokens integer,
      latency_ms real, created_at text, imported_at text
    )\`);
    this.stmt = this.db.prepare(\`insert into request_logs_mirror
      (request_id, tenant_id, user_id, business_id, model_id, status, input_tokens, output_tokens, latency_ms, created_at, imported_at)
      values (?,?,?,?,?,?,?,?,?,?,?)
      on conflict(request_id) do nothing\`);
  }

  async write(batch) {
    const importedAt = new Date().toISOString();
    this.db.exec('begin immediate');
    try {
      let accepted = 0;
      for (const e of batch) {
        const r = this.stmt.run(
          e.requestId ?? e.request_id, e.tenantId ?? null, e.userId ?? null, e.businessId ?? null,
          e.modelId ?? null, e.status ?? null, e.inputTokens ?? null, e.outputTokens ?? null,
          e.latencyMs ?? null, e.createdAt ?? null, importedAt,
        );
        accepted += Number(r.changes ?? 0);
      }
      this.db.exec('commit');
      return { accepted };
    } catch (err) {
      try { this.db.exec('rollback'); } catch { /* ignore */ }
      throw err;
    }
  }

  async close() {
    try { this.db?.close(); } catch { /* ignore */ }
  }
}

export default new SqliteSink();
`,
  ndjson: `/**
 * SinkPort 实现骨架（追加 NDJSON 文件）—— 由 pipe.mjs scaffold 生成。
 * 最省事的落地方式：先落文件，再由离线作业导入主库。
 */
import { createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';
import { Sink } from '<ABS_PORT>';

export class NdjsonSink extends Sink {
  constructor({ file = process.env.SG_SINK_FILE || './data/sink-SINK_ID.ndjson', id = 'SINK_ID' } = {}) {
    super();
    this.file = path.resolve(file);
    this.id = id;
    this.stream = null;
  }

  describe() {
    return { id: this.id, type: 'ndjson', capabilities: { idempotentKeys: false, batch: true } };
  }

  async ensure() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    this.stream = createWriteStream(this.file, { flags: 'a', encoding: 'utf8' });
    await new Promise((resolve, reject) => {
      this.stream.once('open', resolve);
      this.stream.once('error', reject);
    });
  }

  async write(batch, { signal } = {}) {
    if (signal?.aborted) throw new Error('aborted before write');
    await new Promise((resolve, reject) => {
      this.stream.write(batch.map((e) => JSON.stringify(e)).join('\\n') + '\\n', (err) => (err ? reject(err) : resolve()));
    });
    return { accepted: batch.length };
  }

  async close() {
    if (!this.stream) return;
    const s = this.stream;
    this.stream = null;
    await new Promise((resolve) => s.end(resolve));
  }
}

export default new NdjsonSink();
`,
};

/**
 * 生成 import 说明符：优先相对的 `./x.mjs` / `../x.mjs`（可读、可跨目录搬），
 * 跨盘符时退回 file:// URL —— ESM 不接受 `E:\...` 这种裸路径。
 */
function moduleSpecifier(fromFile, toFile) {
  const rel = path.relative(path.dirname(fromFile), toFile).replace(/\\/g, '/');
  if (rel.startsWith('..')) return rel;
  if (rel && !path.isAbsolute(rel)) return `./${rel}`;
  return pathToFileURL(toFile).href;
}

function cmdScaffold(opts) {
  if (!opts.id) throw new Error('scaffold 需要 --id（对应 backfill.sink 里的模块标识）');
  if (!opts.outFile) throw new Error('scaffold 需要 --out <输出 .mjs 路径>');
  const tpl = TEMPLATES[opts.type];
  if (!tpl) throw new Error(`--type 只支持 ${Object.keys(TEMPLATES).join('|')}`);
  const outFile = path.resolve(opts.outFile);
  if (existsSync(outFile) && !opts.force) {
    throw new Error(`${outFile} 已存在。确认覆盖加 --force。`);
  }
  const portPath = path.join(ROOT, 'src', 'sink', 'port.mjs');
  const specifier = moduleSpecifier(outFile, portPath);
  const code = tpl.replaceAll('<ABS_PORT>', specifier).replaceAll('SINK_ID', opts.id);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, code, 'utf8');
  const relToRoot = path.relative(ROOT, outFile).replace(/\\/g, '/');
  const sinkConfig = relToRoot.startsWith('..') ? outFile.replace(/\\/g, '/') : relToRoot;
  console.log(`已生成 ${outFile}（type=${opts.type}, id=${opts.id}）`);
  console.log(`import 写法：${specifier}`);
  console.log('');
  console.log('接下来：');
  console.log(`  1) 实现 ensure()/write()/close()，把对端地址与凭据放 .env（不要写进代码）`);
  console.log(`  2) 契约自检（不需要网关在跑）：`);
  console.log(`     node scripts/conformance.mjs --sink "${outFile}" --profile blank`);
  console.log(`  3) 在 config/gateway.<profile>.yaml 打开管道（sink 填模块路径，不是 id）：`);
  console.log(`     backfill: { enabled: true, sink: "${sinkConfig}" }`);
  console.log(`  4) 重启后用 node pipe.mjs status 看游标是否推进、积压是否下降`);
  return 0;
}

/* ---------------------------------------------------------------- main */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  switch (opts.cmd) {
    case 'status':
      return cmdStatus(opts);
    case 'verify':
      return cmdVerify(opts);
    case 'tail':
      return cmdTail(opts);
    case 'scaffold':
      return cmdScaffold(opts);
    default:
      console.error(`未知子命令：${opts.cmd}\n\n${USAGE}`);
      return 2;
  }
}

try {
  process.exitCode = await main();
} catch (e) {
  console.error(`[pipe] ${e.message}`);
  process.exitCode = 1;
}
