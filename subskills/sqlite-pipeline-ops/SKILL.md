---
name: sqlite-pipeline-ops
title: "SQLite 数据管理与对接管道运维"
summary: "用三个脚本操本地/远端 SQLite 与出站对接管道：结构现场抓取（不背表）、SQL 默认只读、管道状态与对账、SinkPort 骨架生成。案例在 ./references。"
description: "管理昇腾智能网关的 SQLite 数据与出站对接管道。当任务涉及查看/修改 data/<profile>/gateway.db、写 SQL 分析用量与延迟、备份或恢复库、检查库版本与表结构漂移、在远端服务器上取库结构或跑只读查询、开发或运维 backfill/SinkPort 出站管道（游标、积压、死信、对账）时使用。"
agent_created: true
version: "1.0.0"
---

# SQLite 数据管理 + 对接管道运维

**表结构不写在本文件里**——每次用脚本现场抓。库升级、加迁移、换客户库之后，这个技能不用改。

## 1. 三个脚本（先记这三个，够用）

| 脚本 | 干什么 | 一句话 |
|---|---|---|
| `scripts/schema.mjs` | **取结构**：表/列/类型/主键/索引/外键/行数/`user_version` | 写 SQL 前先跑它 |
| `scripts/sq.mjs` | **查/改**：默认只读连接，写要 `--write` | 参数用 `--arg`，别拼字符串 |
| `scripts/pipe.mjs` | **管道**：`status` 现状 / `verify` 对账 / `tail` 积压队首 / `scaffold` 生成 sink 骨架 | 出站补投只认这四个动作 |

Windows 上直接用同目录的 `schema.cmd` / `sq.cmd` / `pipe.cmd`（自动找项目自带 Node、切 UTF-8 代码页）。
在 Git Bash / 智能体里用：

```bash
cd E:/smart-gate
NODE=dist/node-runtime/node.exe          # 必须是这个运行时：系统 Node 不一定有 node:sqlite

$NODE subskills/sqlite-pipeline-ops/scripts/schema.mjs --profile local
$NODE subskills/sqlite-pipeline-ops/scripts/sq.mjs "select status, count(*) c from request_logs group by 1"
$NODE subskills/sqlite-pipeline-ops/scripts/pipe.mjs status --profile local
```

## 2. 固定动作顺序

1. **定位库**：`data/local|blank|perf/gateway.db`（`--profile`），或 `--db <任意文件>`（备份、客户库）。
2. **取结构**：`schema.mjs`（可 `--find <列名片段>` 反查表，`--format json/ddl` 存档）。
3. **只读分析**：`sq.mjs`，拿不准就 `--explain` 看计划。
4. **要改库**：`sq.mjs ... --write --dry-run` 看影响行数 → 备份（`scripts/backup.mjs`）→ `--write` → 再 `sq` 复核。
5. **接管道**：`pipe.mjs status`（配置/游标/积压/死信）→ `verify`（对账）→ 有问题查 [06-troubleshooting.md](references/06-troubleshooting.md)。
6. **开发新管道**：`pipe.mjs scaffold` → 填 `ensure/write/close` → `scripts/conformance.mjs` 6/6 → 打开 `backfill` 配置 → 重启 → `status` 看游标推进。

## 3. 环境事实

| 项 | 值 |
|---|---|
| Node 运行时 | `E:\smart-gate\dist\node-runtime\node.exe`（v22.14，`node:sqlite` 可用；会打印实验特性警告，正常） |
| 三个库 | `data/local/gateway.db`（3333 演示）、`data/blank/gateway.db`（3334 业务）、`data/perf/gateway.db`（18080 压测） |
| 管理员令牌 | `data/<profile>/admin-token.txt` |
| 备份脚本 | `node scripts/backup.mjs --profile <p>`（VACUUM INTO，不停服） |
| 远端 SSH | 复用 `subskills/ssh-remote-exec/.env` 的 `SSH_HOST/PORT/USER/PASSWORD`，执行器 `remote_exec.py`（paramiko） |
| 出站管道实现 | `src/sink/port.mjs`（契约）、`src/sink/manager.mjs`（队列/重试/游标）、`src/sink/example.mjs`（模板） |
| 管道配置 | `config/gateway.<profile>.yaml` 的 `backfill:`（`enabled/sink/batch_size/on_failure/dead_letter_path...`） |
| 契约自检 | `node scripts/conformance.mjs --sink <模块> --profile blank` |

## 4. 案例索引（按任务读，不要一次全读）

| 文件 | 什么时候读 |
|---|---|
| [01-schema-first.md](references/01-schema-first.md) | 第一次接触库、怀疑结构漂移、要用远端库结构 |
| [02-local-queries.md](references/02-local-queries.md) | 要写分析 SQL：用量、失败、延迟分位、密钥、数据源、聚合校对 |
| [03-write-and-backup.md](references/03-write-and-backup.md) | 要改数据/加字段/做备份恢复，以及 `vacuum into` 的坑 |
| [04-remote-sqlite.md](references/04-remote-sqlite.md) | 库在服务器上：取结构、只读查数、远端备份、拉回本地对账 |
| [05-sink-pipeline-dev.md](references/05-sink-pipeline-dev.md) | 开发/替换出站管道：契约、骨架、配置、上线顺序、幂等与游标语义 |
| [06-troubleshooting.md](references/06-troubleshooting.md) | 报错：`no such table`、`database is locked`、积压不降、死信堆积、远端连不上 |

## 5. 红线

- ❌ 不要凭记忆写列名。先 `schema.mjs --find`，再写 SQL。
- ❌ 不要在 `--write` 前不备份；不要拿 `data/blank`（客户业务库）练手。
- ❌ 不要手工改 `sink_cursors`（游标只能让管道推进；要重置先 `verify` 说清理由并备份）。
- ❌ 不要直接用 `copy`/`scp` 拷运行中的 `.db`（WAL 不一致）。用 `VACUUM INTO` / `.backup`。
- ❌ 不要在事务里 `vacuum into`（`sq.mjs --write` 是带事务的）；备份走 `scripts/backup.mjs`。
- ❌ 不要让 `data_source='seed'` 的演示数据进入管道/对账口径（脚本已排除，写 SQL 时保持一致）。
- ❌ 不要把对端密码、远端 token 写进 YAML / 代码 / 文档，只放 `.env`。
- ❌ 不要用删库来收场。先备份，再改。

## 6. 30 秒自检

```bash
NODE=dist/node-runtime/node.exe
$NODE subskills/sqlite-pipeline-ops/scripts/schema.mjs --no-rows | head -8
$NODE subskills/sqlite-pipeline-ops/scripts/pipe.mjs status
$NODE subskills/sqlite-pipeline-ops/scripts/pipe.mjs verify
```

`verify` 退出码非 0 = 有差异（可直接接进定时任务）。
