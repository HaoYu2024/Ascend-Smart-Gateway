#!/usr/bin/env node
/**
 * sq.mjs —— 安全地对着 SQLite 跑一条 SQL：默认只读、默认表格输出、写操作必须显式 --write。
 *
 * 设计取舍：
 *   * 只读是默认值。二次开发/运维最容易出的事故是"只想看一下"却改到了客户库。
 *   * 写操作要 --write，并且默认在一个事务里执行完再提交；--dry-run 会跑完再回滚。
 *   * 不给 SQL 拼字符串的机会：参数用 --arg 传，SQL 里的 ? 按顺序绑定。
 *
 * 用法：
 *   node sq.mjs "select count(*) from request_logs"
 *   node sq.mjs "select status, count(*) c from request_logs group by 1 order by c desc" --format md
 *   node sq.mjs "select * from api_keys where tenant_id = ?" --arg t001 --format json
 *   node sq.mjs --file q.sql --format csv
 *   node sq.mjs "select * from request_logs" --explain
 *   node sq.mjs "update api_keys set status='paused' where id = ?" --arg key_x --write --dry-run
 *   node sq.mjs "update api_keys set status='paused' where id = ?" --arg key_x --write
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');

process.stdout.on('error', (e) => {
  if (e && e.code === 'EPIPE') process.exit(0);
});

const USAGE = `sq.mjs —— 安全 SQL 执行器 v1.0

  node sq.mjs [<sql> | --file <sql 文件>] [选项]

选项:
  --db <file>          直接指定库文件（备份、客户库）
  --profile <p>        local|blank|perf（默认 local，或 SMART_GATE_PROFILE）
  --arg <value>        绑定 ? 占位符，可重复，按顺序
  --format <fmt>       table（默认）| json | csv | md
  --limit <n>          只显示前 n 行（默认 100，0=全部）
  --explain            前面加 explain query plan
  --write              允许写（否则只读连接，写会直接报错）
  --dry-run            跑完回滚，只报告影响行数
  --no-tx              不包事务（VACUUM / ATTACH / PRAGMA journal_mode 必须用）
  --quiet              不打印 SQL 回显

例子:
  node sq.mjs "select count(*) from request_logs"
  node sq.mjs "select * from api_keys where tenant_id=?" --arg t001 --format json
  node sq.mjs --file fix.sql --write --dry-run
  node sq.mjs "vacuum into 'D:/backup/gateway.db'" --write --no-tx
`;

function parseArgs(argv) {
  const out = {
    sql: null,
    file: null,
    db: null,
    profile: process.env.SMART_GATE_PROFILE || 'local',
    args: [],
    format: 'table',
    limit: 100,
    explain: false,
    write: false,
    dryRun: false,
    noTx: false,
    quiet: false,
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
    if (a === '--db' || a === '-d') out.db = next();
    else if (a === '--profile' || a === '-p') out.profile = next();
    else if (a === '--file') out.file = next();
    else if (a === '--arg') out.args.push(next());
    else if (a === '--format') out.format = next();
    else if (a === '--limit' || a === '-n') out.limit = Number(next());
    else if (a === '--explain') out.explain = true;
    else if (a === '--write') out.write = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--no-tx') out.noTx = true;
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('-')) throw new Error(`未知参数：${a}`);
    else positional.push(a);
  }
  if (positional.length > 0) out.sql = positional.join(' ');
  if (!['table', 'json', 'csv', 'md'].includes(out.format)) {
    throw new Error(`--format 只支持 table|json|csv|md，收到 ${out.format}`);
  }
  if (!Number.isFinite(out.limit) || out.limit < 0) out.limit = 100;
  return out;
}

function resolveDb(opts) {
  const file = path.resolve(opts.db || path.join(ROOT, 'data', opts.profile, 'gateway.db'));
  if (!existsSync(file)) {
    const known = ['local', 'blank', 'perf'].filter((p) => existsSync(path.join(ROOT, 'data', p, 'gateway.db')));
    throw new Error(`库不存在：${file}\n现有 profile 库：${known.length ? known.join(', ') : '（无）'}`);
  }
  return file;
}

const isQuery = (sql) => /^\s*(select|with|pragma|explain|values)\b/i.test(sql);

/** 把值变成表格里的一格；NULL 与空串必须能区分 */
function cell(value, maxWidth = 48) {
  if (value === null) return 'NULL';
  if (value === undefined) return '';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
  if (value instanceof Uint8Array) return `<blob ${value.length}B>`;
  let s = String(value).replace(/\r?\n/g, '\\n');
  if (s.length > maxWidth) s = `${s.slice(0, maxWidth - 1)}…`;
  return s;
}

