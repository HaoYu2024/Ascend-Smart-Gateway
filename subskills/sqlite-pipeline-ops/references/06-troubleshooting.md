# 06 · 排障：报错 → 原因 → 处理

> 按"你看到的这句话"查。命令前缀：`NODE=dist/node-runtime/node.exe`，
> `S=subskills/sqlite-pipeline-ops/scripts/schema.mjs`，`Q=.../sq.mjs`，`P=.../pipe.mjs`。

## 一句话速查

| 现象 | 原因 | 处理 |
|---|---|---|
| `ExperimentalWarning: SQLite is an experimental feature` | Node 22 的 `node:sqlite` 是实验特性 | 正常。加 `--no-warnings` 或忽略 |
| `[schema] 库不存在：...` | profile 写错 / 库里没有这个文件 | `--profile blank|perf` 或 `--db <备份>`；先 `schema.mjs --format names` |
| `no such table: emergency_events` | 库比代码旧（迁移没跑） | `schema.mjs` 看 `user_version`，启动一次网关或 `scripts/backup.mjs` 触发迁移 |
| `no such column: expires_on` | 凭记忆写了列名 | `schema.mjs --find expir` 查真实列名 |
| `[sq] 这条语句看起来会写库，但没给 --write` | 只读保护 | 确认要写：`--write`，先加 `--dry-run` |
| `readonly` / `attempt to write a readonly database` | 只读连接 | 同上，`--write` |
| `cannot VACUUM from within a transaction` | `--write` 默认带事务，VACUUM 不允许 | `--no-tx`，或直接用 `scripts/backup.mjs` |
| `[sq] 读模式下只支持单条语句` | 多语句拿不到结果集 | 拆开跑，或 `--file x.sql --write` |
| `database is locked` / `SQLITE_BUSY` | 有别的写事务没提交 | 见 §3 |
| `Only URLs with a scheme in: file, data, and node` | 代码里 `import('E:\\...')` 裸路径 | 见 §4 |
| 积压不降、游标不动 | 对端不可用 / `ensure()` 失败 | `pipe.mjs status` 看判读，见 §5 |
| 积压 = 0 但对端没数据 | `on_failure=drop` / `dead_letter` 也会推进游标 | `pipe.mjs verify --remote-db` 对账，见 §5 |
| 死信文件一直长 | 对端永久拒收 | 看 `dead-letter.ndjson` 的 `reason`，人工重放 |
| 远端 `没有返回内容` / 回的不是 JSON | 远端没 `python3`、路径错、无读权限 | 见 §6 |
| PowerShell 显示中文乱码 | 用 ANSI 读了 UTF-8 文件 | `Get-Content -Encoding utf8`；`.cmd` 已 `chcp 65001` |
| `xxx.cmd` 报 `'是内部或外部命令'` | .cmd 里写了 UTF-8 中文注释 | .cmd 保持 ASCII（脚本已如此），中文写进 `.md` |

## 1. 库版本与结构漂移

```bash
$NODE $S --no-rows --format json | Select-String userVersion
node --no-warnings --input-type=module -e "import { SCHEMA_VERSION } from './src/db.mjs'; console.log(SCHEMA_VERSION)"
```

两个数字不等：

- **库旧**：启动网关会自动迁移。注意 `scripts/backup.mjs` 打开库时**也会迁移**
  （实测把 `user_version` 从 7 推到 8，顺带建出 `emergency_*` 四张表）。
- **库新**：代码回退了，换回对应版本的代码，别硬降。

迁移只追加、不修改历史项。要加字段就改 `src/db.mjs` 的 `MIGRATIONS` 末尾，
改完 `schema.mjs` 复核 + `npm.cmd test`。

## 2. 只想读却报写错误 / 想写却写不进去

```bash
# 读（默认）：连接就是 readonly，写语句会被 SQLite 直接拒
$NODE $Q "select ..."

# 写：显式开闸，先干跑
$NODE $Q "update ..." --write --dry-run

# 不是事务语句（VACUUM / ATTACH / PRAGMA journal_mode）
$NODE $Q "vacuum into 'D:/backup/x.db'" --write --no-tx
```

## 3. `database is locked` / 写不动

原因排序（实测按出现频率）：

