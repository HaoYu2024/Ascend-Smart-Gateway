# 调测沙盒（Debug Sandbox）

> 版本：V0.14.0 起提供 · 入口：管理端 `#/debug`、`/admin/api/debug/*`、`scripts/debug.mjs`
>
> 一句话：**用真实链路、以任意身份、跑一次可观测的请求**——可以页面调，也可以代码调。

---

## 1. 它解决什么问题

网关上线后，绝大部分问题不是"转发不通"，而是**"换了身份/模型/协议之后行为不对劲"**：

| 现场问题 | 没有调测沙盒时 | 有调测沙盒后 |
|---|---|---|
| 某个租户说"我的模型调不通" | 找该租户要 Key，或临时造一个 Key，再手工拼 curl | 选租户/用户/业务 → 选模型 → 执行，立刻看到 403/404 与原因 |
| 首字慢，是网关还是引擎 | 只能看聚合分位，无法复现单次 | 单次请求拆成 TTFT / TTFB / 生成阶段，附逐阶段时间线 |
| OpenAI 客户端打 Anthropic 上游，字段对不上 | 写脚本改协议、反复试 | 「协议转换」场景把转换前后两个 JSON 摊开，还能真实打一次 |
| 想验证"自动 Batch 聚合"值不值得做 | 先实现再说，或另写压测 | 「Batch 聚合预演」直接量出吞吐与分位时延 |
| 未来要做业务分流/灰度 | 只能改代码上线后观察 | 「分流预演」先看"会命中谁、为什么" |

**它与 `/__test/*` 的区别**：测试端口是绕过鉴权的裸通道（生产禁用）；调测沙盒**不绕过任何鉴权**，
只是把"以谁的身份跑"变成显式参数，并且**不写业务流水**，因此可以长期开在交付版里。

---

## 2. 架构

```
浏览器 #/debug ─┐
scripts/debug.mjs ─┼─► /admin/api/debug/*  ──► Sandbox（src/debug/sandbox.mjs）
任意脚本 / SDK ────┘        │                       │
                            │                       ├─ 场景目录 catalog.mjs（参数契约）
                            │                       ├─ 身份模拟 resolveIdentity
                            │                       ├─ 场景 scenarios/*.mjs
                            │                       └─ 执行 run.mjs → executor.mjs
                            │                                    │
                            ▼                                    ▼
                     debug_runs（独立历史表）         模型注册表 / 端点选择 / 协议转换 /
                                                     上游调用 / SSE 观测（与业务路径同一套）
```

| 模块 | 职责 |
|---|---|
| `src/debug/catalog.mjs` | 场景注册、参数校验（类型/必填/越界/枚举）、结果类型枚举 |
| `src/debug/scenarios/*.mjs` | 六个内置场景，一个能力一个文件 |
| `src/debug/executor.mjs` | 真正发请求：协议转换、流式读取、TTFT/TPOT 采集、超时取消、请求头脱敏 |
| `src/debug/run.mjs` | 单次运行上下文：阶段时间线、`chat()`、端点预演、SSE 事件 |
| `src/debug/sandbox.mjs` | 身份解析、模型可见性、运行编排、历史与授权 |
| `src/debug/auth.mjs` | 三种 actor 的鉴权与范围收窄 |
| `src/api/debug.mjs` | HTTP 接口与 SSE 流 |
| `src/debug/sdk.mjs` | 零依赖 HTTP 客户端（`createDebugClient`） |
| `src/web/app.js#renderDebug` | 页面：**由场景声明驱动**，不写死表单 |

设计约束（与项目其它模块一致）：零 npm 依赖、纯 ESM、中文注释、错误统一 `GatewayError`、SQL 只在 `repo.mjs`。

---

## 3. 谁能用

| 身份 | 能模拟的范围 | 说明 |
|---|---|---|
| 平台管理员令牌 | **任意租户** / 用户 / 业务 | 跨租户排障的唯一入口 |
| 租户管理者令牌 | 仅本租户 | `security.tenant_admin_tokens` 配置；`debug.allow_tenant_admin` 可关 |
| 被授权的 API Key | 仅本租户 | 需在页面「授权用户」中显式打开；`debug.allow_authorized_keys` 可关 |

