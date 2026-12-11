# 01 · 先取结构，再写 SQL

> 适用：第一次碰这个库 / 怀疑库版本漂移 / 要把远端库的结构弄回来。

## 1. 为什么必须现场取

本机 `data/local/gateway.db` 的实测时间线（同一天，两次读）：

```
20:29  user_version：7 · 表 18 个    ← emergency_* 四张表不存在
20:34  user_version：8 · 表 22 个    ← 跑过一次 scripts/backup.mjs 之后
```

中间那次 `node scripts/backup.mjs --profile local` 走的是 `openDatabase()`，
它**顺手把待办迁移跑完了**（日志里那行 `数据库迁移完成 version:8`）。
也就是说：**同一个库版本号会因为一次备份而变**。任何写死表/列的技能文档都会在
"备份完之后"变成错的。

所以本技能只规定**取结构的方法**，不记录结构本身。

## 2. 三条命令

```bash
NODE=dist/node-runtime/node.exe
S=subskills/sqlite-pipeline-ops/scripts/schema.mjs

# 概览（Markdown，给人看）
$NODE $S --profile local

# 只要某几张表
$NODE $S --profile local --tables request_logs,api_keys

# 列名反查：忘了哪个表存"到期日"
$NODE $S --find "expire|paused"
```

`--find` 实测输出（这就是"别猜列名"的理由：`api_keys` 同时有 `expires_at` 和 `expires_on`，语义不同）：

```
- api_keys.expires_at TEXT      ← 精确时刻（旧字段，鉴权时精确时间优先）
- api_keys.expires_on TEXT      ← 有效期"日期"（V7 起的主口径，到期日当天仍可用）
- api_keys.paused_at TEXT
```

## 3. 输出怎么读

```
## 总览
| 表 | 行数 | 列 | 主键 | 外键 | 索引 |
| request_logs | 20,835 | 46 | id | 0 | 8 |
```

- **行数**：`--no-rows` 关掉（大库上 `count(*)` 会扫全表，客户库先关）。
- **主键**：`usage_daily` 这类是复合主键（`bucket, tenant_id, user_id, business_id, model_id`），
  upsert 时五列都要给。
- **索引**：`idx_logs_created`、`idx_logs_tenant_created`… 写时间范围查询前先看这里，
  避免 `where strftime('%Y-%m', created_at)` 这种用不上索引的写法。
- **外键**：`endpoints.model_id → models(id) on delete cascade`，删模型会连带删端点。

## 4. 要 DDL / JSON

```bash
$NODE $S --format ddl  --out _probe/schema-local.ddl
$NODE $S --format json --out _probe/schema-local.json     # 给脚本消费
$NODE $S --format names                                   # 只要表名，喂给循环
```

`--out` 建议放 `_probe/`（已 gitignore），不要提交结构快照——它必然过期。

## 5. 远端库的结构

```bash
# 默认走 sibling 技能（paramiko + ../ssh-remote-exec/.env 的 SSH_*）
$NODE $S --remote /data/smart-gate/data/local/gateway.db

# 或者用系统 ssh（密钥/免密）
$NODE $S --remote /data/smart-gate/data/local/gateway.db --ssh-target root@10.0.0.11
```

原理：把一段 Python（只用标准库 `sqlite3`，`mode=ro` 只读打开）base64 送过去执行，
拿回 JSON，本地渲染。**不会把库拉回来**，远端只需要 `python3`。

排障三条：

```bash
$NODE $S --print-remote-py > /tmp/schema.py     # 把远端脚本打出来，手工 scp 过去跑
$NODE $S --remote <path> --python python        # 远端没有 python3（只有 python）
$NODE $S --from-json _probe/schema-remote.json  # 已经拿回 JSON，离线渲染/过滤
```

## 6. 判断"库要不要升级"

```bash
# 库里的版本（结构化输出，不靠肉眼找）
$NODE $S --format json | Select-String userVersion      # PowerShell
$NODE $S --format json | grep userVersion               # Git Bash

# 代码里的版本
node --no-warnings --input-type=module -e "import { SCHEMA_VERSION } from './src/db.mjs'; console.log(SCHEMA_VERSION)"
```

两个数字不一样时：

- **库版本 < 代码版本**：正常情况是"网关重启时自动迁移"。想立刻补上就启动一次网关
  （`node src/main.mjs --profile local`），或先对副本库演练。
  注意 `scripts/backup.mjs` 打开库时也会迁移；对客户库执行任何脚本前先确认这一点。
- **库版本 > 代码版本**：代码比库旧，别降级，换回对应版本的代码。
