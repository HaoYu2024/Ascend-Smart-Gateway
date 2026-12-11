#!/usr/bin/env node
/**
 * schema.mjs —— 自动抓取 SQLite 结构（本机文件或远端服务器上的库）。
 *
 * 存在的理由：子技能不应该背表结构。任何"写 SQL 之前先跑一次 schema.mjs"，
 * 列名、类型、主键、索引、外键、行数、`user_version` 全部现取现用，
 * 网关卡升级（新增迁移）后也不会让 skill 里的静态说明过期。
 *
 * 用法（Windows 上建议用同目录的 schema.cmd，它会自动找项目自带 Node）：
 *
 *   node schema.mjs                                  # 默认 data/local/gateway.db，Markdown 概览
 *   node schema.mjs --profile perf                   # 压测库
 *   node schema.mjs --db D:\backup\gateway.db        # 任意库（备份、客户现场拷回的库）
 *   node schema.mjs --tables request_logs,usage_daily
 *   node schema.mjs --find expires                  # 哪些表有匹配的列（避免猜列名）
 *   node schema.mjs --format json --out schema.json  # 给管道/脚本消费
 *   node schema.mjs --format ddl                     # 原始 create 语句
 *   node schema.mjs --remote /data/smart-gate/data/local/gateway.db   # 远端（走 ssh-remote-exec）
 *   node schema.mjs --remote <path> --ssh-target root@10.0.0.11      # 远端（走系统 ssh）
 *
 * 远端模式不会把库拉回本地：把一段 Python 脚本用 base64 送过去，用标准库 sqlite3
 * 只读打开、输出 JSON，本地再用同一套渲染。因此远端只需要 python3。
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');

// 被 `| head` / `Select-Object -First` 截断时安静退出，而不是抛 EPIPE 堆栈
process.stdout.on('error', (e) => {
  if (e && e.code === 'EPIPE') process.exit(0);
});

/* ------------------------------------------------------------------ 参数 */

function parseArgs(argv) {
  const out = {
    profile: process.env.SMART_GATE_PROFILE || 'local',
    db: null,
    tables: null,
    find: null,
    format: 'md',
    out: null,
    rows: true,
    remote: null,
    sshTarget: null,
    sshPort: 22,
    sshKey: null,
    channel: 'auto',
    remoteExec: path.join(ROOT, 'subskills', 'ssh-remote-exec', 'remote_exec.py'),
    python: 'python3',
    help: false,
  };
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
    else if (a === '--tables' || a === '-t') out.tables = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--find' || a === '-f') out.find = next();
    else if (a === '--format') out.format = next();
    else if (a === '--out' || a === '-o') out.out = next();
    else if (a === '--no-rows') out.rows = false;
    else if (a === '--remote') out.remote = next();
    else if (a === '--ssh-target') out.sshTarget = next();
    else if (a === '--ssh-port') out.sshPort = Number(next());
    else if (a === '--ssh-key') out.sshKey = next();
    else if (a === '--channel') out.channel = next();
    else if (a === '--remote-exec') out.remoteExec = next();
    else if (a === '--python') out.python = next();
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--print-remote-py') out.printRemotePy = true;
    else if (a === '--from-json') out.fromJson = next();
    else throw new Error(`未知参数：${a}（--help 看用法）`);
  }
  if (!['md', 'json', 'ddl', 'names'].includes(out.format)) {
    throw new Error(`--format 只支持 md|json|ddl|names，收到 ${out.format}`);
  }
  return out;
}

const USAGE = `schema.mjs —— 自动抓取 SQLite 结构 v1.0

本机:
  node schema.mjs [--db <file> | --profile local|blank|perf]
                  [--tables a,b] [--find <regex>] [--no-rows]
                  [--format md|json|ddl|names] [--out <file>]

远端（库在服务器上，不在本机拉回来）:
  node schema.mjs --remote <远端库路径> [--channel auto|ssh|remote-exec]
                  [--ssh-target user@host] [--ssh-port 22] [--ssh-key <key>]
                  [--remote-exec <remote_exec.py>] [--python python3]
`;

