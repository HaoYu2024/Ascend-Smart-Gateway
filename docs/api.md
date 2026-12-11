# API 参考（V0.1）

- 网关默认地址：`http://127.0.0.1:8080`
- 所有请求体为 JSON；响应为 JSON，流式接口为 `text/event-stream`
- 客户端接口前缀 `/v1`，管理接口前缀 `/admin/api`（可由 `server.admin_path` 修改）

---

## 1. 鉴权

### 1.1 客户端（业务系统）

支持三种携带方式，任选其一：

| 方式 | 示例 | 适用 |
|---|---|---|
| `Authorization: Bearer <key>` | OpenAI SDK / curl | 推荐 |
| `x-api-key: <key>` | Anthropic SDK | 必需 |
| `x-smart-gate-key: <key>` | 自定义代理 | 备用 |

Key 有四种作用域，格式可直接区分：

| 作用域 | 格式 | 能做什么 | 签发条件 |
|---|---|---|---|
| 项目密钥 `project` | `t001-u003-b007-<secret>` | 代表绑定的一个业务调用；只能访问本租户或公共模型 | 默认，管理员可签发 |
| 租户超级密钥 `tenant` | `sg:tenant:<secret>` | 代表**本租户任意业务**调用；可访问本租户或公共模型 | 租户开启「允许超级密钥」 |
| 平台全局密钥 `global` | `sg:global:<secret>` | **所有租户、所有模型、所有受控服务** | 用户开启「允许全局密钥」 |
| 自助邀请码 `invite` | `sg:invite:<secret>` | 仅用于在 `/apply/` 换取项目密钥；**24 小时有效、一次性** | 业务开启「允许自助申请」 |

调用时可用 `x-smart-gate-business: <business_id>` 指定归属业务：

* 项目密钥只能填自己，否则 `403 scope_denied`；
* 租户密钥只能填本租户的业务；
* 全局密钥可填任意租户的业务（归属随之切换）。

未通过鉴权的响应（OpenAI 风格）：

```json
{"error":{"message":"缺少 API Key","type":"authentication_error","param":null,"code":"missing_credentials"}}
```

Anthropic 风格（`/v1/messages`）：

```json
{"type":"error","error":{"type":"authentication_error","message":"API Key 无效"},"code":"invalid_api_key"}
```

错误码：`missing_credentials`、`invalid_api_key`、`key_revoked`、`key_expired`、`tenant_disabled`、`user_disabled`、`business_disabled`、`scope_denied`（作用域/归属越权）。

### 1.2 管理端

```http
x-admin-token: <token>
```

令牌来源优先级：环境变量 `SMART_GATE_ADMIN_TOKEN` → 配置文件 `security.admin_token` → `data/<profile>/admin-token.txt`（首次启动自动生成）。

---

## 2. 客户端 API

### 2.1 `POST /v1/chat/completions`

OpenAI Chat Completions 兼容。请求中的 `model` 可以是**逻辑模型 ID 或别名**。

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen-general",
    "messages": [
      {"role": "system", "content": "你是园区助手"},
      {"role": "user", "content": "今天有几场会议？"}
    ],
    "max_tokens": 512,
    "stream": true,
    "stream_options": {"include_usage": true}
  }'
```

行为说明：

* `temperature` / `top_p` / `stop` / `tools` / `tool_choice` / 多模态 `image_url` 会按端点协议透传或转换。
* 请求 OpenAI 端点时，网关会在内部追加 `stream_options.include_usage` 以获得权威 usage；若客户端未申请，usage-only chunk **不会**转发给客户端。
* 响应中的 `model` 始终回写为**对外逻辑模型 ID**。
* 响应头：`x-request-id`、`x-smart-gate-model`、`x-smart-gate-endpoint`、`x-smart-gate-usage-source`。

### 2.2 `POST /v1/messages`

Anthropic Messages 兼容。必需头：`anthropic-version`（缺省按 `2023-06-01`）。

```bash
curl http://127.0.0.1:8080/v1/messages \
  -H "x-api-key: $KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen-general",
    "max_tokens": 512,
    "stream": true,
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

* 支持 `system`、`tools`、`tool_use` / `tool_result`、图片（base64 / URL）、`stop_sequences`、`metadata.user_id`。
* 流式事件按 Anthropic 规范生成：`message_start` → `content_block_start` → `content_block_delta` → `content_block_stop` → `message_delta`（含 `usage.output_tokens`）→ `message_stop`。
* 直通 Anthropic 端点时保留原始事件。

### 2.3 `GET /v1/models`

返回已启用的逻辑模型。

```bash
curl http://127.0.0.1:8080/v1/models -H "Authorization: Bearer $KEY"
```

OpenAI 形状（使用 `Authorization`）：

```json
{"object":"list","data":[{"id":"qwen-general","object":"model","created":1796893354,"owned_by":"opencode-zen"}]}
```