鉴权规则（`src/debug/auth.mjs`）：

1. 先按管理令牌判定（平台 → 全量；租户 → 本租户）；
2. 否则尝试 API Key：**必须 `debug_enabled=1`**，否则 403 `debug_not_authorized`；
3. `debug.enabled=false` 时整个模块 503 `debug_disabled`；
4. 租户身份一旦被发现跨租户模拟，直接 403 `debug_scope_denied`。

被授权 Key 的权限只影响"能否进沙盒"，不改变它原本的模型/服务访问范围——
沙盒里的模型可见性仍然由模拟身份的租户判定。

### 授权与回收

页面「授权用户 → 授权调测 / 取消授权」，等价于：

```bash
curl -X POST http://127.0.0.1:3333/admin/api/debug/authorizations \
  -H "x-admin-token: $ADMIN" -H 'content-type: application/json' \
  -d '{"keyId":"key_ab12cd","enabled":true}'
```

授权立即生效（无需重启）。取消后该 Key 下一次调用即 403；两个动作都写 `audit_logs`
（`debug.auth.grant` / `debug.auth.revoke`）。

---

## 4. 内置场景

> 说明：沙盒**不启动推理进程**（网关在 CPU 侧，不托管 NPU 服务）。这里的"启动模型服务"
> 指**发起一次真实的模型服务调用**；"服务是否活着"由 `endpoint-probe` 的 `/models` 探活回答。

| 场景 ID | 分组 | 是否调上游 | 主要输出 |
|---|---|---|---|
| `chat` | 模型调测 | 是 | 回答正文、usage、TTFT/TTFB/速率、逐阶段时间线；可重复采样 |
| `protocol-convert` | 模型调测 | 可选 | 转换前后请求 JSON；开启真实调用后给响应与流式事件 |
| `route-preview` | 路由与聚合 | **否** | 命中端点、候选端点与权重/健康、session id、上游请求体与头 |
| `batch` | 路由与聚合 | 是 | 批/窗口/并发、墙钟吞吐、TTFT 与端到端分位、逐条明细 |
| `endpoint-probe` | 连通性 | 是（可关） | 端点 `/models` 探活 + 可选最小对话的首字时延 |
| `service-probe` | 连通性 | 是 | 受控服务地址、白名单判定、状态码/延迟/响应摘要 |

### 4.1 对话补全（chat）

参数：`prompt`（必填）、`system`、`stream`、`maxTokens`、`temperature`、`topP`、`repeat`（1–10）、`protocol`（auto/openai/anthropic）。

- `stream=true` 时页面逐字渲染，并给出**真实首字时延**；`false` 时 TTFT 为 `null`（不臆造）。
- `repeat>1` 时串行执行，返回均值与 p50/p95，用于看抖动。
- `protocol` 指"调测侧协议"：选 `anthropic` 而端点声明 `openai` 时，执行器会真的走一遍双向转换。

### 4.2 协议转换（protocol-convert）

- `send=false`：只跑纯函数转换，不产生任何上游流量，适合没有推理服务的环境。
- `send=true`：以目标协议发起真实调用，验证"请求转换 + 响应转换 + 流式事件"三段。

### 4.3 分流预演（route-preview）

**不写入任何状态**：不推进平滑加权轮询、不更新 `last_used_at`、不发请求。
输出包含：

- `decision.endpointId` / `reason`：为什么是它（单端点直中 / 加权轮询）；
- `candidates[]`：全部端点（权重、健康、启用、地址），命中的那条 `selected=true`；
- `decision.sessionId`：与业务路径同一套 `buildSessionId` 推导，未来会话亲和/前缀缓存靠它；
- `request.headers`（**已脱敏**）与 `request.body`；
- `visibility.modelsVisibleToIdentity`：该身份能看到的模型清单（用来解释 403）。

### 4.4 Batch 聚合预演（batch）

参数：`count`（受 `debug.max_batch_size` 限制）、`batchSize`、`windowMs`、`maxTokens`、`stream`。