const displayWidth = (s) => [...s].reduce((w, ch) => w + (ch.codePointAt(0) > 0x2e80 ? 2 : 1), 0);
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - displayWidth(s)));

function renderTable(rows) {
  if (rows.length === 0) return '（0 行）';
  const cols = Object.keys(rows[0]);
  const cells = rows.map((r) => cols.map((c) => cell(r[c])));
  const widths = cols.map((c, i) =>
    Math.min(48, Math.max(displayWidth(c), ...cells.map((row) => displayWidth(row[i])))),
  );
  const numeric = cols.map((c, i) => rows.every((r) => r[c] === null || typeof r[c] === 'number'));
  const line = (cellsRow, header = false) =>
    cellsRow
      .map((v, i) => {
        const shown = displayWidth(v) > widths[i] ? `${v.slice(0, widths[i] - 1)}…` : v;
        return numeric[i] && !header
          ? ' '.repeat(Math.max(0, widths[i] - displayWidth(shown))) + shown // 数字右对齐，便于扫一眼比大小
          : pad(shown, widths[i]);
      })
      .join('  ')
      .trimEnd();
  const out = [line(cols, true), widths.map((w) => '-'.repeat(w)).join('  ')];
  for (const row of cells) out.push(line(row));
  return out.join('\n');
}

function renderCsv(rows) {
  if (rows.length === 0) return '';
  const cols = Object.keys(rows[0]);
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}