Anthropic 形状（使用 `x-api-key` 且无 `Authorization`）：

```json
{"data":[{"type":"model","id":"qwen-general","display_name":"通用对话主力模型","created_at":"2026-12-10T09:24:19Z"}],"has_more":false,"first_id":"qwen-general","last_id":"qwen-general"}
```

### 2.4 `POST /v1/embeddings`

```bash
curl http://127.0.0.1:8080/v1/embeddings \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"embedding","input":["文本一","文本二"]}'
```

仅支持 OpenAI 协议端点；对 Anthropic 端点返回 `400 unsupported_feature`。

### 2.5 `POST /v1/responses`

OpenAI Responses API 直通（P1）。仅支持 OpenAI 协议端点，跨协议转换未实现（返回 400）。
非流式与流式均透传，usage 从 `response.usage` 采集。

### 2.6 `POST /v1/messages/count_tokens`

本地估算，返回 Anthropic 形状：

```json
{"input_tokens": 19}
```

响应头 `x-smart-gate-estimate: true`、`x-smart-gate-note: local-estimate` 明确标记为估算值。

### 2.7 `ANY /proxy/{service}/{path}`

受控通用 HTTP 转发。服务必须在管理端注册（`services` 表），并配置 `allow_paths` 白名单。

```bash
curl http://127.0.0.1:8080/proxy/risk-service/models \
  -H "Authorization: Bearer $KEY"
```

* 路径不匹配白名单 → `403 path_not_allowed`
* 未注册服务 → `404 service_not_found`
* 网关注入服务级 `Authorization` 头，客户端无法指定后端地址

### 2.8 `POST /v1/keys/apply`（项目自助申请）

申请人凭邀请码换取**项目密钥**，不需要管理员登录。网关不承担用户登录，邀请码本身就是一次性凭据。

```bash
curl http://127.0.0.1:8080/v1/keys/apply \
  -H "Content-Type: application/json" \
  -d '{"invitation":"sg:invite:..."}'
```

成功响应（201，明文只返回一次）：

```json
{
  "ok": true,
  "apiKey": "t001-u003-b007-<43 字符>",
  "maskedKey": "t001-u003-b007-abcd…yz",
  "scope": "project",
  "tenantId": "t001",
  "businessId": "b007",
  "expiresAt": null,
  "warning": "明文密钥仅显示一次，请立即保存；邀请码已作废。"
}
```

* 邀请码 24 小时过期，兑换后立即吊销，重复使用返回 `403 invalid_invitation`；
* 按来源 IP 限流（10 次/分钟），防止枚举；
* 浏览器入口：`/apply/`（公开页面，与 `admin` 分离）。

### 2.9 客户端时延上报（可选）

客户端（SDK / 探针 / 反向代理）可以把自己测到的网络时延随请求上报，网关会与自采指标分开存储：

| 请求头 | 含义 |
|---|---|
| `x-timing-dns-ms` | DNS 解析耗时 |
| `x-timing-connect-ms` | TCP（含 TLS）建连耗时 |
| `x-timing-ttfb-ms` | 首字节耗时 |
| `x-timing-total-ms` | 客户端侧总耗时 |
| `x-timing-speed-bps` | 平均下载速率 |
| `x-request-timings` | 紧凑写法：`dns=3;connect=12;ttfb=880;total=1560;speed=20480` |

落库字段为 `client_*` 且 `timing_source=header`；数值会裁剪到合理区间，异常值记 null。
**SLA 判定只使用网关自采指标**，客户端上报仅作参考。

### 2.10 状态码

| 状态码 | 场景 | 错误码示例 |
|---|---|---|
| 200 | 成功 | — |
| 400 | 请求非法 / 跨协议不支持 | `invalid_json`、`unsupported_feature` |
| 401 | 鉴权失败 | `invalid_api_key`、`missing_credentials` |
| 403 | 模型停用 / 路径不允许 | `model_disabled`、`path_not_allowed` |
| 404 | 模型/服务不存在 | `model_not_found`、`service_not_found` |
| 409 | 写入冲突（重复 ID / 仍有密钥 / 别名被占用） | `already_exists`、`identity_has_keys`、`alias_conflict` |
| 413 | 请求体过大 | `payload_too_large` |
| 429 | 触发限流 | `rate_limit_exceeded` |
| 499 | 客户端主动断开 | `client_closed` |
| 501 | 未实现（Batch） | `not_implemented` |
| 502 | 上游错误 | `upstream_error`、`upstream_protocol_error` |
| 503 | 无可用端点 | `no_endpoint_available` |
| 504 | 上游超时 | `upstream_timeout` |

---

## 3. 管理 API

所有接口返回 JSON。写操作会写入 `audit_logs`。