它模拟"窗口内聚一批、跨批等待"的调度形态，输出：批数、有效批大小、墙钟耗时、
`req/s`、`token/s`、TTFT 与端到端分位、逐条明细。
**注意**：这是"网关并发扇出"的实测值；真正实现引擎侧批调度后，应以引擎 batch 指标为准（文档与页面都已注明）。

### 4.5 端点探测 / 服务转发探测

- 端点探测复用「模型与服务」页的 `/models` 探活逻辑，可选再发一次最小对话；
- 服务探测按 `/proxy` 的同一套头（`Authorization: Bearer <上游密钥>`）打真实请求，
  白名单外路径只判定不发送，直接告诉你"真实 /proxy 会 403"。

---

## 5. HTTP API

所有接口在 `/admin/api/debug` 下，鉴权见第 3 节。

### 5.1 `GET /catalog`

一次返回：场景声明（含参数表）、可模拟的租户/用户/业务、可见模型与端点、受控服务、
可授权的 Key、限额、当前 actor 能力、7 天统计。

```bash
curl -s http://127.0.0.1:3333/admin/api/debug/catalog -H "x-admin-token: $ADMIN" | jq '{scenarios: [.scenarios[].id], defaults, limits}'
```

### 5.2 `POST /run`

```json
{
  "scenarioId": "chat",
  "identity": { "tenantId": "t001", "userId": "u003", "businessId": "b007" },
  "modelId": "qwen-general",
  "endpointId": "ep-qwen-general-openai",
  "params": { "prompt": "你好", "stream": false, "maxTokens": 64 }
}
```

响应：

```json
{
  "ok": true,
  "run": {
    "id": "dbg_9f1c2a3b4d5e", "scenarioId": "chat", "status": "success",
    "identity": { "tenantId": "t001", "userId": "u003", "businessId": "b007" },
    "model": { "id": "qwen-general", "backendModel": "..." },
    "endpoint": { "id": "ep-...", "protocol": "openai" },
    "protocol": { "client": "openai", "upstream": "openai" }
  },
  "result": {
    "output": { "content": "…", "finishReason": "stop", "usage": { "inputTokens": 12, "outputTokens": 64, "usageSource": "observed" } },
    "perf": { "ttftMs": 168.2, "ttfbMs": 42.1, "latencyMs": 1210.5, "tokensPerSecond": 61.2, "chunks": 64 },
    "trace": [ { "at": 0, "name": "run.start", "detail": {} }, … ],
    "raw": { "request": { "headers": { "authorization": "sk-…ab" }, "body": {…} }, "response": {…} }
  },
  "meta": { "durationMs": 1224, "profile": "local", "version": "0.14.0" }
}
```

**语义约定**：

- 参数/身份/模型错误 → 4xx（`invalid_param` / `debug_scope_denied` / `model_not_found` …）；
- 场景执行失败（上游 5xx、超时、模型报错）→ **200 + `run.status="error"`**，因为"失败"本身就是要观察的结果；
- `result.raw.request.headers` 中的凭据一律脱敏（`sk-xxxx…ab`），不会回显上游密钥。

### 5.3 `POST /run/stream`（SSE）

事件契约（页面与 SDK 共用）：

| event | data |
|---|---|
| `start` | `{ scenarioId, at }` |
| `stage` | `{ at, name, detail }`（如 `endpoint.selected` / `upstream.request` / `upstream.response`） |
| `delta` | `{ text, atMs }`（流式增量） |
| `first-token` | `{ ttftMs }` |
| `note` | `{ at, message }` |
| `result` | 与 `POST /run` 相同结构 |
| `error` | `{ code, message, status }` |
| `done` | `{ ok, runId, status, error }` |

```bash
curl -N -X POST http://127.0.0.1:3333/admin/api/debug/run/stream \
  -H "x-admin-token: $ADMIN" -H 'content-type: application/json' \
  -d '{"scenarioId":"chat","modelId":"qwen-general","params":{"prompt":"写一句欢迎语","stream":true}}'
```

