# 应急密钥（Break-glass）设计与运维手册

> 版本：V0.13.4 起提供
> 相关代码：`src/emergency/`、`src/api/emergency.mjs`、`scripts/emergency-watch.mjs`
> 相关表：`emergency_contacts`、`emergency_events`、`emergency_deliveries`、`emergency_leases`

---

## 1. 它是什么，为什么需要

业务现场的故障往往不是"模型慢"，而是"整条链路都不通了"：

* Python 业务代码异常退出，网关的上游全部 502；
* 网关进程被 OOM / 误操作杀掉，管理看板打不开；
* 值班人员手里只有网关的地址，没有裸金属平台的凭据。

这时最需要的东西只有两样：**一个能用的裸金属平台 API Key**，和**一条不依赖网关 HTTP 服务的通知通道**。

应急密钥（Break-glass）就是把这两件事做成产品能力：

1. 管理员在「设置 → 应急密钥」里录入裸金属平台 Key（加密落库）与收件人；
2. 网关自检连续失败时自动发信；网关进程本身挂掉时由外部看门狗发信；
3. 邮件正文包含事故摘要、节点、处理指引和（按策略）真实 Key；
4. 全程写库 + 审计，事件可确认归档。

它**不做**：日常通知、密钥轮换管理、短信/电话呼叫、KMS 托管。需要这些能力时接企业已有的告警平台，把本模块当作"最后一公里"。

---

## 2. 架构

```
                     ┌──────────────────────────────┐
   进程内自检（30s）  │ EmergencyService.tick()      │
   数据库/失败率/端点 │  healthCheck → dispatch      │
   Python probe      └──────────────┬───────────────┘
                                    │
   外部看门狗（cron） ┌──────────────▼───────────────┐
   /readyz + 依赖    │ 同一套 dispatch（独立进程）   │
                     └──────────────┬───────────────┘
                                    │ 1) 冷却期 / 去重
                                    │ 2) 联网探测 + 心跳
                                    │ 3) 租约选主（DB）
                                    │ 4) 取联系人（DB）
                                    ▼
                     ┌──────────────────────────────┐
                     │ 邮件通道                      │
                     │  HTTP 邮件 API（fetch，主）   │
                     │  SMTP（net/tls，兜底）        │
                     └──────────────┬───────────────┘
                                    ▼
                     平台管理员 + 策略关键用户邮箱
```

关键设计约束：

| 约束 | 落点 |
|---|---|
| 网关挂了也要能发 | 看门狗脚本独立进程，只依赖 `.env` + SQLite |
| 多节点不重复发 | `emergency_leases` 租约 + `dedupe_key` 冷却期 |
| 只有一台能出网也能用 | 节点心跳 + 事件 `delegated`，由能联网节点认领 |
| 密钥不能明文落库 | AES-256-GCM（`enc:v1:iv:tag:ct`），主密钥来自 env 或 `emergency.key` |
| 不能把凭据发给租户 | 接口仅平台管理员；收件人显式白名单 |
| 出事能复盘 | 事件、每跳投递、审计日志三份记录 |

---

## 3. 数据模型

### emergency_contacts（收件人）

| 列 | 说明 |
|---|---|
| `id` | `ec_xxxxxxxx` |
| `name` / `email` | 姓名、邮箱（邮箱唯一，大小写不敏感） |
| `role` | `admin` / `key_user` / `oncall` |
| `tenant_id` / `user_id` / `business_id` | 可选归属，便于和责任矩阵对齐 |
| `enabled` | 0/1 |
| `source` | `manual`（弹窗）/ `csv`（导入） |
| `note` | 备注（值班室、备份联系人等） |

### emergency_events（一次触发）

`status` 取值与含义：

| 状态 | 含义 |
|---|---|
| `pending` | 已创建，尚未开始投递 |
| `delegated` | 本机无外网，已委派给集群内的联网节点 |
| `sending` | 正在投递（带 `owner` 节点） |
| `sent` | 全部收件人成功 |
| `partial` | 部分成功 |
| `failed` | 全部失败 |
| `suppressed` | 冷却期内重复故障 / 其它节点持锁，未发信 |
| `network_unavailable` | 本机无外网且无人能接管 |
| `acked` | 管理员已确认 |

### emergency_deliveries（每跳投递）

每个收件人一条：`transport`（http/smtp/none）、`status`（sent/failed）、`attempts`、
`http_status`、`provider_id`、`error`。排障先看这张表。

