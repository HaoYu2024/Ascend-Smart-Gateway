---
name: ascend-smart-gateway
description: 在 E:\smart-gate 开发、运维、压测昇腾智能网关（Ascend Smart Gateway）。当任务涉及启动/停止网关、注册模型与端点、生成或吊销 API Key、调整限流/超时/并发等超参数、调用 OpenAI 或 Anthropic 兼容接口、使用测试端口做无模型数据交换、排查 401/429/502/503、或进行二次开发（新增路由、数据库字段、配置项、协议能力、看板）时使用。包含本机环境事实、Node 运行时位置、代码地图与改动后的验收流程。
---

# 昇腾智能网关 · 二次开发与使用 Skill

本 Skill 面向**在本机（Windows）继续开发或运维该项目**的智能体。目标：让你在不破坏现有设计与交付物的前提下，
完成「改代码 → 跑测试 → 验证 → 打包」的闭环，并能正确使用网关与配置超参数。

> 人类阅读的概览在 `README.md`；本文件偏向操作手册与约束。

---

## 1. 环境事实（先读这一节，不要猜）

| 项 | 值 |
|---|---|
| 项目根目录 | `E:\smart-gate` |
| 操作系统 | Windows（PowerShell 5.1 / pwsh） |
| 当前版本 | `0.13.2`（体验分析：用户输入联想、时间粒度弹窗、对比对象多选） |
| **项目自带 Node.js** | `E:\smart-gate\dist\node-runtime\node.exe`（v22.14.0，`node:sqlite` 可用，无需安装 npm 依赖） |
| 系统 Node（可选） | PATH 中的 `node` v24.x 也可用 |
| 包管理 | **不使用 npm 依赖**。`npm.cmd` 仅用于运行 package.json scripts；PowerShell 下 `npm` 可能被执行策略拦截，请用 `npm.cmd` |
| 数据库 | SQLite（`node:sqlite`），WAL 模式，文件在 `data/<profile>/gateway.db` |
| 当前运行实例 | `local` profile，`http://127.0.0.1:3333`（写本文件时在运行；重启后以 `/healthz` 为准） |
| 管理看板 | `http://127.0.0.1:3333/admin/` |
| 自助申请页 | `http://127.0.0.1:3333/apply/`（公开，邀请码换密钥） |
| 管理员令牌 | `data/local/admin-token.txt`（blank/perf 各自目录下同名文件） |
| 演示 API Key（明文） | `data/local/api-keys.json`（仅本地演示；生产不落明文） |
| 演示入口 | **3333**（主）与 **8080**（别名）：同一 `local` 库，共享同一套 API Key |
| 真实业务入口 | **3334**（`blank` profile，`data/blank`），使用**独立 API Key**，与演示互不通用 |
| 压测入口 | **18080**（`perf` profile，`data/perf`），独立 Key，不参与业务 |
| 测试端口 | 模拟上游 `http://127.0.0.1:18090`（需手动启动）；网关 `/__test/*` 仅 perf profile 开启 |

> 端口/Key 关系自检：`node scripts/check-ports.mjs`。3333 与 8080 必须接受同一个演示 Key；3334 必须拒绝演示 Key。

### 目录地图

| 路径 | 作用 |
|---|---|
| `src/main.mjs` | 启动入口：参数、配置、迁移、引导、优雅停机 |
| `src/server.mjs` | HTTP 分发、静态看板、`/healthz` `/readyz` `/metrics`、安全头 |
| `src/config.mjs` | YAML 子集解析 + 归一化 + 默认值（**新增配置项改这里**） |
| `src/db.mjs` | 连接、PRAGMA、迁移（**新增表/字段改这里**） |
| `src/repo.mjs` | 唯一写 SQL 的数据访问层 |
| `src/registry.mjs` | 模型解析、端点选择、连通性探测 |
| `src/upstream.mjs` | 上游调用、鉴权头、超时与取消传播 |
| `src/metering.mjs` | 流水批量入队与落库、聚合 |
| `src/protocol/` | SSE 读写、Token 估算、OpenAI⇄Anthropic 转换、流观察器 |
| `src/debug/` | 调测沙盒：场景目录、执行器、身份模拟、SDK（V0.14） |
| `src/api/client.mjs` | 客户端 API：`/v1/*`、`/proxy/*` |
| `src/api/admin.mjs` | 管理 API：`/admin/api/*` |
| `src/api/debug.mjs` | 调测沙盒接口 `/admin/api/debug/*`（三种鉴权） |
| `src/api/emergency.mjs` | 应急密钥管理 API（仅平台管理员） |
| `src/emergency/` | 应急密钥：加密、联网探测、SMTP/HTTP 发信、CSV 联系人、自检与选主 |
| `src/api/test.mjs` | 测试端口 `/__test/*`（默认关闭） |
| `src/mock-upstream.mjs` | 模拟上游（不调用真实模型，可故障注入） |
| `src/web/` | 零依赖管理看板（index.html / app.js / styles.css） |
| `src/seed/local.mjs` | local 演示数据与密钥生成 |
| `scripts/` | seed / keys / smoke / load-sim / load-test / security-test / bench / mock / package-dist / emergency-watch |
| `tests/` | `node:test` 用例（`*.test.mjs`） |
| `config/gateway.{local,blank,perf}.yaml` | 三个交付/测试 profile |
| `data/<profile>/` | SQLite、管理员令牌、演示密钥（**不要提交、不要手工改**） |
| `dist/` | 打包产物 + 项目自带 Node 运行时（**不要直接改这里的代码**） |
| `docs/` | 设计、API、部署、验证、性能、安全、发布说明 |
| `UPDATE_MAP/VERSION_HISTORY.md` | 版本记录（改版本时追加） |

---

## 2. 启动与停止