**写入语义（V0.14 起）**：`POST` 只负责创建，ID 已存在返回 `409 already_exists`，**不会覆盖**已有记录；修改请用 `PATCH /admin/api/{资源}/{id}`，只改传入的字段。ID 必须通过服务端字符集校验：租户/用户/业务为字母数字与 `.` `_`（不含 `-`，否则三段式密钥无法解析），模型/端点/服务/服务器额外允许 `:` `-`，否则返回 `400 invalid_id`。名称、备注等自由文本会去除控制字符并限长（名称 120、备注/描述 2000），超限返回 `400`。

### 3.1 会话与总览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/api/whoami` | 校验令牌，返回 profile、版本、管理路径 |
| GET | `/admin/api/overview?window=24h` | KPI、趋势、业务/模型分布、模型状态、SLA、数据来源 |
| GET | `/admin/api/usage?window=7d&group_by=business` | 分组用量（business/model/tenant/user） |
| GET | `/admin/api/requests?limit=50&offset=0` | 请求流水（支持过滤与分页） |
| GET | `/admin/api/requests/{requestId}` | 单条流水详情 |
| GET | `/admin/api/export?kind=usage\|requests&format=csv\|json&window=7d` | 导出 |

`overview` 返回结构（节选）：

```json
{
  "profile": "local",
  "window": {"from": "...", "to": "...", "label": "24h", "bucket": "hour"},
  "kpis": {
    "requests": 1514, "successRate": 0.9861,
    "totalTokens": 1820344, "inputTokens": 1200000, "outputTokens": 620344,
    "cachedTokens": 210000, "costUsd": 0.42,
    "avgTtftMs": 1420.5, "p95TtftMs": 2305, "avgTpotMs": 28.4, "p95TpotMs": 61.2,
    "throughputTps": 21.07
  },
  "series": [{"bucket": "2026-12-10T08:00:00Z", "requests": 61, "inputTokens": 42000, "outputTokens": 18000, "avgTtftMs": 1380}],
  "breakdowns": {"businesses": [], "models": []},
  "models": [{"id": "qwen-general", "health": "healthy", "requests": 320, "successRate": 0.99, "p95TtftMs": 1420}],
  "sla": [{"name": "全局默认 SLA", "status": "met", "checks": []}],
  "dataSource": {"live": 22, "seed": 19995},
  "counts": {"tenants": 3, "users": 7, "businesses": 6, "keys": 6, "models": 6, "endpoints": 7, "logs": 20017}
}
```

`window` 支持 `30m` / `6h` / `24h` / `7d` / `14d` 或 ISO 时间点。

### 3.2 模型与端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/api/models` | 模型列表（含端点、健康状态）与受控转发服务 |
| POST | `/admin/api/models` | 新建/更新模型（可同时创建端点） |
| PATCH | `/admin/api/models/{id}` | 更新模型 |
| DELETE | `/admin/api/models/{id}` | 删除模型（级联删除端点） |
| POST | `/admin/api/models/{id}/test` | 探测该模型所有端点连通性 |
| POST | `/admin/api/endpoints` | 新增/更新端点 |
| PATCH | `/admin/api/endpoints/{id}` | 更新端点（`clearApiKey: true` 清空密钥） |
| DELETE | `/admin/api/endpoints/{id}` | 删除端点 |

创建模型示例（空白版初始化常用）：

```bash
curl -X POST http://127.0.0.1:8080/admin/api/models \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{
    "id": "qwen-general",
    "tenant_id": "t001",
    "backend_model": "Qwen-27B",
    "protocol": "openai",
    "engine": "vllm-ascend",
    "hardware": "ascend-910b",
    "description": "通用对话主力模型",
    "aliases": ["qwen"],
    "endpoints": [{
      "id": "ep-qwen-a",
      "base_url": "http://10.0.0.11:8000/v1",
      "protocol": "openai",
      "api_key": "sk-internal",
      "weight": 100,
      "metrics_endpoint": "http://10.0.0.11:8000/metrics"
    }]
  }'
```