function renderMd(rows) {
  if (rows.length === 0) return '（0 行）';
  const cols = Object.keys(rows[0]);
  const out = [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`];
  for (const r of rows) out.push(`| ${cols.map((c) => cell(r[c]).replace(/\|/g, '\\|')).join(' | ')} |`);
  return out.join('\n');
}

function render(rows, format) {
  if (format === 'json') return JSON.stringify(rows, null, 2);
  if (format === 'csv') return renderCsv(rows);
  if (format === 'md') return renderMd(rows);
  return renderTable(rows);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  let sql = opts.file ? readFileSync(path.resolve(opts.file), 'utf8') : opts.sql;
  if (!sql || !sql.trim()) {
    console.error(USAGE);
    return 2;
  }
  sql = sql.replace(/^\uFEFF/, '').trim();
  // 开头的注释不影响"这是读还是写"的判断
  const head = sql.replace(/^(?:\s*--[^\n]*\n|\s*\/\*[\s\S]*?\*\/)*/, '').trimStart();

  const startsWithQuery = isQuery(head);
  const statementCount = sql.split(';').filter((s) => s.trim()).length;

  // 只读连接下让 SQLite 自己拒绝写：比"检查关键字"可靠得多
  if (!opts.write && statementCount > 0 && !startsWithQuery) {
    console.error(
      `[sq] 这条语句看起来会写库，但没给 --write。\n` +
        `     确认要写就加 --write（配合 --dry-run 先看影响行数）。\n` +
        `     SQL: ${sql.split('\n')[0].slice(0, 120)}`,
    );
    return 3;
  }
  if (!opts.write && statementCount > 1) {
    // 只读连接里多语句用 exec，但结果集拿不到；明确拒绝，避免"跑了但没看到"
    console.error(
      '[sq] 读模式下只支持单条语句（多语句拿不到结果集）。\n' +
        '     要么拆成多条命令，要么用 --file 脚本 + --write（写脚本）。',
    );
    return 3;
  }

  const dbFile = resolveDb(opts);
  if (!opts.quiet) {
    console.log(`-- ${dbFile} ${opts.write ? '[read-write]' : '[read-only]'}${opts.dryRun ? ' [dry-run]' : ''}`);
    console.log(`-- ${sql.replace(/\s+/g, ' ').slice(0, 300)}`);
  }

  const db = opts.write ? new DatabaseSync(dbFile) : new DatabaseSync(dbFile, { readOnly: true });
  const started = Date.now();
  try {
    if (opts.write) db.exec('pragma busy_timeout = 5000');

    if (!opts.write) {
      const text = statementCount > 1 ? sql.replace(/;\s*$/, '') : sql.replace(/;\s*$/, '');
      const stmt = db.prepare(opts.explain ? `explain query plan ${text}` : text);
      const rows = stmt.all(...opts.args);
      const total = rows.length;
      const shown = opts.limit > 0 && total > opts.limit ? rows.slice(0, opts.limit) : rows;
      console.log(render(shown, opts.format));
      if (shown.length !== total) {
        console.log(`\n-- 显示 ${shown.length} / ${total} 行（--limit ${opts.limit}，0 表示全部）`);
      } else if (total > 0) {
        console.log(`\n-- ${total} 行 · ${Date.now() - started}ms`);
      }
      return 0;
    }

    // 写模式：多语句走 exec，单语句走 prepare/run 以拿到 changes
    // --no-tx 用于 VACUUM / ATTACH / PRAGMA journal_mode 这类"不能在事务里跑"的语句
    if (!opts.noTx) db.exec('begin immediate');
    let result = { changes: 0, lastInsertRowid: 0 };
    try {
      if (opts.explain) {
        throw new Error('--explain 只用于读语句');
      }
      if (statementCount > 1) {
        db.exec(sql);
        result = { changes: -1, lastInsertRowid: -1 };
      } else {
        const stmt = db.prepare(sql.replace(/;\s*$/, ''));
        const r = stmt.run(...opts.args);
        result = { changes: Number(r.changes ?? 0), lastInsertRowid: Number(r.lastInsertRowid ?? 0) };
        // 有些语句（VACUUM/ATTACH/PRAGMA）用 prepare().run() 也能跑，但 changes 为 0
      }
      if (opts.noTx) {
        /* 已经自动提交 */
      } else if (opts.dryRun) {
        db.exec('rollback');
      } else {
        db.exec('commit');
      }
    } catch (e) {
      if (!opts.noTx) {
        try {
          db.exec('rollback');
        } catch {
          /* 已经回滚过了 */
        }
      }
      throw e;
    }
    console.log(
      opts.noTx
        ? `-- 已执行（无事务）。changes=${result.changes}`
        : opts.dryRun
          ? `-- dry-run：已回滚。changes=${result.changes}（changes=-1 表示多语句脚本，按语句自行统计）`
          : `-- 已提交。changes=${result.changes}${result.lastInsertRowid ? ` lastInsertRowid=${result.lastInsertRowid}` : ''}`,
    );
    return 0;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

try {
  process.exitCode = main();
} catch (e) {
  const msg = String(e?.message || e);
  if (/readonly|read-only|attempt to write/i.test(msg)) {
    console.error(`[sq] 只读连接拒绝了写入：加 --write 再试。\n     原始错误：${msg}`);
    process.exitCode = 3;
  } else if (/no such table|no such column/i.test(msg)) {
    console.error(
      `[sq] ${msg}\n     → 先跑 node schema.mjs --find <列名片段> 对齐真实结构，不要凭记忆写列名。`,
    );
    process.exitCode = 1;
  } else {
    console.error(`[sq] ${msg}`);
    process.exitCode = 1;
  }
}