```powershell
cd E:\smart-gate
$NODE = 'E:\smart-gate\dist\node-runtime\node.exe'

# 本地环境版（演示数据，默认 127.0.0.1:3333）
& $NODE src/main.mjs --profile local

# 空白版（交付客户：空库 + 初始化向导）
& $NODE src/main.mjs --profile blank

# 压测版（开启 /__test/*，指向模拟上游）
& $NODE src/main.mjs --profile perf --port 8082

# 常用参数
#   --profile local|blank|perf   --config <path>   --port <n>   --host <ip>
#   --reset（清空 SQLite，谨慎）  --no-seed（跳过演示数据）
```

* 启动日志会打印管理员令牌、看板地址、数据库路径；`SMART_GATE_LOG_FORMAT=pretty` 可读性更好。
* 停止：`Ctrl+C`（SIGINT）。会先让 `/readyz` 返回 503，再排空在途长流（默认 15s）。
* 端口被占用：`Get-NetTCPConnection -LocalPort 3333 -State Listen | % { Stop-Process -Id $_.OwningProcess -Force }`。

验证存活：

```powershell
Invoke-RestMethod http://127.0.0.1:3333/healthz
Invoke-RestMethod http://127.0.0.1:3333/readyz      # 含 inflight 计数
```

在线备份（VACUUM INTO，产出一致性快照，不停服）：

```powershell
& $NODE scripts/backup.mjs --profile local
# 或指定输出：--out D:\backup\gateway.db
```

> 该 Node 运行时会打印 `ExperimentalWarning: SQLite is an experimental feature`，属正常提示；
> 介意可加 `--no-warnings`。

---

## 3. 使用网关

### 3.1 取一个可用的 API Key

```powershell
$key = (Get-Content E:\smart-gate\data\local\api-keys.json -Raw | ConvertFrom-Json)[0].apiKey
```

Key 形如 `t001-u003-b007-<43 字符>`，前 3 段是租户/用户/业务标识，最后一段是随机凭据（数据库只存 SHA-256）。

### 3.2 OpenAI 兼容调用

```powershell
$body = @{
  model = 'qwen-general'
  messages = @(@{ role='user'; content='你好' })
  stream = $false
} | ConvertTo-Json -Depth 5

Invoke-RestMethod http://127.0.0.1:3333/v1/chat/completions `
  -Method Post -Headers @{ authorization = "Bearer $key" } `
  -ContentType 'application/json' -Body $body
```

流式（curl.exe；PowerShell 的 curl 是别名）：

```powershell
curl.exe -N http://127.0.0.1:3333/v1/chat/completions `
  -H "Authorization: Bearer $key" -H "Content-Type: application/json" `
  -d "{\"model\":\"qwen-general\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}],\"stream\":true}"
```

### 3.3 Anthropic 兼容调用

```powershell
curl.exe http://127.0.0.1:3333/v1/messages `
  -H "x-api-key: $key" -H "anthropic-version: 2023-06-01" -H "Content-Type: application/json" `
  -d "{\"model\":\"claude-haiku\",\"max_tokens\":64,\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}]}"
```

### 3.4 其他端点

| 端点 | 说明 |
|---|---|
| `GET /v1/models` | 已启用逻辑模型；用 `x-api-key` 时返回 Anthropic 形状 |
| `POST /v1/embeddings` | 仅 OpenAI 协议端点 |
| `POST /v1/responses` | OpenAI Responses 直通（P1） |
| `POST /v1/messages/count_tokens` | 本地估算 |
| `ANY /proxy/{service}/{path}` | 受控转发，仅注册服务 + `allow_paths` 白名单 |
| `GET /metrics` | Prometheus 自身指标 |
| `GET /admin/` | 管理看板 |

### 3.4.1 调测沙盒（V0.14，页面 `#/debug`）

以任意租户/用户/业务身份向任意模型发一次真实请求，返回内容 + Token + TTFT/TTFB + 阶段轨迹；
不写业务流水。三种可用入口（详见 `docs/debug.md`）：

```powershell
# CLI（最省事；令牌默认读 data/<profile>/admin-token.txt）
& $NODE scripts/debug.mjs --profile local --list
& $NODE scripts/debug.mjs --profile local -s chat -p "你好" -m qwen-general --tenant t001 --user u003 --business b007
& $NODE scripts/debug.mjs --profile local -s route-preview -p "预演" --json

# 管理接口（SSE）
curl.exe -N -X POST http://127.0.0.1:3333/admin/api/debug/run/stream `
  -H "x-admin-token: $admin" -H "Content-Type: application/json" `
  -d "{\"scenarioId\":\"chat\",\"modelId\":\"qwen-general\",\"params\":{\"prompt\":\"你好\",\"stream\":true}}"

# 授权某个 API Key 使用调测（立即生效，可回收）
curl.exe -X POST http://127.0.0.1:3333/admin/api/debug/authorizations `
  -H "x-admin-token: $admin" -H "Content-Type: application/json" `
  -d "{\"keyId\":\"key_ab12cd\",\"enabled\":true}"
```

`debug.enabled=false` 时接口全部 503；跨租户模拟只有平台管理员令牌可以。

### 3.5 测试端口（不调用模型）

仅 `perf` profile（`server.test_endpoints: true`）开启：

```powershell
# 数据交换：返回身份、字节数、SHA-256，并写计量流水
curl.exe -X POST http://127.0.0.1:8082/__test/echo `
  -H "Authorization: Bearer $key" -H "Content-Type: application/json" `
  -d "{\"hello\":\"world\"}"

# 进程状态（RSS/堆/流水数/计量队列），需管理员令牌
curl.exe http://127.0.0.1:8082/__test/stats -H "x-admin-token: $admin"
```

生产 profile 必须保持 `test_endpoints: false`（blank/local 默认 false）。

---

## 4. 生成与管理 API Key（含权限模型）

### 4.1 四种 Key 与签发条件

| scope | 格式 | 权限 | 签发前提 |
|---|---|---|---|
| `project` | `t001-u003-b007-<secret>` | 绑定业务；本租户模型 + 公共模型 | 无 |
| `tenant` | `sg:tenant:<secret>` | 本租户任意业务；本租户模型 + 公共模型 | `tenants.allow_super_key = 1` |
| `global` | `sg:global:<secret>` | 所有租户、所有模型、所有服务 | `users.allow_global_key = 1` |
| `invite` | `sg:invite:<secret>` | 仅用于 `/apply/` 换项目密钥；24h 一次性 | `businesses.allow_self_issue = 1` |