### 3.3 租户 / 用户 / 业务 / 密钥

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/api/tenants` | 租户列表（含用户/业务/密钥数量） |
| POST | `/admin/api/tenants` | 新建/更新租户 |
| GET | `/admin/api/users?tenant_id=` | 用户列表 |
| POST | `/admin/api/users` | 新建/更新用户 |
| GET | `/admin/api/businesses?tenant_id=` | 业务列表 |
| POST | `/admin/api/businesses` | 新建/更新业务 |
| GET | `/admin/api/keys` | 密钥清单：归属名称 + 窗口用量 + 汇总（见下） |
| POST | `/admin/api/keys` | 签发密钥，**一次性返回明文**；`scope` 可为 `project/tenant/global/invite`；有效期用 `validForDays` / `expiresOn`（见 3.3.2） |
| GET | `/admin/api/keys/{id}` | 单个密钥的元数据（脱敏） |
| POST | `/admin/api/keys/import` | 管理令牌鉴权，JSON 对象的 `csv` 字段为 UTF-8 CSV 文本，每批最多 100 条、64 KiB |
| GET | `/admin/api/keys/{id}/usage?window=7d&bucket=day` | 单密钥用量：窗口/累计、趋势、模型/状态/端点分布、最近流水 |
| POST | `/admin/api/keys/{id}/pause` | 暂停（可恢复）；body 可选 `{"reason":"计费对账"}` |
| POST | `/admin/api/keys/{id}/resume` | 恢复已暂停的密钥 |
| POST | `/admin/api/keys/{id}/revoke` | 吊销（不可恢复） |
| DELETE | `/admin/api/keys/{id}` | 删除（默认软删除：失效 + 从列表隐藏，保留流水） |
| DELETE | `/admin/api/keys/{id}?purge=1` | 物理删除；仅允许从未产生流水的密钥，否则 409 `key_has_traffic` |
| PATCH | `/admin/api/key-policy` | 开启/关闭某类密钥的签发资格 |

`GET /admin/api/keys` 支持的过滤参数：`tenant_id`、`user_id`、`business_id`、`status`（`active/paused/revoked/expired/deleted`）、`scope`、`q`（掩码/标签/租户/用户/业务模糊搜索）、`include_deleted=1`、`window`。

```json
{
  "window": {"from": "...", "to": "...", "label": "7d", "bucket": "day"},
  "summary": {
    "total": 6, "active": 5, "paused": 1, "revoked": 0, "deleted": 0,
    "expired": 0, "expiringSoon": 0, "platformTotal": 6,
    "requests": 11872, "successes": 11760, "failures": 98,
    "inputTokens": 15000000, "outputTokens": 3586810, "totalTokens": 18586810,
    "successRate": 0.9905, "lastSeenAt": "2026-12-11T08:28:33Z"
  },
  "clock": {"offsetMinutes": 0, "today": "2026-12-11", "now": "2026-12-11T08:28:40Z"},
  "scope": {"tenantId": null, "tenantManager": false},
  "total": 6,
  "keys": [
    {
      "id": "key_4f8aa689a57d", "scope": "project",
      "tenantId": "t001", "tenantName": "智慧园区运营中心",
      "userId": "u003", "userName": "智能体平台服务账号",
      "businessId": "b007", "businessName": "园区智能体助手",
      "label": "生产密钥", "maskedKey": "t001-u003-b007-d2BW…gM",
      "status": "active", "expired": false,
      "expiresOn": "2026-12-18", "remainingDays": 7,
      "expiresAt": null, "createdAt": "...", "pausedAt": null, "pauseReason": null,
      "revokedAt": null, "deletedAt": null,
      "requestCount": 0, "lastUsedAt": null,
      "usage": {"requests": 574, "successes": 572, "failures": 0, "cancelled": 2,
                 "successRate": 0.9965, "inputTokens": 833700, "outputTokens": 188230,
                 "cachedTokens": 51300, "totalTokens": 1021818,
                 "lastSeenAt": "2026-12-11T08:28:28Z", "avgLatencyMs": 10845.2},
      "usageWindow": {"from": "...", "to": "...", "label": "24h"}
    }
  ]
}
```

密钥生命周期与鉴权语义：

| 状态 | 含义 | 客户端调用 |
|---|---|---|
| `active` | 正常可用；未过期 | 通过 |
| `paused` | 被暂停，可恢复 | `401 key_paused` |
| `revoked` | 已吊销，不可恢复 | `401 key_revoked` |
| `deleted` | 已删除（软删除） | `401 key_revoked` |
| expired | 网关当天 &gt; `expiresOn`，或 `expiresAt` 已过 | `401 key_expired` |

### 3.3.2 临时密钥：有效期字段

签发时三选一（优先级：`expiresOn` &gt; `validForDays` &gt; `expiresAt`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `validForDays` | 1–3650 的整数 | 网关当天 + N 天，写为 `expiresOn`；UI 的 1/7/30/180/365 天预设用它 |
| `expiresOn` | `YYYY-MM-DD` | 自定义有效日期；不能早于网关当天 |
| `expiresAt` | ISO-8601 | 兼容旧调用方，同时记录日期；鉴权仍以精确时间优先 |

```bash
# 7 天临时密钥
curl -X POST http://127.0.0.1:8080/admin/api/keys \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{"scope":"project","tenant_id":"t001","user_id":"u003","business_id":"b007","label":"试用","validForDays":7}'