### emergency_leases（选主与心跳）

* `emergency-dispatch`：发信托管租约，`expires_at` 之后可被抢占；
* `node:<nodeId>`：每台节点的联网心跳（`network_ok` + 过期时间）。

---

## 4. 配置

### 4.1 优先级

```
环境变量（.env / 系统环境）  >  数据库 settings（看板保存）  >  config/gateway.*.yaml
```

页面对来自 `.env` 的字段会标注「由 .env 提供」，保存时不会覆盖它。

### 4.2 完整配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `emergency.enabled` | false | 总开关 |
| `emergency.secret` | — | 主密钥（hex/base64/scrypt 口令） |
| `emergency.key_file` | `<data_dir>/emergency.key` | 主密钥文件 |
| `mail.url` | — | HTTP 邮件 API 地址 |
| `mail.provider` | custom | `custom` / `resend` / `sendgrid` |
| `mail.from` / `mail.from_name` | — | 发件人 |
| `mail.auth_header` / `mail.auth_scheme` | `Authorization` / `Bearer` | 认证头（如 `x-api-key` 用空 scheme） |
| `mail.api_key` | — | 邮件服务 API Key（加密落库） |
| `mail.timeout_ms` / `mail.retries` | 10000 / 2 | 单次超时、重试次数（429/5xx 才重试） |
| `mail.template` | — | custom 模式的 JSON 模板 |
| `smtp.host` / `smtp.port` | — / 465 | SMTP 中继 |
| `smtp.secure` / `smtp.starttls` | 465→true | 隐式 TLS / STARTTLS |
| `smtp.user` / `smtp.pass` / `smtp.from` | — | 认证与发件人（pass 加密落库） |
| `baremetal.label` | 裸金属平台 API Key | 邮件里的展示名 |
| `baremetal.key` | — | 要交付的 Key（加密落库） |
| `policy.cooldown_minutes` | 30 | 同一 `dedupe_key` 的提醒间隔 |
| `policy.require_network` | true | 保存/启用前是否强制探测联网 |
| `policy.include_key` | true | 邮件是否附带真实 Key |
| `policy.key_roles` | `[admin, key_user]` | 哪些角色会收到 Key |
| `policy.heartbeat_seconds` | 30 | 进程内自检周期 |
| `policy.unhealthy_failures` | 3 | 连续失败几次触发 |
| `policy.error_rate_threshold` / `policy.min_samples` | 0.5 / 20 | 近 5 分钟失败率判定 |
| `policy.notify_recovery` | true | 恢复后补发通知 |
| `policy.probe_url` | — | Python/依赖服务健康检查地址 |
| `policy.include_admin_users` | true | 是否把 `users.role=admin` 的邮箱纳入收件人 |
| `policy.max_recipients` | 200 | 单次最大收件人数 |
| `cluster.id` / `cluster.node_id` | default / 主机名 | 集群与节点标识 |
| `cluster.lease_seconds` / `peer_fresh_seconds` | 120 / 90 | 发信租约、节点心跳有效期 |

### 4.3 custom JSON 模板

模板里的占位符必须放在引号内，最终会被替换成 **JSON 转义后的字符串**：

```json
{
  "from": "${from}",
  "to": ["${to}"],
  "subject": "${subject}",
  "text": "${text}",
  "html": "${html}"
}
```

可用占位符：`${to}`、`${to_list}`、`${from}`、`${from_name}`、`${subject}`、`${text}`、`${html}`、`${event_id}`、`${severity}`。

---

## 5. 管理端接口

前缀：`/admin/api`，鉴权头 `x-admin-token`（或 `Authorization: Bearer`），**仅平台管理员**。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/emergency` | 状态：配置、联网、集群、联系人、最近事件、自检 |
| PATCH | `/emergency` | 更新通道/策略/密钥（白名单字段） |
| POST | `/emergency/probe` | 联网探测 + 写节点心跳 |
| POST | `/emergency/test` | 测试告警，`{to?, deliverKey?}`；默认不带真实 Key |
| POST | `/emergency/trigger` | 演练（真实发信），`{summary?, includeKey?, force?}` |
| GET | `/emergency/events` | 事件列表，`?status=&limit=&offset=` |
| GET | `/emergency/events/:id` | 事件 + 投递明细 |
| POST | `/emergency/events/:id/ack` | 确认事件 |
| GET | `/emergency/contacts` | 联系人列表 + 生效收件人（是否收到 Key） |
| POST | `/emergency/contacts` | 新增联系人 |
| PATCH | `/emergency/contacts/:id` | 修改（PATCH 语义：只改传了的字段） |
| DELETE | `/emergency/contacts/:id` | 删除 |
| GET | `/emergency/contacts.csv` | 导出 CSV；`?template=1` 下载模板 |
| POST | `/emergency/contacts/import` | 导入：`{csv, mode: merge/replace, dryRun}`，也接受 `text/csv` 原始体 |

示例：

```bash
TOKEN=$(cat data/blank/admin-token.txt)
BASE=http://127.0.0.1:3334/admin/api