1. **另一个进程正握着写锁**：网关在跑，或者上一轮 `sq --write` 没结束。
   ```powershell
   Get-Process node | Select-Object Id, StartTime, Path
   ```
2. **长事务**：`sq --write` 里的是短事务；自己写的脚本里 `begin` 后忘记 `commit` 最要命。
3. **不是 WAL**：`schema.mjs` 看 `journal`。WAL 下读写并行，DELETE 模式会互相阻塞。
   ```bash
   $NODE $Q "pragma journal_mode = wal" --write --no-tx
   ```
4. **busy_timeout 太小**：默认 5s。高并发写入时不要跑大改。

排查口诀：先确认没有第二个进程，再看 journal 模式，最后看语句是不是扫全表太久。

## 4. `Only URLs with a scheme in: file, data, and node`

ESM 不接受 `import('E:\\smart-gate\\src\\sink\\port.mjs')` 这种裸路径。三选一：

```js
import { Sink } from '../src/sink/port.mjs';                 // 同盘符：相对路径（首选）
import { Sink } from 'file:///E:/smart-gate/src/sink/port.mjs'; // 跨盘符：file URL
// 或者用 loadSink 的路径分支（它内部做了 pathToFileURL）
```

用 `pipe.mjs scaffold` 生成就不会踩：它按输出文件位置自动决定用相对路径还是 `file://`。

## 5. 管道：积压、游标、死信

```bash
$NODE $P status --profile blank --base http://127.0.0.1:3334
$NODE $P tail   --profile blank --limit 5
$NODE $P verify --profile blank [--remote-db <对端快照>]
```

判断顺序：

1. **配置真的开了吗**：`enabled=true` 且 `sink != none`。没开就只是本地库。
2. **`ensure()` 过了吗**：失败会 `down`，且不会自动重连 —— 修好后**重启**。
3. **游标在动吗**：`sink_cursors.updated_at` 的时间。停了 10 分钟以上 + 有积压 = 有问题。
4. **一直失败？** 看网关日志 `lastError` / `retryInMs`；`on_failure=retry` 会无限退避。
5. **积压清零但数据没到？** `on_failure=drop` / `dead_letter` 会推进游标。查死信文件
   （死信是**文件**不是表）：
   ```powershell
   Get-Content data/blank/dead-letter.ndjson -Tail 3 -Encoding utf8
   ```
   每行是 `{ reason, at, entry }`，`entry.requestId` 可用于对端补数。
6. **游标 > 本地最大 id**：库被换过（恢复了旧备份）或被人手工改过。`verify` 会报这一条。
   处理：备份 → 把 `sink_cursors.cursor` 调到合理值（一般 0 重投最安全，对端幂等可承受）。

## 6. 远端通道

```powershell
# 通道不通
python subskills\ssh-remote-exec\remote_exec.py "hostname"
#   NoValidConnectionsError → 端口不是 22 / 防火墙；SSH 端口是 22（不是 222）

# 结构取不到：远端没有 python3
& $NODE ...\schema.mjs --remote <path> --python python

# 想自己看远端脚本到底做什么
& $NODE ...\schema.mjs --print-remote-py > $env:TEMP\schema.py

# 回的不是 JSON（remote_exec 会把 stderr 一起打出来）
& $NODE ...\schema.mjs --remote <path>        # 看报错里带的前 800 字
```

远端命令**不能含单引号**（`remote_exec.py` 用 `bash -c '...'` 包裹），SQL 用双引号。
详见 [04-remote-sqlite.md](04-remote-sqlite.md)。

## 7. 时间与时区（对账最容易搞错）

- `created_at` 存的是 **UTC ISO**（`2026-12-11T09:28:21Z`）。
- SQL 里 `date('now')` 也是 **UTC 日期**；业务上的"网关当天"还要加
  `settings.clock.offset_minutes`（见主技能 §4.3.2）。
- 按天分组用 `substr(created_at,1,10)`，得到的是 **UTC 日期**。要按本地日期统计，
  得先换算时区，否则跨零点那批数据会算错天。

## 8. 输出被截断（`head` / `Select-Object -First`）

`[exit code: 1]` / EPIPE 是下游提前关闭管道导致的，不是脚本失败。
脚本里已经忽略 EPIPE，要完整结果就别截断，或 `--format json --out <file>` 落盘再看。