开关 API：`PATCH /admin/api/key-policy`，body `{kind: tenant|user|business, id, enabled}`。
**关闭开关会立即吊销该范围内已签发的密钥**（tenant→该租户 tenant 密钥，user→该用户 global 密钥，business→该业务未用邀请码）。

模型/服务的访问边界：`models.tenant_id` / `services.tenant_id` 为空表示公共；非空则只允许同租户密钥（global 密钥不受限）。越权返回 `403 scope_denied`。

### 4.2 CLI

```powershell
$NODE = 'E:\smart-gate\dist\node-runtime\node.exe'
& $NODE scripts/keys.mjs --profile local --issue t001 u003 b007 --label "生产密钥"
& $NODE scripts/keys.mjs --profile local --list
& $NODE scripts/keys.mjs --profile local --revoke key_xxxxxxxx
```

CLI 目前只签发 project 密钥；tenant/global/invite 用管理 API 或看板。

### 4.3 管理 API

```powershell
$admin = (Get-Content E:\smart-gate\data\local\admin-token.txt -Raw).Trim()
$H = @{'x-admin-token'=$admin; 'content-type'='application/json'}
$B = 'http://127.0.0.1:3333'

# 开启租户超级密钥资格
Invoke-RestMethod "$B/admin/api/key-policy" -Method Patch -Headers $H -Body '{"kind":"tenant","id":"t001","enabled":true}'

# 签发租户超级密钥
Invoke-RestMethod "$B/admin/api/keys" -Method Post -Headers $H -Body '{"scope":"tenant","tenant_id":"t001","user_id":"u003","business_id":"b007","label":"租户超级"}'

# 生成自助邀请码（需先开启 business 的自助申请）
Invoke-RestMethod "$B/admin/api/keys" -Method Post -Headers $H -Body '{"scope":"invite","tenant_id":"t001","user_id":"u003","business_id":"b007","label":"给王工"}'

# 密钥清单 + 窗口用量（含归属名称、成功率、Token）
Invoke-RestMethod "$B/admin/api/keys?window=7d" -Headers $H

# 单密钥用量详情（趋势 / 模型 / 状态 / 端点 / 最近流水）
Invoke-RestMethod "$B/admin/api/keys/key_xxx/usage?window=7d" -Headers $H

# 暂停 / 恢复 / 吊销 / 删除（软删除；?purge=1 物理删除，仅限从未调用的密钥）
Invoke-RestMethod "$B/admin/api/keys/key_xxx/pause" -Method Post -Headers $H -Body '{"reason":"计费对账"}'
Invoke-RestMethod "$B/admin/api/keys/key_xxx/resume" -Method Post -Headers $H
Invoke-RestMethod "$B/admin/api/keys/key_xxx/revoke" -Method Post -Headers $H
Invoke-RestMethod "$B/admin/api/keys/key_xxx" -Method Delete -Headers $H
```

响应字段：`scope`、`apiKey`、`plaintext`、`maskedKey`、`expiresAt`、`expiresOn`；`invite` 额外返回 `applyUrl`。
密钥状态：`active` / `paused` / `revoked` / `deleted`；暂停的密钥调用返回 `401 key_paused`。

### 4.3.3 用量分析接口（V0.13.3）

用量分析**直读 `request_logs`**（与请求流水、体验分析同源），不要再按 `usage_hourly` 给看板补数据：

```powershell
# 24h，按业务分组，1 小时粒度；totals 是整窗口精确合计，rows 是按 Token 排序的 Top N
Invoke-RestMethod "$B/admin/api/usage?window=24h&group_by=business&bucket=1h&limit=50" -Headers $H

# 8 个 group_by：business/model/tenant/user/service/server/endpoint/deployment
# bucket：auto|1m|5m|15m|30m|1h|6h|1d（桶数>400 不补空桶；计划点数>1500 自动合并并在 notes 说明）
# path=logs（默认，原始流水）| path=aggregate（小时/天聚合表，快，但只有小时级且无分位）
# sort=tokens（默认）| requests：决定分组 Top N 按哪个指标截断
# 过滤：tenant_id/user_id/business_id/model_id/service_id/server_id/endpoint_id/status；source=<数据源 id>
```

响应要点：`totals`（requests/successes/failures/cancelled/successRate/tokens/avg/ttft.p50,p95.n/latency/throughputTps）、
`rows[].totalTokens/avgTokensPerRequest`、`series[]`、`coverage`（每类指标样本数）、`notes`（粒度合并、Top N 截断等说明）、
`dataState`（ok/empty/unavailable）与 `dataSourceInfo`。非法 `group_by`/`bucket` 返回 400。

数据源是适配器架构：`src/data/adapters/{sqlite,remote}.mjs` + `registerSourceAdapter(type, factory)`；
将来接 PostgreSQL 等远端库只需新增适配器（`read/options/probe`），不用改 `source.mjs` 和前端。
契约与示例见 [docs/usage-analytics.md](docs/usage-analytics.md)。

### 4.3.2 临时密钥有效期（V0.13）

签发时用 `validForDays`（1–3650）或 `expiresOn`（`YYYY-MM-DD`）指定有效期；都不传 = 永久有效。

* 数据库只存 **有效日期** `api_keys.expires_on`；鉴权只比较 **网关当天 &gt; 有效日期**，到期日当天仍可用；
* 过期返回 `401 key_expired`，错误信息里带有效日期；列表 `status=expired` / `status=expiring`（7 天内）可筛；
* `expiresAt` 仍被接受（旧调用方/邀请码），鉴权时精确时间优先；邀请码固定 24 小时、不写日期；
* 时钟偏差在 **设置 → 时钟与有效期** 里调整：`PATCH /admin/api/settings {"clock.offset_minutes": 90}`（±527040，立即生效，无需重启）；
* `GET /admin/api/whoami`、`/keys`、`/keys/{id}/usage` 都返回 `clock: {offsetMinutes, today, now}`，可用来核对"网关当天"。