curl -s -H "x-admin-token: $TOKEN" $BASE/emergency | jq '.enabled,.configured,.network,.contacts.total'

curl -s -X PATCH -H "x-admin-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"mail.url":"https://api.resend.com/emails","mail.api_key":"re_xxx","mail.from":"gw@example.com"}' \
  $BASE/emergency

curl -s -X POST -H "x-admin-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"to":"ops@example.com"}' $BASE/emergency/test
```

---

## 6. CSV 格式

表头（中英文皆可）：

```csv
name,email,role,tenant_id,user_id,business_id,enabled,note
张运维,zhang@example.com,admin,,,,"true","平台负责人 / 值班 A"
李关键,li@example.com,key_user,t001,u001,b001,true,业务负责人
值班室,oncall@example.com,oncall,,,,true,7×24
```

规则：

* `email` 必填且格式正确；同一文件内邮箱不能重复；
* `role` 接受 `admin|key_user|oncall` 或 `管理员|关键用户|值班`；
* `enabled` 接受 `true/false/1/0/启用/停用`，留空视为启用；
* 支持引号包裹、字段内逗号/换行、CRLF、UTF-8 BOM（Excel 直接导出可用）；
* `merge`：按邮箱 upsert，未出现的联系人保留；`replace`：先清空再导入；
* `dryRun` 只返回差异报告，不落库；
* 单次最多 2000 行。

---

## 7. 集群与选主

### 7.1 联网判定

`probeNetwork()` 依次看：

1. DNS 能否解析邮件主机（`node:dns`）；
2. HTTP 邮件 API 是否返回任意响应（4xx 也算通，说明链路可达）；
3. 没有 HTTP 通道时，SMTP 端口 TCP 能否连上（`node:net`）。

### 7.2 发信权

```text
每个节点每 30~90s 写一次心跳：emergency_leases(name='node:<id>', network_ok=?)
dispatch 时：
  本机 online？── 否 ──> 存在 network_ok 的其它节点？
        │                        │ 是 → 事件 delegated(owner=peer)
        │                        └ 否 → 事件 network_unavailable + 503
        是
        ▼
  抢 emergency-dispatch 租约
        ├─ 抢到 → 投递 → 释放
        └─ 没抢到 → 事件 suppressed(leader-busy)，由持锁节点负责
```

选主的意义不是"高可用"，而是**避免四个节点同时发四封一模一样的告警**。租约很短（默认 120s），
发完即释放；崩溃节点留下的租约过期后自动可被接管。

### 7.3 委派事件的处理

能联网的节点在以下时机认领 `delegated` / `pending` 事件：

* 进程内自检每次 tick（`processPending` 未自动调用，需由看门狗触发）；
* 外部看门狗健康检查通过后调用 `emergency.processPending()`（`--once` 与常驻模式都会）。

---

## 8. 部署看门狗

### 8.1 systemd（推荐）

```ini
# /etc/systemd/system/smart-gate-emergency.service
[Unit]
Description=Smart Gate emergency watchdog
After=network-online.target smart-gate.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/smart-gate
Environment=SMART_GATE_PROFILE=blank
ExecStart=/opt/smart-gate/dist/node-runtime/node scripts/emergency-watch.mjs \
  --profile blank --gateway http://127.0.0.1:3334 --interval 30 --failures 3
Restart=always
RestartSec=10
User=smartgate