/* ------------------------------------------------------------ 本机读取 */

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

function localIntrospect(dbPath, { rows = true } = {}) {
  const { DatabaseSync } = require_node_sqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const q = (sql, ...args) => db.prepare(sql).all(...args);
    const first = (sql, ...args) => db.prepare(sql).get(...args);
    const report = {
      target: { kind: 'local', path: dbPath, profile: null },
      userVersion: Number(first('pragma user_version')?.user_version ?? 0),
      journalMode: String(first('pragma journal_mode')?.journal_mode ?? 'unknown'),
      fileSize: statSync(dbPath).size,
      tables: [],
      views: [],
    };
    // 页信息：判断库是不是被 checkpoint 过（WAL 文件有时会比主库还大）
    try {
      report.pageCount = Number(first('pragma page_count')?.page_count ?? 0);
      report.pageSize = Number(first('pragma page_size')?.page_size ?? 0);
    } catch {
      /* 只读连接下个别 pragma 可能不可用，忽略 */
    }
    const objects = q(
      `select type,name,sql from sqlite_master
        where type in ('table','view') and name not like 'sqlite_%'
        order by case type when 'table' then 0 else 1 end, name`,
    );
    for (const obj of objects) {
      const item = {
        name: obj.name,
        type: obj.type,
        sql: obj.sql,
        rows: null,
        columns: [],
        primaryKey: [],
        foreignKeys: [],
        indexes: [],
      };
      if (rows && obj.type === 'table') {
        try {
          item.rows = Number(first(`select count(*) as c from ${ident(obj.name)}`)?.c ?? 0);
        } catch {
          item.rows = null;
        }
      }
      for (const c of q('select * from pragma_table_info(?)', obj.name)) {
        item.columns.push({
          cid: Number(c.cid),
          name: c.name,
          type: c.type,
          notnull: Number(c.notnull || 0),
          default: c.dflt_value,
          pk: Number(c.pk || 0),
        });
      }
      item.primaryKey = item.columns
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      for (const f of q('select * from pragma_foreign_key_list(?)', obj.name)) {
        item.foreignKeys.push({
          from: f.from,
          to: f.table,
          toColumn: f.to,
          onDelete: f.on_delete,
          onUpdate: f.on_update,
        });
      }
      for (const i of q('select * from pragma_index_list(?)', obj.name)) {
        const idx = { name: i.name, unique: Number(i.unique || 0), columns: [] };
        for (const ic of q('select * from pragma_index_info(?)', i.name)) idx.columns.push(ic.name);
        item.indexes.push(idx);
      }
      report[obj.type === 'table' ? 'tables' : 'views'].push(item);
    }
    return report;
  } finally {
    db.close();
  }
}

const nodeRequire = createRequire(import.meta.url);

/** node:sqlite 目前是实验特性；不在 v22.14 上就直接给出可执行的建议 */
function require_node_sqlite() {
  try {
    return nodeRequire('node:sqlite');
  } catch (e) {
    throw new Error(
      `当前 Node (${process.version}) 没有 node:sqlite。请用项目自带运行时：\n` +
        `  & "${path.join(ROOT, 'dist', 'node-runtime', 'node.exe')}" ${'schema.mjs'} ...\n` +
        `原始错误：${e.message}`,
    );
  }
}

/* ------------------------------------------------------------ 远端读取 */