# 自定义有效日期
curl -X POST http://127.0.0.1:8080/admin/api/keys \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{"scope":"project","tenant_id":"t001","user_id":"u003","business_id":"b007","expiresOn":"2027-01-31"}'
```

规则（刻意保持简单）：

* 数据库只存 **有效日期** `api_keys.expires_on`；鉴权只比较 **网关当天 &gt; 有效日期**；
* 到期日当天仍可用，次日 00:00（Asia/Shanghai）起返回 `401 key_expired`，错误信息会带上有效日期；
* 自助邀请码（`scope=invite`）不受该字段影响，仍按精确 24 小时一次性；
* 不传有效期 = 永久有效（`expiresOn=null`，展示为「永久有效」）。

### 3.3.3 时钟偏差修正（设置 → 时钟与有效期）

服务器时钟可能与"当天"有偏差，离线局点也无法校时，因此提供运行时可调的修正值（持久化在 `settings` 表）：

```bash
# 查看
curl http://127.0.0.1:8080/admin/api/settings -H "x-admin-token: $ADMIN"
# {"settings":{...},"clock":{"offsetMinutes":90,"today":"2026-12-11","now":"..."},...}

# 设置偏差（分钟，可负，范围 ±527040 即 ±366 天）
curl -X PATCH http://127.0.0.1:8080/admin/api/settings \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{"clock.offset_minutes":90}'
```

`GET /admin/api/whoami`、`GET /admin/api/keys`、`GET /admin/api/keys/{id}/usage` 都会返回同一个 `clock` 对象，看板据此展示「网关当天」。保存后立即生效（进程内缓存同步失效），无需重启；偏差只影响有效期判断与展示，不改写流水时间戳。

暂停/恢复/删除都会写 `audit_logs`（`key.pause` / `key.resume` / `key.delete`），Actor 记录为平台管理员或租户管理者名称。

```bash
# 暂停
curl -X POST http://127.0.0.1:8080/admin/api/keys/key_4f8aa689a57d/pause \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{"reason":"计费对账中"}'

# 恢复
curl -X POST http://127.0.0.1:8080/admin/api/keys/key_4f8aa689a57d/resume -H "x-admin-token: $ADMIN"

# 删除（软删除）
curl -X DELETE http://127.0.0.1:8080/admin/api/keys/key_4f8aa689a57d -H "x-admin-token: $ADMIN"
```

### 3.3.1 租户管理者令牌（租户作用域）

配置租户管理者令牌后，该令牌可登录同一看板，但只看到本租户的密钥页：

```yaml
# config/gateway.blank.yaml
security:
  tenant_admin_tokens:
    - tenant_id: t001
      token: ${SMART_GATE_TENANT_T001_TOKEN}
      name: 园区运维
```

也可用环境变量：`SMART_GATE_TENANT_ADMIN_TOKENS="t001:<token>,t002:<token>"`。

权限边界：

| 能力 | 平台管理员 | 租户管理者 |
|---|---|---|
| `GET /admin/api/keys` | 全部租户 | 仅本租户（服务端强制） |
| `POST /admin/api/keys/{id}/pause\|resume\|revoke`、`DELETE` | 任意 | 仅本租户密钥，跨租户 403 `admin_scope_denied` |
| 签发密钥 | 四种 scope | 仅 `project` / `invite` |
| 租户/用户/业务只读、密钥用量 | ✅ | ✅（仅本租户） |
| 模型、SLA、设置、审计等平台接口 | ✅ | ❌ 403 `admin_scope_denied` |

`GET /admin/api/whoami` 会返回 `role`（`admin` / `tenant_admin`）、`scope`（`platform` / `tenant`）、`tenantId`、`tenantName`、`canManageAllTenants`，看板据此裁剪导航。

`PATCH /admin/api/key-policy` 的 `kind` 与含义：

| kind | id | 开启后允许 | 关闭时 |
|---|---|---|---|
| `tenant` | 租户 ID | 该租户签发租户超级密钥 | 立即吊销该租户所有 tenant 密钥 |
| `user` | 用户 ID | 该用户签发平台全局密钥 | 立即吊销该用户所有 global 密钥 |
| `business` | 业务 ID | 该业务允许自助申请（邀请码） | 立即吊销该业务未使用的邀请码 |

```bash
# 允许 t001 持有超级密钥
curl -X PATCH http://127.0.0.1:8080/admin/api/key-policy \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{"kind":"tenant","id":"t001","enabled":true}'
```

签发密钥：

```bash
curl -X POST http://127.0.0.1:8080/admin/api/keys \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{"scope":"project","tenant_id":"t001","user_id":"u003","business_id":"b007","label":"智能体生产密钥"}'
```

响应：

```json
{
  "id": "key_ab12cd34ef56",
  "scope": "project",
  "maskedKey": "t001-u003-b007-abcd…yz",
  "apiKey": "t001-u003-b007-<43 字符>",
  "plaintext": "t001-u003-b007-<43 字符>",
  "warning": "明文密钥仅在此响应中出现一次，请立即保存"
}
```

`scope=invite` 时额外返回 `applyUrl`（默认 `<public_url>/apply/`）与 `expiresAt`。

### 3.4 SLA

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/api/sla?window=24h` | 策略列表 + 当前窗口达标评估 |
| POST | `/admin/api/sla` | 新建/更新策略 |
| DELETE | `/admin/api/sla/{id}` | 删除策略 |