```powershell
# 7 天临时密钥
Invoke-RestMethod "$B/admin/api/keys" -Method Post -Headers $H -Body '{"scope":"project","tenant_id":"t001","user_id":"u003","business_id":"b007","validForDays":7}'

# 自定义有效日期
Invoke-RestMethod "$B/admin/api/keys" -Method Post -Headers $H -Body '{"scope":"project","tenant_id":"t001","user_id":"u003","business_id":"b007","expiresOn":"2027-01-31"}'

# 服务器时钟快 2 小时：设置 -120 分钟修正
Invoke-RestMethod "$B/admin/api/settings" -Method Patch -Headers $H -Body '{"clock.offset_minutes":-120}'
```

CLI：`node scripts/keys.mjs --profile local --issue t001 u003 b007 --days 7`（或 `--expires-on 2027-01-31`）。

### 4.3.1 租户管理者令牌（可选）

```yaml
security:
  tenant_admin_tokens:
    - tenant_id: t001
      token: ${SMART_GATE_TENANT_T001_TOKEN}
      name: 园区运维
```

或 `SMART_GATE_TENANT_ADMIN_TOKENS="t001:<token>,t002:<token>"`。该令牌只能访问本租户的密钥接口（列表/用量/签发 project|invite/暂停/恢复/吊销/删除）与只读身份接口，其他管理接口返回 403 `admin_scope_denied`；看板会自动裁剪为单页「本租户 API Key」。

### 4.4 自助申请（无用户登录）

```powershell
# 申请人：凭邀请码换项目密钥（24h、一次性、按 IP 限流 10/min）
Invoke-RestMethod "$B/v1/keys/apply" -Method Post -ContentType 'application/json' -Body '{"invitation":"sg:invite:..."}'
```

浏览器入口 `GET /apply/`（公开页面，与 `/admin` 分离）。兑换成功后邀请码立即吊销，重复使用返回 403。

### 4.5 网页操作

「租户与密钥」页面：

* 租户/用户/业务行右侧的 `+ 超级密钥` / `+ 全局密钥` / `+ 自助申请` 即权限开关；
* 密钥表单的「类型」下拉选择 project / tenant / global / invite；
* 邀请码签发后横幅显示邀请码 + `/apply/` 链接 + 复制按钮；
* 密钥列表已复用治理页的表格：类型、状态、窗口用量与暂停/吊销/删除按钮。

「API Key」页面（`#/keys`）：

* KPI：密钥总数/活跃/暂停/吊销、窗口请求与成功率、窗口 Token、过期与 7 天内到期；
* 筛选：租户、状态（含「已过期」「已删除」）、类型、关键字；查询与重置；
* 表格：掩码+标签+ID、类型、归属（租户/用户/业务）、状态、窗口请求、Token、成功率、最近调用；
* 行内动作：详情（图表按钮）、暂停/恢复（文字按钮）、吊销与删除（图标 + 二次确认）；
* 详情抽屉：元数据 + 生命周期按钮 + 窗口/累计用量 + 趋势条 + 按模型/状态/端点分布 + 最近 12 条流水；
  可用 `#/keys?key=key_xxx` 直接分享某个密钥的详情；
* 删除默认软删除（保留流水与审计），从未调用的密钥可在抽屉里「彻底删除」。
* 租户管理者登录后只会看到这一页，且看不到租户筛选与其他平台页面。
* 签发时「有效期」可选 永久 / 1 天 / 7 天 / 30 天 / 180 天 / 365 天 / 自定义日期；到期日当天仍可用；
* 设置页「时钟与有效期」可改 `clock.offset_minutes`（±366 天，分钟），保存后立即生效，并显示网关当天与偏差。

### 4.6 约束

* 三段 ID 不能含 `-`；tenant/global 密钥不含租户明文，靠数据库解析。
* `x-smart-gate-business` 头用于切换归属业务：project 只能填自己，tenant 限本租户，global 任意。
* 明文只在签发/兑换时返回一次；不要写入代码、日志、文档。
* 演示明文在 `data/local/api-keys.json`，交付包不包含。

---
## 5. 超参数配置

配置文件：`config/gateway.<profile>.yaml`，也可 `--config` 指定。环境变量优先级高于 YAML。
改完重启生效；`bootstrap` 只补充缺失记录，已有模型以数据库为准（管理端修改不会被覆盖）。

### 5.1 服务与存储

| 键 | 默认 | 说明 / 调优建议 |
|---|---|---|
| `server.host` | `127.0.0.1` | 容器/对外服务设 `0.0.0.0`（或 `SMART_GATE_HOST`） |
| `server.port` | `3333`（local）/ `3334`（blank）/ `18080`（perf） | 端口冲突时改这里或 `--port` |
| `server.body_limit_bytes` | `8388608` | 请求体上限；长上下文场景可调大，注意内存 |
| `server.cors_origins` | `[]` | 浏览器直连时才需要，`["*"]` 放开 |
| `server.trust_proxy` | `true` | 反向代理后保留真实 IP |
| `server.test_endpoints` | `false` | `/__test/*`，**生产必须 false** |
| `server.shutdown_grace_ms` | `15000` | 停机排空时长；长流业务可调到 60000 |
| `storage.path` | `./data/<profile>/gateway.db` | SQLite 文件 |
| `storage.journal_mode` | `WAL` | 保持 WAL |
| `storage.busy_timeout_ms` | `5000` | 写锁等待；高并发可到 10000 |
| `storage.store_content` | `false` | 是否保存 Prompt/回答正文（合规敏感，默认关闭） |
| `storage.log_retention_days` | `90` | 流水保留天数，定时清理 |
| `storage.flush_interval_ms` | `200` | 计量批量落库间隔；越小越实时、写放大越高 |