// 这段 Python 只在远端执行：只读打开、输出纯 ASCII JSON。改动时注意不要引入单引号依赖。
const REMOTE_PY = `import sys, json, sqlite3, urllib.parse

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "missing path"}))
        return 2
    p = sys.argv[1]
    try:
        con = sqlite3.connect("file:" + urllib.parse.quote(p) + "?mode=ro", uri=True)
    except Exception:
        # 个别平台（例如 Windows 路径）不接受 URI 形式：退化为普通连接 + query_only，仍禁止写入
        con = sqlite3.connect(p)
        con.execute("pragma query_only = on")
    cur = con.cursor()
    def one(sql, args=()):
        cur.execute(sql, args)
        return cur.fetchall()
    out = {"target": {"kind": "remote", "path": p}, "tables": [], "views": []}
    try:
        out["userVersion"] = one("pragma user_version")[0][0]
        out["journalMode"] = one("pragma journal_mode")[0][0]
        out["pageCount"] = one("pragma page_count")[0][0]
        out["pageSize"] = one("pragma page_size")[0][0]
    except Exception as e:
        out["error"] = str(e)
    rows = one("select type,name,sql from sqlite_master where type in ('table','view') and name not like 'sqlite_%' order by case type when 'table' then 0 else 1 end, name")
    for typ, name, sql in rows:
        item = {"name": name, "type": typ, "sql": sql, "columns": [], "primaryKey": [], "foreignKeys": [], "indexes": [], "rows": None}
        try:
            item["rows"] = one('select count(*) from "' + name.replace('"', '""') + '"')[0][0]
        except Exception:
            item["rows"] = None
        pk = []
        for c in one("select * from pragma_table_info(?)", (name,)):
            item["columns"].append({"cid": c[0], "name": c[1], "type": c[2], "notnull": c[3], "default": c[4], "pk": c[5]})
            if c[5]:
                pk.append((c[5], c[1]))
        item["primaryKey"] = [n for _, n in sorted(pk)]
        for f in one("select * from pragma_foreign_key_list(?)", (name,)):
            item["foreignKeys"].append({"from": f[3], "to": f[2], "toColumn": f[4], "onDelete": f[6], "onUpdate": f[5]})
        for i in one("select * from pragma_index_list(?)", (name,)):
            idx = {"name": i[1], "unique": i[2], "columns": []}
            for ic in one("select * from pragma_index_info(?)", (i[1],)):
                idx["columns"].append(ic[2])
            item["indexes"].append(idx)
        out["tables" if typ == "table" else "views"].append(item)
    print(json.dumps(out))
    return 0

sys.exit(main())
`;