```bash
curl -X POST http://127.0.0.1:8080/admin/api/sla \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{"scope_type":"business","scope_id":"b001","name":"交易风险判断 · 低时延",
       "target_success_rate":0.995,"target_ttft_p95_ms":600}'
```

评估状态：`met` / `breached` / `no_data`。

### 3.5 系统状态与设置

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/api/status` | 运行时、存储、端点健康、监控接入、初始化清单 |
| GET | `/admin/api/audit?limit=100` | 审计日志 |
| GET | `/admin/api/settings` | 生效配置、设置项与 `clock`（网关日期/偏差） |
| PATCH | `/admin/api/settings` | 更新白名单设置项；支持 `clock.offset_minutes`（时钟偏差，分钟） |
| GET | `/admin/api/onboarding` | 初始化清单 |
| POST | `/admin/api/scrape` | 手动触发 L2/L1 采集 |

---

### 3.6 服务器与体验

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/api/servers` | 服务器列表（裸金属 / 虚拟机 / K8s / 云） |
| POST | `/admin/api/servers` | 登记服务器（ID 重复返回 409） |
| PATCH | `/admin/api/servers/{id}` | 更新服务器字段 |
| DELETE | `/admin/api/servers/{id}` | 删除服务器（相关端点变为未归属） |
| GET | `/admin/api/experience` | 按维度返回体验分位与引擎快照 |

`POST /admin/api/servers`：

```bash
curl -X POST http://127.0.0.1:3333/admin/api/servers \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{"id":"srv-910b-01","name":"裸金属 910B-01","kind":"baremetal",
       "host":"10.0.0.11","region":"华东-1","npu_model":"Ascend 910B","npu_count":8}'
```

端点在创建/更新时可带 `server_id`、`deployment_mode`（`baremetal|loadbalancer|k8s|cloud|unknown`）、`lb_vip`。

`GET /admin/api/experience`：

```
?window=24h
&group_by=server|tenant|user|model|business|deployment
&source=raw|aggregate          # 默认 ≤7d 用 raw
&tenant_id=&user_id=&business_id=&model_id=
&limit=50
```

响应（节选）：

```json
{
  "window": {"from": "...", "to": "...", "label": "24h"},
  "groupBy": "server",
  "source": "raw",
  "rows": [{
    "key": "srv-910b-01",
    "name": "裸金属 910B-01",
    "requests": 953,
    "successes": 945,
    "successRate": 0.9916,
    "ttft": {"p50": 1634, "p95": 2464},
    "ttfb": {"p50": 1500, "p95": 2278},
    "itl":  {"p50": 30, "p95": 43.2},
    "e2e":  {"p50": 5000, "p95": 18677},
    "clientTtfb": {"p95": 2622},
    "engine": {"kvCachePct": 81, "waiting": 1, "running": 5, "ttftP95Ms": 2400}
  }],
  "servers": [{"id": "srv-910b-01", "kind": "baremetal", "host": "10.0.0.11"}]
}
```

`engine` 来自 `/metrics` 归一化快照（TTFT/ITL 直方图、排队、KV Cache），未接入时为 `null`。

---

### 3.7 应急密钥（Break-glass）

全部接口仅平台管理员可用（租户管理者 403）。详细设计见 [emergency.md](emergency.md)。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/api/emergency` | 状态：配置、联网、集群、联系人、事件、自检；`?probe=1` 顺带探测 |
| PATCH | `/admin/api/emergency` | 更新通道 / 策略 / 密钥（白名单字段，密钥类只写不读） |
| POST | `/admin/api/emergency/probe` | 联网探测并写节点心跳 |
| POST | `/admin/api/emergency/test` | 测试告警，`{to?, deliverKey?}`（默认不含真实密钥） |
| POST | `/admin/api/emergency/trigger` | 演练：真实发信，`{summary?, includeKey?, force?}` |
| GET | `/admin/api/emergency/events?status=&limit=&offset=` | 事件列表 |
| GET | `/admin/api/emergency/events/{id}` | 事件 + 每跳投递明细 |
| POST | `/admin/api/emergency/events/{id}/ack` | 确认事件 |
| GET/POST | `/admin/api/emergency/contacts` | 联系人列表 / 新增 |
| PATCH/DELETE | `/admin/api/emergency/contacts/{id}` | 修改 / 删除 |
| GET | `/admin/api/emergency/contacts.csv` | 导出 CSV（`?template=1` 下载模板） |
| POST | `/admin/api/emergency/contacts/import` | 导入 CSV：`{csv, mode: "merge"\|"replace", dryRun}` |

`PATCH /admin/api/emergency` 可写字段（`.env` 中已设置的项不会被覆盖）：

```text
enabled
mail.url | mail.provider | mail.from | mail.from_name | mail.auth_header | mail.auth_scheme
mail.api_key | mail.timeout_ms | mail.retries | mail.template | mail.subject_prefix
smtp.host | smtp.port | smtp.secure | smtp.starttls | smtp.user | smtp.pass | smtp.from
baremetal.label | baremetal.key
policy.cooldown_minutes | policy.require_network | policy.include_key
policy.unhealthy_failures | policy.error_rate_threshold | policy.min_samples
policy.notify_recovery | policy.probe_url | policy.include_admin_users
```

示例：

```bash
# 导入联系人（先预览）
curl -X POST http://127.0.0.1:3334/admin/api/emergency/contacts/import \
  -H "x-admin-token: $ADMIN" -H "Content-Type: application/json" \
  -d '{"csv":"name,email,role\n张运维,zhang@example.com,admin\n","mode":"merge","dryRun":true}'