### 5.2 安全与限流

| 键 | 默认 | 说明 |
|---|---|---|
| `security.admin_token` | 空 | 为空则读/生成 `admin_token_file` |
| `security.admin_token_file` | `data/<profile>/admin-token.txt` | 0600 权限 |
| `security.rate_limit_per_minute` | `0` | 每 Key 每分钟请求数，0=不限；**生产建议 60–300** |
| `security.max_inflight_per_key` | `0` | 每 Key 并发上限，0=不限；**生产建议 16–128** |
| `security.strict_key_format` | `true` | 校验三段 ID 字符集 |
| `security.tenant_admin_tokens` | `[]` | 租户管理者令牌（`tenant_id` + `token` + `name`）；只能治理本租户密钥 |

### 5.3 计量与聚合

| 键 | 默认 | 说明 |
|---|---|---|
| `metering.inject_stream_usage` | `true` | 向 OpenAI 端点注入 `include_usage` 以拿权威 token |
| `metering.estimate_tokens` | `true` | 缺失 usage 时估算并标记 `estimated` |
| `metering.slow_request_ms` | `30000` | 慢请求日志阈值 |
| `aggregation.incremental` | `true` | 每请求增量 upsert 小时/天聚合 |
| `aggregation.retention_days` | `400` | 聚合保留 |

### 5.4 上游

| 键 | 默认 | 说明 |
|---|---|---|
| `upstream.timeout_ms` | `600000` | 整体超时预算（含流式） |
| `upstream.max_retries` | `1` | 仅连接类错误重试；超时/流中断不重试 |
| `upstream.user_agent` | `ascend-smart-gateway/0.11.0` | 上游可识别的 UA |
| `upstream.session_header` | `x-opencode-session` | 会话标识，利于前缀缓存 |
| `upstream.default_headers` | `{}` | 附加到所有上游请求的头 |

### 5.5 模型与端点（bootstrap.models）

```yaml
bootstrap:
  mode: merge            # merge 只补缺失；replace 重建；skip 不写
  models:
    - id: qwen-general   # 对外逻辑模型 ID（业务只认它）
      backend_model: Qwen-27B
      protocol: openai   # openai | anthropic
      engine: vllm-ascend
      hardware: ascend-910b
      aliases: [qwen]
      enabled: true
      endpoints:
        - id: ep-qwen-a
          base_url: http://10.0.0.11:8000/v1   # 已含版本段，网关会拼 /chat/completions
          protocol: openai
          api_key: ${QWEN_KEY}                 # 或 api_key_env: QWEN_KEY
          weight: 100                          # 加权轮询
          metrics_endpoint: http://10.0.0.11:8000/metrics
          enabled: true
```

* 多端点：权重轮询；连续 3 次失败标记 `down` 并摘除，成功后自动恢复。
* 同一逻辑模型可同时挂 OpenAI 与 Anthropic 端点，网关按客户端协议选择/转换。
* 管理端修改后不要再用 YAML 覆盖——merge 不会改动已存在模型；确需覆盖用 `replace`（会丢失管理端修改）。

### 5.6 可选深度监控

```yaml
observability:
  engine_metrics: { enabled: true, interval_seconds: 30 }    # vLLM / MindIE /metrics
  npu_exporter:   { enabled: true, endpoint: http://10.0.0.11:9100/metrics, interval_seconds: 30 }
```

### 5.7 环境变量

| 变量 | 作用 |
|---|---|
| `SMART_GATE_PROFILE` | 默认 profile |
| `SMART_GATE_HOST` / `SMART_GATE_PORT` | 覆盖监听地址（容器内必须 `0.0.0.0`） |
| `SMART_GATE_ADMIN_TOKEN` | 固定管理令牌 |
| `SMART_GATE_TENANT_ADMIN_TOKENS` | 租户管理者令牌，形如 `t001:<token>,t002:<token>` |
| `SMART_GATE_LOG_LEVEL` | `debug/info/warn/error` |
| `SMART_GATE_LOG_FORMAT` | `json`（默认）/`pretty` |
| `OPENCODE_ZEN_API_KEY` | local 演示上游密钥（**不要提交**） |
| `SMART_GATE_NODE_RUNTIME` | 打包时嵌入 Node 运行时的目录 |
| `SMART_GATE_EMERGENCY_ENABLED` | 打开应急密钥通道 |
| `SMART_GATE_EMERGENCY_SECRET` | 应急主密钥（落库密钥的 AES-GCM 主密钥） |
| `SMART_GATE_MAIL_API_URL` / `SMART_GATE_MAIL_API_KEY` / `SMART_GATE_MAIL_FROM` | HTTP 邮件 API |
| `SMART_GATE_MAIL_PROVIDER` | `custom` / `resend` / `sendgrid` |
| `SMART_GATE_SMTP_HOST/PORT/USER/PASS/FROM` | SMTP 兜底通道 |
| `SMART_GATE_BAREMETAL_API_KEY` | 应急时外发的裸金属平台 Key |
| `SMART_GATE_EMERGENCY_ADMIN_EMAILS` | 平台管理员邮箱（逗号分隔） |
| `SMART_GATE_NODE_ID` / `SMART_GATE_CLUSTER_ID` | 集群节点与集群标识（选主用） |

### 5.8 应急密钥（`emergency`）

```yaml
emergency:
  enabled: true
  mail: { url: https://api.resend.com/emails, provider: resend, from: gw@example.com }
  smtp: { host: smtp.example.com, port: 465, secure: true }
  baremetal: { label: 裸金属平台 API Key }   # 值放 .env：SMART_GATE_BAREMETAL_API_KEY
  policy:
    cooldown_minutes: 30
    require_network: true       # 保存前必须验证联网；集群有联网节点也可
    include_key: true
    probe_url: http://127.0.0.1:8000/health
  cluster: { id: prod, node_id: node-a }
```