function remoteIntrospect(opts) {
  const b64 = Buffer.from(REMOTE_PY, 'utf8').toString('base64');
  const remotePath = opts.remote;
  // base64 只含 [A-Za-z0-9+/=]，所以整条命令不含单引号，可以安全套进 bash -c '...'
  const cmd = `echo ${b64} | base64 -d | ${opts.python} - "${remotePath}"`;
  const channel = opts.channel === 'auto' ? (opts.sshTarget ? 'ssh' : 'remote-exec') : opts.channel;

  let bin;
  let args;
  let label;
  if (channel === 'ssh') {
    if (!opts.sshTarget) throw new Error('--channel ssh 需要 --ssh-target user@host');
    bin = process.env.SMART_GATE_SSH_BIN || 'ssh';
    args = [];
    if (opts.sshPort) args.push('-p', String(opts.sshPort));
    if (opts.sshKey) args.push('-i', opts.sshKey);
    args.push('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', opts.sshTarget, cmd);
    label = `ssh ${opts.sshTarget}`;
  } else if (channel === 'remote-exec') {
    if (!existsSync(opts.remoteExec)) {
      throw new Error(
        `找不到 ${opts.remoteExec}。要么安装 sibling 技能 subskills/ssh-remote-exec，` +
          `要么改用 --ssh-target user@host（系统 ssh）。`,
      );
    }
    const py = process.env.SMART_GATE_PYTHON || 'python';
    bin = py;
    args = [opts.remoteExec, cmd, '-t', '120'];
    label = `remote-exec (${opts.remoteExec})`;
  } else {
    throw new Error(`--channel 只支持 auto|ssh|remote-exec，收到 ${channel}`);
  }

  const res = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 180_000 });
  if (res.error) throw new Error(`${label} 调用失败：${res.error.message}`);
  const stdout = (res.stdout || '').trim();
  if (!stdout) {
    throw new Error(`${label} 没有返回内容（exit=${res.status}）：${(res.stderr || '').trim().slice(0, 500)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // remote_exec 会把 stderr 一起打出来，或者库不存在时返回空 —— 把第一手信息交给调用者
    throw new Error(`${label} 返回的不是 JSON（exit=${res.status}）：\n${stdout.slice(0, 800)}`);
  }
  if (parsed.error) throw new Error(`远端读取失败：${parsed.error}`);
  parsed.target = { ...(parsed.target || {}), kind: 'remote', channel: label, python: opts.python };
  return parsed;
}

/* -------------------------------------------------------------- 渲染 */

const num = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US'));
const bytes = (n) => {
  if (!n && n !== 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
};

function renderMarkdown(report, opts) {
  const lines = [];
  const t = report.target || {};
  lines.push(`# SQLite 结构快照`);
  lines.push('');
  lines.push(`- 目标：${t.kind === 'remote' ? '远端 ' : ''}\`${t.path}\``);
  if (t.kind === 'remote' && t.channel) lines.push(`- 通道：${t.channel}`);
  lines.push(
    `- user_version：**${report.userVersion ?? '—'}** · journal：${report.journalMode ?? '—'} · 表 ${num(
      report.tables.length,
    )} 个 · 视图 ${num(report.views.length)} 个`,
  );
  if (report.fileSize) lines.push(`- 文件：${bytes(report.fileSize)}`);
  if (report.pageCount && report.pageSize) {
    lines.push(`- 页：${num(report.pageCount)} × ${num(report.pageSize)} B`);
  }
  lines.push('');

  lines.push('## 总览');
  lines.push('');
  lines.push('| 表 | 行数 | 列 | 主键 | 外键 | 索引 |');
  lines.push('|---|---:|---:|---|---|---:|');
  for (const tbl of report.tables) {
    lines.push(
      `| \`${tbl.name}\` | ${num(tbl.rows)} | ${tbl.columns.length} | ${
        tbl.primaryKey.join(', ') || '—'
      } | ${tbl.foreignKeys.length} | ${tbl.indexes.length} |`,
    );
  }
  if (report.views.length > 0) {
    lines.push('');
    lines.push('视图：' + report.views.map((v) => `\`${v.name}\``).join('、'));
  }
  lines.push('');

  for (const tbl of [...report.tables, ...report.views]) {
    lines.push(`## ${tbl.name}${tbl.rows === null || tbl.rows === undefined ? '' : `（${num(tbl.rows)} 行）`}`);
    lines.push('');
    lines.push('| # | 列 | 类型 | 非空 | 默认 | 主键 |');
    lines.push('|---:|---|---|:--:|---|---|');
    for (const c of tbl.columns) {
      lines.push(
        `| ${c.cid} | \`${c.name}\` | ${c.type || '—'} | ${c.notnull ? 'Y' : ''} | ${
          c.default === null || c.default === undefined ? '—' : `\`${c.default}\``
        } | ${c.pk ? 'PK' : ''} |`,
      );
    }
    if (tbl.indexes.length > 0) {
      lines.push('');
      lines.push('索引：');
      for (const idx of tbl.indexes) {
        lines.push(`- \`${idx.name}\`${idx.unique ? ' UNIQUE' : ''} (${idx.columns.join(', ')})`);
      }
    }
    if (tbl.foreignKeys.length > 0) {
      lines.push('');
      lines.push('外键：');
      for (const fk of tbl.foreignKeys) {
        lines.push(`- \`${fk.from}\` → \`${fk.to}(${fk.toColumn})\`${fk.onDelete ? ` on delete ${fk.onDelete}` : ''}`);
      }
    }
    lines.push('');
  }
  if (opts.find) {
    const re = new RegExp(opts.find, 'i');
    lines.push(`## 列名匹配 /${opts.find}/`);
    lines.push('');
    let hits = 0;
    for (const tbl of [...report.tables, ...report.views]) {
      for (const c of tbl.columns) {
        if (re.test(c.name)) {
          hits += 1;
          lines.push(`- \`${tbl.name}.${c.name}\` ${c.type || ''}`);
        }
      }
    }
    if (hits === 0) lines.push('- （无匹配）');
    lines.push('');
  }
  return lines.join('\n');
}