```

事件状态：`pending` / `delegated` / `sending` / `sent` / `partial` / `failed` / `suppressed` / `network_unavailable` / `acked`。
无外网且集群内无人能联网时返回 `503 emergency_offline`，事件仍会落库。

---

### 3.8 调测沙盒（V0.14）

完整设计与扩展方式见 [debug.md](debug.md) · 页面入口 `#/debug` · CLI `node scripts/debug.mjs`。

鉴权与其它管理接口不同：平台管理员令牌、租户管理者令牌、**被授权调测的 API Key** 都可以进来，
能力范围按 actor 收窄（租户身份只能模拟本租户）。`debug.enabled=false` 时全部 503 `debug_disabled`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/api/debug/catalog` | 场景声明（含参数表）+ 可模拟身份 + 模型/端点/服务 + 限额 + 7 天统计 |
| POST | `/admin/api/debug/run` | 执行一次调测（JSON） |
| POST | `/admin/api/debug/run/stream` | 同上，SSE：`start` / `stage` / `delta` / `first-token` / `note` / `result` / `error` / `done` |
| GET | `/admin/api/debug/runs?scenario=&status=&limit=&offset=` | 调测历史（租户身份只看本租户） |
| GET | `/admin/api/debug/runs/{id}` | 历史详情：入参、结果、轨迹、性能 |
| DELETE | `/admin/api/debug/runs/{id}` | 删除单条 |
| DELETE | `/admin/api/debug/runs?scenario=` | 清空（仅平台管理员） |
| GET | `/admin/api/debug/stats` | 近 7 天运行数 / 成功率 / 平均 TTFT / 按场景分布 |
| GET | `/admin/api/debug/authorizations` | 调测授权清单 |
| POST | `/admin/api/debug/authorizations` | 授权 / 取消：`{ keyId, enabled }` |

`POST /run` 请求体：

```json
{
  "scenarioId": "chat",
  "identity": { "tenantId": "t001", "userId": "u003", "businessId": "b007" },
  "modelId": "qwen-general",
  "endpointId": "ep-qwen-general-openai",
  "params": { "prompt": "你好", "stream": false, "maxTokens": 64 },
  "stream": true
}
```

约定：

* `identity` 省略时取当前 actor 的默认身份（平台管理员取第一个可用租户）；
* `identity.strict=false` 仅平台管理员可用：允许模拟尚未入库的身份，用于验证路由；
* 参数/身份/模型错误返回 4xx；**场景执行失败返回 200 + `run.status="error"`**（失败本身是观察对象）；
* `result.raw.request.headers` 中的凭据已脱敏，不回显上游密钥。

```bash
# 一次调测（非流式）
curl -s -X POST http://127.0.0.1:3333/admin/api/debug/run \
  -H "x-admin-token: $ADMIN" -H 'Content-Type: application/json' \
  -d '{"scenarioId":"chat","modelId":"qwen-general","params":{"prompt":"你好","stream":false}}' \
  | jq '{status: .run.status, ttft: .result.perf.ttftMs, content: .result.output.content}'

# 授权某个 API Key 使用调测
curl -s -X POST http://127.0.0.1:3333/admin/api/debug/authorizations \
  -H "x-admin-token: $ADMIN" -H 'Content-Type: application/json' \
  -d '{"keyId":"key_ab12cd","enabled":true}'
