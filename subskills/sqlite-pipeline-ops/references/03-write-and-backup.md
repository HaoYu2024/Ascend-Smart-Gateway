# 03 · 改数据、备份、恢复、加字段

> 适用：要动库里的行、要加表/加列、要备份或回滚。
> 铁律：**能只读就别写；要写就先备份；备份前先干跑。**

## 1. 三步改数法

```bash
NODE=dist/node-runtime/node.exe
SQ=subskills/sqlite-pipeline-ops/scripts/sq.mjs

# ① 干跑：在事务里执行后回滚，只看影响行数
$NODE $SQ --profile local "update api_keys set status='paused' where id = ?" --arg key_xxx --write --dry-run

# ② 备份（见 §2）

# ③ 真改
$NODE $SQ --profile local "update api_keys set status='paused' where id = ?" --arg key_xxx --write

# ④ 复核
$NODE $SQ --profile local "select id, status, paused_at from api_keys where id = ?" --arg key_xxx
```

实测 ① 的输出：

```
-- E:\smart-gate\data\local\gateway.db [read-write] [dry-run]
-- update api_keys set status='paused' where id = ?
-- dry-run：已回滚。changes=1
```

`changes=0` 通常意味着 WHERE 没命中——先确认条件，而不是直接改成"没报错就是成功"。

## 2. 备份（在线、不停服）

```bash
$NODE scripts/backup.mjs --profile local --out D:/backup/gateway-$(Get-Date -f yyyyMMdd-HHmm).db
```

实测：

```
{"level":"info","msg":"数据库迁移完成","version":8}
✓ 备份完成: D:\backup\gateway-20261211-2034.db
  大小: 14.87 MB   完整性: ok
```

两点必须知道：

1. **它会跑迁移**。`backup.mjs` 用 `openDatabase()` 打开源库，待办迁移会先执行。
   生产库上"只备份"也会升级结构，要留痕。
2. **不要用 `copy` / `scp` 拷运行中的 `.db`**。WAL 模式下主库文件不含最近的页，
   拷出来是坏的。要拷就连 `-wal` / `-shm` 一起拷，或者用 `VACUUM INTO` / `.backup`。

## 3. `VACUUM INTO` 的坑（事务）

`sq.mjs --write` 默认包事务，而 SQLite 明确禁止事务里 VACUUM：

```
[sq] cannot VACUUM from within a transaction
```

所以要么用 `scripts/backup.mjs`，要么加 `--no-tx`：

```bash
$NODE $SQ --profile local "vacuum into 'D:/backup/gateway.db'" --write --no-tx
```

`--no-tx` 同样适用于这些**不能在事务里跑**的语句：

- `vacuum into ...`（压缩 + 导出快照）
- `attach / detach database ...`（临时挂一个库来对账）
- `pragma journal_mode = wal`（切日志模式）

## 4. 恢复

```bash
# 1) 停掉占用这个库的进程（网关）
Get-NetTCPConnection -LocalPort 3333 -State Listen | % { Stop-Process -Id $_.OwningProcess -Force }

# 2) 把旧库挪开（不要直接覆盖，留着回退）
Move-Item data/local/gateway.db data/local/gateway.db.before-$(Get-Date -f yyyyMMdd-HHmm)
Remove-Item data/local/gateway.db-wal,data/local/gateway.db-shm -ErrorAction SilentlyContinue

# 3) 放回备份
Copy-Item D:/backup/gateway-20261211-2034.db data/local/gateway.db

# 4) 校验：版本、完整性、关键行数
$NODE subskills/sqlite-pipeline-ops/scripts/schema.mjs --profile local --no-rows
$NODE $SQ --profile local "pragma integrity_check"
$NODE $SQ --profile local "select count(*) from request_logs"
```

## 5. 加字段 / 加表（改代码，不是改库）

数据库迁移**只追加**，写在 `src/db.mjs` 的 `MIGRATIONS` 数组末尾：

```js
// v9 —— 一句话说明为什么加
`
alter table models add column owner_team text;
create index if not exists idx_models_owner on models(owner_team);
`,
```

改完必须做的四件事：

1. 启动一次网关让迁移执行（或对副本库先演练）。
2. `schema.mjs` 复核：新列在、`user_version` 加了 1。
3. `src/repo.mjs` 加读写方法与映射，`tests/repo.test.mjs` 加断言。
4. `npm.cmd test`（220 项）与 `node scripts/smoke.mjs --profile local`。

**不要**改历史上已有的迁移项（会让老库与新库结构分叉），也**不要**手工 `alter table`
后不写迁移——下次重建库就会缺这列。

## 6. 清理类操作（谨慎）

```bash
# 保留期清理有专门口径（storage.log_retention_days），别自己 delete
$NODE $SQ --profile local "select min(created_at), max(created_at), count(*) from request_logs"

# 真要手工删，先干跑数行数，再分批，绝不用一条 delete 扫全表
$NODE $SQ --profile local "delete from request_logs where created_at < ? and data_source <> 'seed'" --arg 2026-01-01 --write --dry-run
```

删完要同步聚合表（`usage_hourly` / `usage_daily`），否则看板与流水口径就分叉了；
更稳的做法是用网关自带的保留期清理，而不是手写 delete。