### 5.4 历史与授权

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/runs?scenario=&status=&limit=&offset=` | 历史列表（租户身份只看到本租户） |
| GET | `/runs/:id` | 详情：入参、结果、轨迹、性能 |
| DELETE | `/runs/:id` | 删除单条 |
| DELETE | `/runs?scenario=` | 清空（仅平台管理员） |
| GET | `/stats` | 近 7 天运行数/成功率/平均 TTFT/按场景分布 |
| GET | `/authorizations` | 授权清单（含未授权 Key） |
| POST | `/authorizations` | `{ keyId, enabled }` |

---

## 6. 代码调测

四种方式，按场景选：

### 6.1 进程内：Sandbox（推荐给智能体 / 回归脚本）

```js
import { createSandbox } from './src/debug/index.mjs';

const sandbox = createSandbox({ store, config, registry, version: '0.14.0' });
const result = await sandbox.run({
  actor: { role: 'admin', scope: 'platform', name: '本地脚本', via: 'script', tenantId: null },
  scenarioId: 'chat',
  identity: { tenantId: 't001', userId: 'u003', businessId: 'b007' },
  modelId: 'qwen-general',
  params: { prompt: '你好', stream: false, maxTokens: 32 },
});
console.log(result.result.output.content, result.result.perf.ttftMs);
```

> `store` / `registry` 就是 `main.mjs` 里构造的那两个对象；`config` 同样来自 `loadConfig()`。
> 在网关进程外使用需要自己打开数据库——更推荐下面两种走 HTTP 的方式。

### 6.2 进程内：只发一次请求

```js
import { executeChat } from './src/debug/executor.mjs';

const out = await executeChat({
  store, config, model, endpoint,
  protocol: 'openai', message: '你好', stream: true,
  emit: (type, payload) => { if (type === 'delta') process.stdout.write(payload.text); },
});
```

### 6.3 HTTP SDK（推荐给 CI / 其它语言的进程）

```js
import { createDebugClient } from './src/debug/sdk.mjs';

const client = createDebugClient({ baseUrl: 'http://127.0.0.1:3333', token: process.env.SMART_GATE_ADMIN_TOKEN });