密钥类字段（`mail.api_key` / `smtp.pass` / `baremetal.key`）落库前用主密钥加密；
外部看门狗 `scripts/emergency-watch.mjs` 不依赖网关进程，负责"网关挂了也能发信"。
完整说明见 `README.md` §11 与 `docs/emergency.md`。

---

## 6. 二次开发指南

### 6.1 硬性约定

1. **零依赖**：不得在 `package.json` 增加 dependencies；只用 Node 内置模块。离线局点无法访问 npm registry。
2. **纯 ESM**：`.mjs`，`import`/`export`，无构建步骤。
3. **注释与文案用中文**，面向运维可读。
4. **SQL 只写在 `src/repo.mjs`**；业务层不拼 SQL。
5. **错误统一 `GatewayError(code, message, status)`**，由 `sendError` 输出协议对应格式。
6. **数据库迁移只追加**：在 `src/db.mjs` 的 `MIGRATIONS` 数组末尾加一项，不改历史项。
7. **不提交** `.env`、`data/`、`dist/`、`_probe/`、`node_modules/`。
8. 改动后必须通过：`npm.cmd test`（237 项）与 `node scripts/smoke.mjs --profile local`（17 项）。

### 6.2 常见改动配方

**A. 新增一个客户端接口**

1. `src/api/client.mjs`：在 `handleClientRoutes` 加路径分支 → 写 handler（鉴权 `requireClientAuth` → `enforceRateLimit` → `acquireConcurrency` → `readJson` → 计量 `createRequestMeter`）。
2. 错误用 `GatewayError`；响应头带 `x-request-id`、`x-smart-gate-model`。
3. 在 `tests/gateway.test.mjs` 用桩上游加用例；文档补 `docs/api.md`。

**B. 新增数据库字段/表**

1. `src/db.mjs` 追加迁移 SQL（`create table` / `alter table`）。
2. `src/repo.mjs` 增加映射与读写方法（准备语句用 `?` 参数）。
3. 若属于流水，补 `buildLogEntry`（`src/metering.mjs`）与导出/看板字段。
4. `tests/repo.test.mjs` 加断言。

**C. 新增配置项**

1. `src/config.mjs` 归一化处给默认值（`toInt/toBool`）。
2. 两个以上 profile 的 YAML 补示例（local/blank），文档 `docs/deployment.md` 补表格。
3. 若影响运行时行为，在 `src/main.mjs` 启动日志打印。

**D. 协议能力（如新的上游格式）**

1. `src/protocol/convert.mjs`（请求/响应转换）与 `transcode.mjs`（流式事件）。
2. `src/protocol/observe.mjs` 采集 TTFT/usage。
3. 明确不支持的特性：抛 `unsupported_feature`，**不要静默降级**。
4. 在 `tests/convert.test.mjs`、`tests/gateway.test.mjs` 补双向用例。

**E. 看板**

`src/web/{index.html,styles.css,app.js}`，原生 JS、hash 路由、无 CDN。
所有动态插值必须经 `esc()`；新增页面先在 `app.js` 的路由表注册。
改完用无头 Chrome 截图自检（见 §8）。

**F. 脚本**

放 `scripts/*.mjs`，提供 `--profile/--base/--key` 参数，输出可读表格，失败退出码非 0。
注意：`scripts/*-test.mjs` 会被 `node --test` 误当测试，测试运行请用 `npm.cmd test`（已限定 `tests/*.test.mjs`）。

**G. 调测沙盒：新增一个可调测能力（V0.14）**

1. 新建 `src/debug/scenarios/<id>.mjs`：声明 `id / group / title / params[] / resultKind / run(ctx)`。
   参数类型只用 `text/textarea/number/boolean/select/model/endpoint/service/json`，否则注册即报错。
2. 在 `src/debug/scenarios/index.mjs` 的 `ensureScenarios()` 数组里加一行 import + 注册。
3. 优先复用已有 `resultKind`（`chat/route/batch/probe/convert/generic`）——前端零改动；
   只有全新结果形态才需要在 `src/web/app.js` 的 `DEBUG_RESULT_RENDERERS` 加渲染器。
4. `run(ctx)` 里用 `ctx.chat()` 发真实请求、`ctx.previewRequest()` 做不发请求的预演、
   `ctx.stage()` 留阶段、`ctx.note()` 留说明；不要直接 fetch 上游（会绕过脱敏与超时取消）。
5. 场景执行失败（上游 5xx/超时）按 `200 + status=error` 返回，不要 `throw` 变成 500——
   "失败"是调测要观察的结果。
6. 在 `tests/debug.test.mjs` 补一条用例（至少断言"能跑通 + 关键字段存在"），文档补 `docs/debug.md` §4。

### 6.3 代码地图速查

| 想改什么 | 去哪 |
|---|---|
| 鉴权/Key | `src/repo.mjs`（authenticateKey/createApiKey）、`src/api/common.mjs` |
| 模型路由 | `src/registry.mjs`、`src/repo.mjs#pickEndpoint` |
| 上游调用/取消 | `src/upstream.mjs`、`src/api/client.mjs` |
| 计量字段 | `src/metering.mjs`、`src/db.mjs`、`src/repo.mjs` |
| 看板数据接口 | `src/api/admin.mjs` |
| 调测沙盒 | `src/debug/`、`src/api/debug.mjs`、`src/web/app.js#renderDebug`、`scripts/debug.mjs` |
| 应急密钥 | `src/emergency/`、`src/api/emergency.mjs`、`scripts/emergency-watch.mjs` |
| 演示数据 | `src/seed/local.mjs` |
| 打包 | `scripts/package-dist.mjs` |

---

## 7. 测试与验收（改完必跑）

