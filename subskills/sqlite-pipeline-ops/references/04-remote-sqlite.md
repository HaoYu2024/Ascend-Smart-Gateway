# 04 · 远端服务器上的库

> 适用：`gateway.db` 在 Linux 服务器上，要在本机看结构、查数、备份、对账。
> 通道：`subskills/ssh-remote-exec/remote_exec.py`（paramiko，密码认证）或系统 `ssh`。
> 凭据：`subskills/ssh-remote-exec/.env` 的 `SSH_HOST / SSH_PORT(22) / SSH_USER / SSH_PASSWORD`。

## 0. 先确认三件事

```powershell
# 1) 通道通不通（宿主机，不用进容器）
python subskills\ssh-remote-exec\remote_exec.py "hostname; whoami; date"

# 2) 库在哪个路径（网关的 storage.path）
python subskills\ssh-remote-exec\remote_exec.py "ls -l /data/smart-gate/data/local/gateway.db*"

# 3) 服务器上有没有 sqlite3 命令（决定后面用哪套做法）
python subskills\ssh-remote-exec\remote_exec.py "which sqlite3 python3"
```

**引号规则（容易踩）**：`remote_exec.py` 会把宿主机命令整段塞进 `bash -c '...'` 里，
所以**命令里不能出现单引号**，SQL 一律用双引号包：

```powershell
# ✅
python subskills\ssh-remote-exec\remote_exec.py "sqlite3 -readonly /data/smart-gate/data/local/gateway.db ""select count(*) from request_logs"""
```

PowerShell 里双引号要写两次（`""`）才会传给远端。嫌麻烦就用单引号包外层、内层用双引号：

```powershell
python subskills\ssh-remote-exec\remote_exec.py 'sqlite3 -readonly /data/smart-gate/data/local/gateway.db "select count(*) from request_logs"'
```

## 1. 取结构（推荐，最省事）

```powershell
$NODE = "E:\smart-gate\dist\node-runtime\node.exe"
& $NODE subskills\sqlite-pipeline-ops\scripts\schema.mjs --remote /data/smart-gate/data/local/gateway.db
```

不用服务器上有 `sqlite3`，只要有 `python3`（远端脚本是标准库 `sqlite3`，`mode=ro`）。
原理与排障见 [01-schema-first.md](01-schema-first.md) §5。

远端没有 `python3` 但有 `python`：

```powershell
& $NODE ...\schema.mjs --remote <path> --python python
```

## 2. 远端直接查一行（服务器有 sqlite3 时）

```powershell
python subskills\ssh-remote-exec\remote_exec.py 'sqlite3 -readonly /data/smart-gate/data/local/gateway.db "select status, count(*) from request_logs group by 1"'
```

`-readonly` 是必须的：不加就等于拿写连接打开生产库，一个手滑 `update` 就上去了。

**不要在远端跑重查询**（`count(*)` 全表、`group by` 大表）：那是生产库，
会占 IO、可能拿写锁。多行/多列的分析一律走 §3 拉快照。

## 3. 拉一份一致性快照回本地（推荐做法）

看起来慢，但后面可以随便查、随便试、还能留证。

```powershell
# ① 远端做一致性快照（不能直接 cp 运行中的库！WAL 会丢页）
python subskills\ssh-remote-exec\remote_exec.py "sqlite3 /data/smart-gate/data/local/gateway.db "".backup /data/backup/gw-snap.db"""
#   没有 sqlite3 时用 python3 的 backup API（remote_exec 单引号限制，用下方 base64 法）

# ② 把快照 base64 拉回本地（只有密码认证、也没有 scp 工具时的通用法）
python subskills\ssh-remote-exec\remote_exec.py "base64 -w0 /data/backup/gw-snap.db" > $env:TEMP\gw-snap.b64
[IO.File]::WriteAllBytes("$env:TEMP\gw-snap.db", [Convert]::FromBase64String((Get-Content $env:TEMP\gw-snap.b64 -Raw)))

# ③ 本地随便查
& $NODE subskills\sqlite-pipeline-ops\scripts\schema.mjs --db $env:TEMP\gw-snap.db
& $NODE subskills\sqlite-pipeline-ops\scripts\sq.mjs --db $env:TEMP\gw-snap.db "select status, count(*) from request_logs group by 1"
```

有 `scp` + 密钥时直接 `scp root@host:/data/backup/gw-snap.db .` 更省事。
大库（>1GB）改用 `gzip -c` 再 base64，并把 `remote_exec.py -t` 调大（默认 600s）。

## 4. 远端备份与保留

```powershell
# 按日期留档；别把备份写进 /tmp（可能被清）
python subskills\ssh-remote-exec\remote_exec.py "mkdir -p /data/backup && sqlite3 /data/smart-gate/data/blank/gateway.db "".backup /data/backup/gw-blank-$(date +%Y%m%d-%H%M).db"" && ls -lh /data/backup | tail -3"
```

远端磁盘与保留策略属于运维口径，别自己 `rm` 老备份；要清理先跟用户确认保留天数。

## 5. 与本地对账

```powershell
$NODE = "E:\smart-gate\dist\node-runtime\node.exe"
& $NODE subskills\sqlite-pipeline-ops\scripts\pipe.mjs verify --profile local --remote-db $env:TEMP\gw-snap.db
```

它会输出两边逐表条数、按天差异、两边游标，退出码非 0 表示有差异。
实测样例（拿 local 比 blank，故意制造差异）：

```
| request_logs | 20,835 | 0 | **20835** |
| usage_hourly |  2,344 | 0 | **2344**  |
结论：发现下列问题
- 与远端库有 3 天流水条数不一致
- 表 request_logs 条数不一致：本地 20835 / 远端 0
```

## 6. 远端容器里的库

库若在容器里（`docker ps` 看到网关容器），路径是容器内路径，两种做法：

```powershell
# A. 进容器查（remote_exec 的 -n 会对命令做 shell 转义，单引号可用）
python subskills\ssh-remote-exec\remote_exec.py 'sqlite3 -readonly /app/data/local/gateway.db "select 1"' -n smart-gate

# B. 先在宿主机 docker cp 出来，再按 §3 拉（推荐：不打扰容器）
python subskills\ssh-remote-exec\remote_exec.py "docker cp smart-gate:/app/data/local/gateway.db /data/backup/gw-from-container.db"
```

## 7. 让看板读远端库（不是文件操作，但常一起问）

多局点统一看板走 `data_sources` 的 `remote` 适配器，读的是对端 `/admin/api/*`，
不是直连 SQLite 文件。配置与语义见主技能 §11；token 只放 `.env`（`SMART_GATE_REMOTE_TOKEN`），
不要写进 YAML。