// 流式：边生成边处理
for await (const event of client.stream({ scenarioId: 'chat', modelId: 'qwen-general', params: { prompt: '写首诗', stream: true } })) {
  if (event.event === 'delta') process.stdout.write(event.data.text);
  if (event.event === 'result') console.log('\nTTFT', event.data.result.perf.ttftMs);
}
```

### 6.4 命令行

```bash
node scripts/debug.mjs --profile local --list
node scripts/debug.mjs --profile local -s chat -p "你好" -m qwen-general --tenant t001 --user u003 --business b007
node scripts/debug.mjs --profile local -s batch -p "压测" --param count=4 --param batchSize=2
node scripts/debug.mjs --profile local -s route-preview -p "预演" --json | jq '.result.output.decision'
node scripts/debug.mjs --profile local --history 10
node scripts/debug.mjs --profile local --stats
node scripts/debug.mjs --profile local --grant key_ab12cd
```

退出码：`0` 成功、`1` 调测执行失败、`2` 参数/令牌错误。适合直接放进 CI 或巡检脚本。

---

## 7. 扩展一个新场景

目标：新增"业务分流策略预演"这类能力时，**后端加一个文件，前端零改动**。

### 步骤

1. 新建 `src/debug/scenarios/route-policy.mjs`：

```js
export default {
  id: 'route-policy',                 // 全局唯一，^[a-z][a-z0-9._-]+$
  group: '路由与聚合',                 // 页面按 group 分组
  title: '分流策略预演',
  description: '按策略规则计算每个候选端点的得分。',
  icon: 'link',
  resultKind: 'route',                // 复用已有渲染器；新形态才需要前端加渲染器
  supportsStream: false,
  requiresModel: true,
  params: [
    { name: 'prompt', label: '模拟请求', type: 'textarea', required: true, rows: 3, full: true, default: '' },
    { name: 'strategy', label: '策略', type: 'select', default: 'weighted', options: [
      { value: 'weighted', label: '加权轮询' },
      { value: 'sticky', label: '会话亲和' },
    ] },
  ],
  notes: ['预演不会推进轮询状态。'],
  async run(ctx) {
    const preview = ctx.previewRequest({ message: ctx.params.prompt });
    ctx.stage('policy.scored', { endpointId: preview.endpoint.id });
    return {
      output: { decision: { endpointId: preview.endpoint.id }, candidates: preview.candidates, request: { body: preview.payload } },
      perf: { ttftMs: null, latencyMs: ctx.elapsedMs(), usageSource: 'not_applicable' },
      summary: { endpointId: preview.endpoint.id },
    };
  },
};
```

2. 在 `src/debug/scenarios/index.mjs` 里 `import` 并加入 `ensureScenarios()` 的数组。

3. 跑 `npm.cmd test`（新增场景不必改测试，但建议补一条）。

### 参数类型（前后端契约）

| type | 页面控件 | 校验 |
|---|---|---|
| `text` / `textarea` | 输入框 / 多行 | 长度 ≤ 200000 |
| `number` | 数字框 | `min` / `max` / 数字 |
| `boolean` | 复选框 | 真值归一 |
| `select` | 下拉 | 必须是 `options` 之一，默认第一项 |
| `json` | 多行（等宽） | 必须能 `JSON.parse` |
| `model` / `endpoint` / `service` | 下拉（取自目录） | 字符串 ID，由沙盒二次校验 |

未知参数一律 400（不做静默忽略）；必填缺失 400；越界 400。

### resultKind 与渲染器

`chat` / `route` / `batch` / `probe` / `convert` / `generic`。
新增 `resultKind` 才需要在前端 `DEBUG_RESULT_RENDERERS` 里补一个函数；否则新场景自动可用。

### 场景上下文（`ctx`）

| API | 说明 |
|---|---|
| `ctx.params` | 已校验参数 |
| `ctx.identity` | 模拟身份（含租户/用户/业务实体与 `auth`） |
| `ctx.model` / `ctx.endpoint` | 已解析模型；端点由 `ctx.chat()` / `ctx.useEndpoint()` 选择 |
| `ctx.chat(options)` | 发一次真实请求，返回 `{content, usage, perf, ...}`，并自动记录阶段 |
| `ctx.previewEndpoint()` / `ctx.previewRequest()` | 只算不发的路由预演 |
| `ctx.stage(name, detail)` | 追加阶段（页面时间线 + SSE `stage` 事件） |
| `ctx.note(message)` | 追加一条说明 |
| `ctx.emit(type, payload)` | 自定义 SSE 事件 |
| `ctx.store` / `ctx.config` / `ctx.registry` | 底层能力（只读使用） |
| `ctx.elapsedMs()` | 从开始到现在的毫秒数 |

---

## 8. 数据与口径

### 8.1 `debug_runs` 表

| 列 | 含义 |
|---|---|
| `id` | `dbg_` + 6 字节随机 |
| `scenario_id` / `scenario_title` / `scenario_group` | 场景 |
| `status` | `success` / `error` |
| `actor` / `actor_role` / `actor_scope` / `via` | 谁跑的、以什么方式进来 |
| `tenant_id` / `user_id` / `business_id` / `api_key_id` | 模拟身份 |
| `model_id` / `actual_model_id` / `endpoint_id` / `server_id` | 命中资源 |
| `stream` / `protocol` / `upstream_protocol` | 请求形态 |
| `params` / `output` / `trace` / `perf` | JSON 文本（入参、结果、轨迹、性能） |
| `error_code` / `error_message` | 失败原因 |
| `ttft_ms` / `ttfb_ms` / `latency_ms` / `input_tokens` / `output_tokens` | 便于列表排序与统计 |
| `created_at` / `finished_at` / `data_source` | 时间与来源（固定 `debug`） |

- **不进** `request_logs`、`usage_hourly`、`usage_daily`、`experience_hourly`；
- 按 `debug.retention_days`（默认 30 天）由启动时的清理定时任务删除；
- `debug.store_content=false` 时，历史里不保存 Prompt 与回答正文（只留长度与用量）。

### 8.2 性能口径

| 指标 | 定义 | 备注 |
|---|---|---|
| TTFB | 网关收到上游响应头 | 含连接、上游排队 |
| TTFT | 第一个**内容 token** 到达 | 非流式为 `null`，不臆造 |
| 端到端 | 从发起调用到流结束 | 调测侧墙钟 |
| 生成阶段 | 端到端 − TTFT | 用于算输出速率 |
| tok/s | `outputTokens / (生成阶段/1000)` | 只在有 TTFT 时计算 |
| usage 来源 | `observed` / `estimated` / `unknown` | 与业务流水同一规则，估算必标注 |

调测与业务路径共用 `src/protocol/observe.mjs` 的观测器，因此**同一上游、同一参数下，两者口径一致**。

---

## 9. 安全边界

1. **不泄露凭据**：`raw.request.headers` 里 `authorization` / `x-api-key` / `*token*` 一律脱敏；
   端点的上游密钥永远不会出现在响应里（`hasApiKey` 只有布尔）。
2. **跨租户必须显式**：只有平台管理员能模拟其它租户；租户管理员与授权 Key 越界即 403。
3. **不污染统计**：调测不写业务流水与聚合表；默认也不更新端点健康度之外的业务状态
   （`debug.affect_endpoint_health` 控制健康度是否随调测更新）。
4. **可整体关闭**：`debug.enabled=false` → 全部 503；不删表、不丢历史。
5. **留痕**：授权/取消授权、删除/清空历史写 `audit_logs`；每次运行本身即一条 `debug_runs`。
6. **不越过模型隔离**：模拟身份的模型可见性与真实 Key 一致（`canAccessModel`），
   `route-preview` 还会显式标出"当前身份无权调用该模型"。
7. **请求体上限**沿用 `server.body_limit_bytes`，SSE 有背压保护（`writeSseAsync`）。

---

## 10. 配置

```yaml
debug:
  enabled: true                # 总开关；false 时 /admin/api/debug/* 全部 503
  allow_tenant_admin: true     # 是否允许租户管理者令牌进入
  allow_authorized_keys: true  # 是否允许被授权的 API Key 进入
  timeout_ms: 120000           # 单次调测总预算（含首字等待）
  max_batch_size: 8            # Batch 预演一次最多几条
  max_concurrency: 4           # 每批并发
  history_limit: 500           # 历史列表上限
  retention_days: 30           # 历史保留天数
  store_content: true          # 历史是否保存 Prompt/回答正文
  affect_endpoint_health: true # 调测结果是否计入端点健康度
  record_metering: false       # 是否把调测流量也写进业务流水（默认关闭）