```powershell
cd E:\smart-gate
$NODE = 'E:\smart-gate\dist\node-runtime\node.exe'

# 1) 单元 + 集成（237 项，约 4 秒）
& $NODE --test "tests/*.test.mjs"

# 2) 端到端冒烟（需 local 实例 + 真实上游，17 项）
& $NODE scripts/smoke.mjs --profile local

# 3) 安全测试（需 perf 实例 + 模拟上游，38 项）
& $NODE scripts/mock-upstream.mjs --port 18090            # 终端 A
& $NODE scripts/seed.mjs --profile perf --reset           # 终端 B
& $NODE src/main.mjs --profile perf --port 8082           # 终端 B
& $NODE scripts/security-test.mjs --base http://127.0.0.1:8082 --profile perf

# 4) 压测（不调用真实模型）
& $NODE scripts/load-test.mjs --profile perf --base http://127.0.0.1:8082 --mode mixed --concurrency 150 --duration 60

# 5) 网关附加开销
& $NODE scripts/bench.mjs --profile local --samples 40

# 6) 应急通道（自带桩：不需要真实邮件服务）
& $NODE --test tests/emergency.test.mjs
& $NODE scripts/emergency-watch.mjs --profile local --once --dry-run
```

验收门槛（与 `docs/performance.md` 一致）：成功率 ≥99.5%、网关附加 P95 ≤10ms、1000 并发长流无错误、无未处理异常。

---

## 8. 看板自检（无头 Chrome）

```powershell
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$token  = (Get-Content E:\smart-gate\data\local\admin-token.txt -Raw).Trim()
& $chrome --headless=new --disable-gpu --hide-scrollbars --virtual-time-budget=9000 `
  --window-size=1600,1200 --user-data-dir="$env:TEMP\chrome-skill" `
  --screenshot="E:\smart-gate\_probe\skill-overview.png" `
  "http://127.0.0.1:3333/admin/?token=$token#/overview"
```

然后用图像工具查看截图，确认无重叠、无 `NaN/undefined`、表格不溢出。截图不要提交到 `src/`。

---

## 9. 常见故障

| 现象 | 处理 |
|---|---|
| `EADDRINUSE` | 换 `--port` 或结束占用进程（见 §2） |
| 启动报 SQLite 实验性警告 | 正常；Node 22/24 均可用 |
| 401 `invalid_api_key` | Key 错误/被吊销/过期；重新签发 |
| 401 `key_paused` | 密钥被暂停（可恢复）：看板「API Key」页点「恢复」，或 `POST /admin/api/keys/{id}/resume` |
| 401 `key_expired` | 密钥过了有效日期；核对「设置 → 时钟与有效期」的网关当天与偏差修正（`clock.offset_minutes`），必要时重新签发 |
| 401 `key_revoked` | 密钥已吊销或已删除，只能重新签发 |
| 403 `admin_scope_denied` | 用了租户管理者令牌访问平台级接口，或操作其他租户的密钥 |
| 401 `business_disabled` | 业务被停用，管理端恢复 |
| 429 `rate_limit_exceeded` | 调大 `rate_limit_per_minute` 或等待 `Retry-After` |
| 429 `too_many_concurrent_requests` | 调大 `max_inflight_per_key` |
| 502 `upstream_unreachable` | 上游地址/网络；用 `/admin/api/models/{id}/test` 探测 |
| 503 `no_endpoint_available` | 端点被摘除（连续 3 次失败）或全部停用；重启/修复上游后会自动恢复 |
| 504 `upstream_timeout` | 调大 `upstream.timeout_ms` |
| 看板空白 | 令牌错误或 `admin_path` 变更；`node scripts/token.mjs --profile <p>` 打印正确令牌与一键链接，清 localStorage 重登 |
| 登录报「令牌无效/过期」 | 管理令牌**不会过期**：多半是用了其他 profile 的令牌，或浏览器残留旧令牌 |
| 计量 `estimated` | 上游未返回 usage；检查 `inject_stream_usage` 与端点协议 |
| 重启后模型"复活" | 旧版行为；V0.11 起 merge 不覆盖，检查是否用 `replace` |

---

## 10. 打包与版本

```powershell
cd E:\smart-gate
$NODE = 'E:\smart-gate\dist\node-runtime\node.exe'

# 默认：源码包（约 2MB，不含 .env、不含 Node 运行时）
& $NODE scripts/package-dist.mjs