[Install]
WantedBy=multi-user.target
```

### 8.2 cron（最小部署）

```cron
* * * * * cd /opt/smart-gate && ./dist/node-runtime/node scripts/emergency-watch.mjs --profile blank --once >> /var/log/smart-gate-emergency.log 2>&1
```

> `--once` 退出码：`0` 健康或已投递，`1` 检测到不健康，`2` 参数/配置错误。
> 不要在 `--once` 上叠加监控系统的"非 0 即告警"，否则会与本通道重复告警。

### 8.3 参数

| 参数 | 说明 |
|---|---|
| `--gateway <url>` | 网关地址（默认取配置 `server.public_url`） |
| `--python-url <url>` | 额外探测 Python/依赖服务健康地址 |
| `--interval <秒>` | 常驻模式检查周期（默认 30） |
| `--failures <n>` | 连续失败几次才发信（默认 3） |
| `--once` | 只检查一次 |
| `--dry-run` | 只打印将发送的内容 |
| `--json` | JSON 输出（给采集系统） |

---

## 9. 安全

* **加密**：`enc:v1:<iv>:<tag>:<ct>`，AES-256-GCM，AAD=`ascend-smart-gateway/emergency/v1`；
  主密钥支持 env（推荐）或 0600 文件；解密失败只告警，不会崩服务。
* **脱敏**：接口返回 `bm-…7890` 掩码 + SHA-256 前 12 位指纹；日志不打印密钥与正文。
* **权限**：所有 `/admin/api/emergency*` 仅平台管理员；租户管理者 403。
* **CSV 注入**：邮箱、姓名都按不可信输入处理；邮件头禁止换行（`sanitizeAddress`）。
* **审计**：`emergency.dispatch` / `emergency.trigger` / `emergency.ack` / 联系人增删改 / CSV 导入导出全部写 `audit_logs`。
* **演练即真实发信**：邮件会带 Key（若策略开启），演练后请立即轮换。

---

## 10. 排障

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 保存报 `emergency_offline` | 本机无外网且集群无联网节点 | 检查出口/DNS；或临时关闭 `policy.require_network` |
| 测试邮件 401/403 | 邮件服务 API Key 错、认证头/scheme 不匹配 | 用 `mail.auth_header` / `mail.auth_scheme` 对齐厂商文档 |
| 测试邮件 429 | 供应商限流 | 调大 `mail.retries`、降低 `max_recipients`、检查冷却期 |
| 投递 `failed`，`error` 为空 | 通道未配置（HTTP+SMTP 都空） | 至少配置一条通道 |
| SMTP `AUTH` 被拒绝 | 中继不允许该账号 / 需要 587 STARTTLS | 改端口与 `smtp.starttls`，或清空账号用内网免认证中继 |
| 解密失败告警 | `SMART_GATE_EMERGENCY_SECRET` 变了或 key 文件丢失 | 重新录入密钥；恢复备份的主密钥 |
| 事件一直 `delegated` | 集群内没有联网节点，或看门狗没跑 | 在联网节点部署看门狗；确认 `emergency_leases` 心跳 |
| 事件 `suppressed` 且 `leader-busy` | 别的节点正在发信 | 正常行为；需要立即重发时 `force=true` |
| 页面看不到应急卡片 | 用了 `--profile perf` 或旧构建 | 重新构建/刷新；服务未初始化会提示 |
| 收不到邮件但状态 `sent` | 被收件方反垃圾策略拦截 | 检查 SPF/DKIM，换发件域，或让收件人加白名单 |

排障命令：

```bash
# 看事件与投递明细
curl -s -H "x-admin-token: $TOKEN" "$BASE/emergency/events?limit=20" | jq
curl -s -H "x-admin-token: $TOKEN" "$BASE/emergency/events/<eventId>" | jq '.deliveries'

# 看租约与心跳
sqlite3 data/blank/gateway.db "select * from emergency_leases;"

# 看最近审计
sqlite3 data/blank/gateway.db "select created_at,action,target_id from audit_logs where action like 'emergency%' order by id desc limit 20;"
```

---

## 11. 测试与验收

自动化：`tests/emergency.test.mjs`（20 项）覆盖加密、CSV、HTTP/SMTP 投递、冷却、选主、离线降级、
管理端鉴权与 CRUD、健康判定。全量 `npm test` 237 项。

手工验收清单：

1. 在页面录入邮件 API、发件人、裸金属 Key，保存；
2. 点「检测联网」→ 显示可达与延迟；
3. 点「发送测试告警」→ 收件箱收到测试信（**不含**真实 Key）；
4. 点「演练」→ 收到带 Key 的邮件 → 页面点「确认」；
5. 停掉网关进程 → 看门狗 `--once` 返回 1 并发出告警；
6. 恢复网关 → 收到"已恢复"通知（`notify_recovery=true` 时）；
7. 换一台不能出网的节点试保存 → 有联网节点时应通过并委派。