```

其它入口：

- `/healthz` 不变；`/admin/api/settings` 的 `config.debug` 会回显上述生效值；
- 启动横幅会打印「调测沙盒：已启用 · 授权密钥 N 个」；
- 三个 profile 的 YAML 都已给出示例（`config/gateway.*.yaml`）。

---

## 11. 验收

```powershell
# 1) 全量测试（含 16 项调测用例）
npm.cmd test

# 2) 页面 + 真实链路（本地演示版，需要可用上游）
node scripts/debug.mjs --profile local --list
node scripts/debug.mjs --profile local -s chat -p "你好" -m qwen-general

# 3) 不依赖上游的验证
node scripts/debug.mjs --profile local -s route-preview -p "预演"
node scripts/debug.mjs --profile local -s protocol-convert -p "转换"
```

`tests/debug.test.mjs` 覆盖：三种鉴权、跨租户拒绝、开关关闭、六类场景、SSE 事件序列、
参数/身份校验、历史分页与隔离、授权/回收、审计留痕、以及"调测不写业务流水"。

---

## 12. 后续扩展方向

| 方向 | 落点 |
|---|---|
| 业务分流策略 | 新场景 `resultKind: "route"`，复用 `previewRequest` 与候选端点面板 |
| 自动 Batch 调度 | 现有 `batch` 场景补"窗口命中率 / 队列等待"，或新增 `batch-plan` |
| 灰度 / 影子流量 | 新场景 `shadow`：真实发主链路 + 影子链路，对比两路结果 |
| 成本预演 | 用 `usage` × 单价在 `meta` 里给 `estimatedCost`（价格表进 settings） |
| 回归基线 | 把 `debug_run` 的 `perf` 存为基线，新增"与上次对比"的渲染器 |

原则不变：**能预演就不要先上线**；预演逻辑与线上路由共用同一份代码，避免"预演一套、线上另一套"。