```

内置场景：`chat`、`protocol-convert`、`route-preview`、`batch`、`endpoint-probe`、`service-probe`。

---

## 4. 运维接口

| 路径 | 说明 |
|---|---|
| `GET /healthz` | 存活检查（进程级） |
| `GET /readyz` | 就绪检查（数据库可读、模型/端点计数） |
| `GET /metrics` | 网关自身 Prometheus 指标 |
| `GET /admin/` | 管理看板（静态 SPA） |

`/metrics` 暴露：`smart_gate_up`、`smart_gate_requests_total{path,status}`、`smart_gate_models_configured`、`smart_gate_requests_logged`。

---

## 5. 错误响应格式

OpenAI 风格：

```json
{"error":{"message":"上游 ep-xxx 返回 400: ...","type":"invalid_request_error","param":null,"code":"upstream_error"}}
```

Anthropic 风格：

```json
{"type":"error","error":{"type":"invalid_request_error","message":"..."},"code":"unsupported_feature"}
```

内部错误不会泄露堆栈；上游原始错误信息会截断后返回，便于定位。

---

## 6. 数据源与细颗粒度体验（V0.13.1）

### 6.1 数据源

| 接口 | 说明 |
|---|---|
| `GET /admin/api/data/sources` | 已配置的数据源清单（`defaultId` + `sources[]`） |
| `GET /admin/api/data/sources?probe=1` | 同时探测每个数据源的可用性与延迟 |
| `GET|POST /admin/api/data/sources/:id/probe` | 单独探测一个数据源 |
| `GET /admin/api/data/options?source=<id>` | 筛选下拉框候选值（租户/用户/业务/模型/服务/服务器） |

所有分析接口（`/overview`、`/usage`、`/requests`、`/experience`、`/experience/detail`）都接受：

| 参数 | 说明 |
|---|---|
| `source` | 数据源 ID；缺省用 `default_data_source`。取值 `raw` / `aggregate` 时按旧语义解释为体验取数方式 |
| `from` + `to` | 显式 ISO 时间窗口，优先级高于 `window`（远端取数靠它消除时钟偏差） |
| `tenant_id` / `user_id` / `business_id` / `model_id` / `service_id` / `server_id` / `endpoint_id` | 任意组合过滤，留空不过滤 |

响应新增两个字段：

```json
{
  "dataState": "ok | empty | unavailable",
  "dataSourceInfo": {
    "id": "core", "type": "remote", "label": "核心局点",
    "degraded": false, "stale": false, "available": true,
    "latencyMs": 28, "reason": null, "scannedAt": "2026-12-11T09:01:36Z"
  }
}
```

* `dataState=unavailable` 时 HTTP 仍是 **200**（用状态字段表达降级），`dataSourceInfo.reason` 是可读原因；
* `stale=true` 表示远端此刻失败，返回的是缓存快照；
* 数据源 ID 不存在 → **400** `unknown_data_source`（这是调用方参数错误，不是降级）。

### 6.2 体验细颗粒度

```
GET /admin/api/experience/detail
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `window` | `24h` | 时间窗口；也可用 `from`/`to` |
| `bucket` | 自动 | `hour` / `day` |
| `dimensions` | `model,service,server,business` | 逗号分隔，支持 `tenant`/`user`/`deployment`/`endpoint` |
| `limit` | `20` | 每个维度的 Top N（≤100） |
| 过滤参数 | — | 同 6.1 |

返回：

```json
{
  "window": {"from":"...","to":"...","label":"24h","bucket":"hour"},
  "summary": {
    "requests":544,"successes":543,"failures":1,"successRate":0.9982,
    "ttft":{"p50":1650,"p95":2331,"min":69,"max":2927,"n":544},
    "itl":{"p50":29,"p95":42.59,"n":506},
    "e2e":{"p50":9865,"p95":16324,"n":544},
    "ttfb":{"p95":2100,"n":544},
    "clientTtfb":{"p95":2118.01,"n":173}
  },
  "series":[{"bucket":"2026-12-10T09:00:00Z","requests":39,"ttft":{"p95":2267,"n":39}}],
  "breakdowns":{"model":[...],"service":[...],"server":[...],"business":[...],"user":[...]},
  "coverage":{"ttft":544,"ttfb":544,"itl":506,"e2e":544,"clientTtfb":173},
  "partial":false,
  "notes":[],
  "options":{"users":[{"id":"u003","name":"智能体平台服务账号"}],"models":[]},
  "dataState":"ok"
}
```

**缺失数据的语义**：`dataState` 只表达「能不能拿到」；单个指标没有样本用 `coverage.<指标>=0` 与 `summary.<指标>.n=0` 表达，前端显示「无样本」。不会用 0 或 null 冒充一次「很快的调用」。

### 6.3 导出

```
GET /admin/api/export?kind=usage|requests|experience|experience-detail&format=csv|json&window=7d
```

`kind=experience-detail` 会把各维度拆解摊平成一行一个维度成员（`dimension,key,name,requests,success_rate,ttft_p95_ms,...`），方便直接进 Excel 透视。
导出会写入审计日志（`action=export`，含行数与窗口）。