# 自包含包：把 dist\node-runtime 一起打进去（压缩后约 32MB，解压即用）
$env:SMART_GATE_NODE_RUNTIME = 'E:\smart-gate\dist\node-runtime'
& $NODE scripts/package-dist.mjs
Remove-Item Env:\SMART_GATE_NODE_RUNTIME
```

产物：`dist/ascend-smart-gateway-<profile>-<version>/` 与 `.zip`，**绝不包含 `.env` 或任何真实密钥**。
自包含包的 `start-*.cmd` 会自动使用包内 `runtime\node.exe`。

发版时同步六处版本号：

1. `package.json` → `version`
2. `src/main.mjs` → `APP_VERSION`
3. `src/api/admin.mjs` → `APP_VERSION`
4. `scripts/emergency-watch.mjs` → `APP_VERSION`
5. `src/web/index.html` → `styles.css?v=` / `app.js?v=`（静态资源缓存失效）
6. `UPDATE_MAP/VERSION_HISTORY.md` 追加条目（并补 `docs/vX.Y.Z.md` 发布说明）

---

## 11. 数据源与体验下钻（V0.13.1）

### 11.1 看板数据从哪来

`config/gateway.<profile>.yaml` 的 `data_sources` 决定看板读哪个库：

| type | 读法 | 典型场景 |
|---|---|---|
| `sqlite` | 直接查本机文件；`path` 指向别的文件时以只读方式挂载 | 单局点；查历史备份库 |
| `remote` | `GET {base_url}{admin_path}/api/*`，带 `x-admin-token` | 多局点统一看板；演示机看生产库 |

```yaml
data_sources:
  - { id: local, type: sqlite, label: 本机库 }
  - id: core
    type: remote
    base_url: http://10.0.0.20:3334
    token: ${SMART_GATE_REMOTE_TOKEN:-}
    timeout_ms: 2500
default_data_source: local
```

* 不配置 → 自动只有 `local`，老配置零改动。
* 远端 token 只从环境变量读（`.env`），**不要写进 YAML**。
* 远端要求对端是 **≥ V0.13.1** 的同版本网关才能读 `experience/detail`；更低版本会在页面提示「对端不支持该接口」。

### 11.2 用 curl 做一次「某用户在某时间段用某服务/模型」的分析

```bash
ADMIN=$(cat data/local/admin-token.txt)

# 1) 看数据源是否可达（含延迟）
curl -s -H "x-admin-token: $ADMIN" 'http://127.0.0.1:3333/admin/api/data/sources?probe=1' | jq

# 2) 拿筛选候选项（用户/模型/服务 ID）
curl -s -H "x-admin-token: $ADMIN" 'http://127.0.0.1:3333/admin/api/data/options' | jq '.users,.models,.services'

# 3) 细颗粒度：用户 u003 最近 24h，按小时，拆模型/服务/服务器
curl -s -H "x-admin-token: $ADMIN" \
  'http://127.0.0.1:3333/admin/api/experience/detail?window=24h&user_id=u003&bucket=hour&dimensions=model,service,server' | jq '.summary.ttft, .coverage, .notes'

# 4) 换数据源（远端端口）
curl -s -H "x-admin-token: $ADMIN" \
  'http://127.0.0.1:3333/admin/api/experience/detail?window=1h&source=core' | jq '.dataState, .dataSourceInfo'

# 5) 自定义粒度（V0.13.2）：支持 auto / 5m / 30m / 2h / 1d；返回 window.bucketSeconds 与补齐的空桶
curl -s -H "x-admin-token: $ADMIN" \
  'http://127.0.0.1:3333/admin/api/experience/detail?window=2h&bucket=5m&user_id=u003' | jq '.window, (.series|length)'
```

### 11.3 结果怎么读

| 字段 | 含义 | 容易误读的点 |
|---|---|---|
| `dataState` | `ok` / `empty` / `unavailable` | `empty` 是「确实没有调用」，`unavailable` 是「拿不到」 |
| `summary.<metric>.n` | 该指标的样本数 | `n=0` 表示这类数据没采到，不要把 `p95=null` 当 0ms |
| `coverage` | 各指标样本数汇总 | 客户端时延通常远小于请求数（只有带 `x-timing-*` 的客户端才有） |
| `notes` | 人类可读的缺失原因 | 直接可贴进复盘 |
| `dataSourceInfo.degraded/stale` | 降级/快照 | 降级时页面仍展示上次成功的数据，并标注可能过期 |

**看板交互（V0.13.2）**：用户是输入框（输入姓名/ID 任意片段联想，回车生效）；时间粒度是按钮 + 弹窗（可输入 `5m` / `2h` / `1d`）；维度对比可「选择对象」多选，选中的对象以 chip 展示，点 `×` 立即从图表移除且不重新取数。

### 11.4 新增/改动代码的位置

| 文件 | 职责 |
|---|---|
| `src/data/source.mjs` | 数据源注册表：本地/远端取数、探测、快照缓存、降级 |
| `src/data/queries.mjs` | 分析查询的装配（本地与远端共用，保证结构一致） |
| `src/repo.mjs` → `experienceDetail` / `scanExperience` | 一次扫描算分位，避免 N 次全表扫描 |
| `src/web/app.js` → 图表段 | 内联 SVG 折线/柱状/条形图 + PNG/CSV 导出 |
| `tests/data-source.test.mjs` | 数据源配置、远端故障、快照降级、细颗粒度 |
| `tests/ui-render.test.mjs` + `_probe/ui-smoke.mjs` | 无浏览器渲染冒烟（含点击重绘与降级） |

### 11.5 改这一块时必须跑的验证

```bash
npm.cmd test                       # 174 项，含数据源与 UI 冒烟
node _probe/ui-smoke.mjs           # 单独跑看板渲染冒烟
curl -s -H "x-admin-token: $ADMIN" 'http://127.0.0.1:3333/admin/api/data/sources?probe=1'
```

新增指标/维度时，同步更新：`src/repo.mjs` 的 `EXPERIENCE_DIMENSION_COLUMNS`、`src/data/queries.mjs` 的 `buildExperienceDetail`、`src/web/app.js` 的 `EXPERIENCE_GROUPS`，以及三处测试的断言。

---

## 12. 红线（不要做）

* ❌ 不要直接修改 `dist/` 里的代码或数据库（那是交付产物）。
* ❌ 不要提交 `.env`、`data/`、真实 API Key、管理员令牌。
* ❌ 不要引入 npm 依赖或需要构建的前端框架。
* ❌ 不要把 `test_endpoints` 在 local/blank/生产 profile 打开。
* ❌ 不要用 `bootstrap.mode: replace` 覆盖客户已在管理端配置的模型。
* ❌ 不要删除或改写历史迁移、已发布的数据库字段语义。
* ❌ 不要在日志/异常里输出 API Key 或上游密钥。
* ❌ 不要用 --reset 处理还有价值的数据库（先备份）。
* ❌ 不要给普通用户开启 llow_global_key（等于全租户通行证）；不要为了省事关掉模型/服务的 	enant_id 隔离。

---

## 13. 子技能（subskills）

主技能只写"是什么、改哪里"；具体操作案例放在子技能里，按需加载。

| 子技能 | 用于 | 入口 |
|---|---|---|
| [subskills/sqlite-pipeline-ops/SKILL.md](subskills/sqlite-pipeline-ops/SKILL.md) | 本地/远端 SQLite 数据管理（结构现场抓、SQL 默认只读、备份恢复）＋ 出站对接管道（`SinkPort`）的开发与对账 | `schema.mjs` / `sq.mjs` / `pipe.mjs` |
| [subskills/ssh-remote-exec/SKILL.md](subskills/ssh-remote-exec/SKILL.md) | SSH 上机、容器内执行、昇腾环境与各容器（训练/推理/量化/评测）操作 | `remote_exec.py` |

`sqlite-pipeline-ops` 的用法与案例索引见它自己的 SKILL.md；本文件不再重复表结构与管道细节，
避免两边口径分叉。

---