function renderDdl(report) {
  const lines = [`-- 快照：${report.target?.path} · user_version=${report.userVersion ?? '—'}`, ''];
  for (const tbl of [...report.tables, ...report.views]) {
    lines.push(tbl.sql ? `${tbl.sql.replace(/;\s*$/, '')};` : `-- ${tbl.name}（没有 sql 记录）`);
    for (const idx of tbl.indexes) {
      lines.push(`-- index ${idx.name}${idx.unique ? ' unique' : ''} (${idx.columns.join(', ')})`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/* ---------------------------------------------------------------- main */

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  // 排障用：把要在远端执行的 Python 打出来，可以自己 scp 过去看看到底错在哪
  if (opts.printRemotePy) {
    console.log(REMOTE_PY);
    process.exit(0);
  }

  const report = opts.remote
    ? remoteIntrospect(opts)
    : opts.fromJson
    ? JSON.parse(readFileSync(path.resolve(opts.fromJson), 'utf8').replace(/^\uFEFF/, ''))
    : (() => {
        const dbPath = path.resolve(
          opts.db || path.join(ROOT, 'data', opts.profile, 'gateway.db'),
        );
        if (!existsSync(dbPath)) {
          const known = ['local', 'blank', 'perf'].filter((p) =>
            existsSync(path.join(ROOT, 'data', p, 'gateway.db')),
          );
          throw new Error(
            `库不存在：${dbPath}\n现有 profile 库：${known.length ? known.join(', ') : '（无）'}\n` +
              `先用 --profile 指定，或 --db 指向备份文件。`,
          );
        }
        const r = localIntrospect(dbPath, { rows: opts.rows });
        r.target.profile = opts.db ? null : opts.profile;
        return r;
      })();

  if (opts.tables) {
    const want = new Set(opts.tables);
    report.tables = report.tables.filter((t) => want.has(t.name));
    report.views = report.views.filter((t) => want.has(t.name));
    const got = new Set([...report.tables, ...report.views].map((t) => t.name));
    const missing = [...want].filter((n) => !got.has(n));
    if (missing.length > 0) {
      console.error(`[warn] 库里没有这些对象：${missing.join(', ')}（拼错了还是库版本不同？）`);
    }
  }

  let text;
  if (opts.format === 'json') {
    if (opts.find) {
      const re = new RegExp(opts.find, 'i');
      report.matches = [...report.tables, ...report.views].flatMap((t) =>
        t.columns.filter((c) => re.test(c.name)).map((c) => ({ table: t.name, column: c.name, type: c.type })),
      );
    }
    text = JSON.stringify(report, null, 2);
  } else if (opts.format === 'ddl') {
    text = renderDdl(report);
  } else if (opts.format === 'names') {
    // 只输出表名，方便 `for` 循环或喂给别的脚本
    text = [...report.tables, ...report.views].map((t) => t.name).join('\n');
  } else {
    text = renderMarkdown(report, opts);
  }

  if (opts.out) {
    writeFileSync(path.resolve(opts.out), text + '\n', 'utf8');
    console.log(`已写入 ${path.resolve(opts.out)}（${text.length} 字符）`);
  } else {
    console.log(text);
  }
} catch (e) {
  console.error(`[schema] ${e.message}`);
  process.exit(e.message.includes('未知参数') ? 2 : 1);
}
