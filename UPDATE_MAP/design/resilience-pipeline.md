# 设计：请求容错流水线与路由优先级

> 状态：草案（v0.21 实现）
> 一句话：**一次请求的失败处理是一条有顺序的流水线**——分类 → 重试 → 熔断 → Fallback → 记录。
> 每一步都有明确预算与终止条件，任何一步都不允许无限重试或静默改道。

---

## 1. 请求生命周期

```
                       ┌──────────────────────────────┐
  请求 ──▶ 鉴权/权限 ──▶│ 1 路由规则 → 目标逻辑模型     │
                       └──────────────┬───────────────┘
                                      ▼
                       ┌──────────────────────────────┐
                       │ 2 策略：配额/限流/并发/deadline│
                       └──────────────┬───────────────┘
                                      ▼
                       ┌──────────────────────────────┐
                       │ 3 选端点：熔断过滤 → 健康过滤  │
                       │          → 加权/会话哈希       │
                       └──────────────┬───────────────┘
                                      ▼
                 ┌────────────────────────────────────────┐
                 │ 4 单端点尝试                            │
                 │    失败？→ 分类 → 可重试则退避重试       │
                 │    重试预算耗尽 → 交给 Fallback          │
                 └───────────────┬────────────────────────┘
                                 ▼
                 ┌────────────────────────────────────────┐
                 │ 5 Fallback 链（显式配置，≤2 跳）         │
                 │    每跳：权限复核 → 熔断 → 选端点 → 尝试 │
                 └───────────────┬────────────────────────┘
                                 ▼
                 ┌────────────────────────────────────────┐
                 │ 6 终结：成功 / 502 / 504 / 499          │
                 │    写流水（含决策轨迹）+ 计量入队        │
                 └────────────────────────────────────────┘
```

**关键约束**：

1. 第 4 步之后若已向客户端写出任何字节，**禁止**重试与 Fallback（会重复输出）；
2. 所有步骤共享一个 `deadline`（默认 = `upstream.timeout_ms`），超时即终止；
3. 计量只在第 6 步发生一次，重试与 Fallback 不产生额外流水；
4. 每一步的决策都写入 `route_trace`，可在看板还原。

---

## 2. 错误分类

| 类别 `failure_class` | 典型来源 | 同端点重试 | 触发 Fallback | 计入熔断 | 说明 |
|---|---|---|---|---|---|
| `connect` | ECONNREFUSED / EHOSTUNREACH / ENOTFOUND | ✅ | ✅ | ✅ | 连接都没建立，最安全的重试 |
| `timeout_connect` | 建连超时 | ✅ | ✅ | ✅ | 同上 |
| `timeout_headers` | 已连接，等响应头超时 | ✅ | ✅ | ✅ | 上游可能已开始推理，记录"可能重复消耗" |
| `timeout_body` | 流式过程中长时间无新事件 | ❌ | ❌ | ⚠️ 默认不计（可配） | 已输出，不能重试；中断并记 `partial` |
| `http_5xx` | 500/502/503 | ✅ | ✅ | ✅ | 首字节前才重试 |
| `http_529` | 上游过载 | ✅ | ✅ | ✅ | 同 5xx |
| `http_429` | 上游限流 | ⚠️ 仅在 `Retry-After ≤ 剩余预算` 时 | ✅ | ❌ | 流控不是故障，不计熔断 |
| `http_401/403` | 网关的上游 Key 无效/无权限 | ❌ | ✅（换端点/换 Key） | ✅ | 同端点重试无意义，必须告警 |
| `http_400/413/422` | 请求本身不合法 | ❌ | ❌ | ❌ | 客户端问题，直接透传 |
| `client_cancel` | 客户端断开（499） | ❌ | ❌ | ❌ | 不算服务失败，单独统计取消率 |
| `protocol_invalid` | 上游返回非法 JSON/SSE | ⚠️ 首字节前 1 次 | ✅ | ✅ | 首字节后只中断，不重试 |
| `gateway_internal` | 网关自身异常 | ❌ | ❌ | ❌ | 500，告警，不甩锅上游 |

**分类优先级**：`client_cancel` > `gateway_internal` > HTTP 状态码 > 网络错误 > 协议错误。
分类结果写入 `failure_class`，聚合时按类别统计，不再笼统地"失败率"。

---

## 3. 重试策略

### 3.1 参数与公式

```
attempts   = 1 + retry.max            // 默认 1 + 2 = 3 次总尝试
backoff(n) = min(retry.cap_ms, retry.base_ms * factor^(n-1))
delay(n)   = full jitter: random(0, backoff(n))
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `retry.max` | 2 | 单端点额外尝试次数 |
| `retry.base_ms` | 100 | 首次退避基数 |
| `retry.factor` | 2 | 退避倍数 |
| `retry.cap_ms` | 2000 | 单次退避上限 |
| `retry.jitter` | `full` | `full` / `equal` / `none` |
| `retry.budget_ratio` | 0.1 | **重试次数 ≤ 总尝试数 × 10%**，令牌桶实现 |
| `retry.retry_on` | `[connect, timeout, 5xx, overloaded]` | 可重试类别 |

**预算怎么算**：进程内令牌桶，容量 = `max(50, 10% × 近 1 分钟尝试数)`，每次重试扣 1，按秒补充。
预算耗尽后所有请求都不再重试（快速失败或直接 Fallback），防止"全网重试风暴"。

### 3.2 三条红线

1. **首字节后不重试**：`res.headersSent || firstByteAt` 任一为真即禁止；
2. **不重试非幂等语义**：流式请求一旦开始输出，重试等于重复回答；
3. **不在 deadline 之后重试**：`now + delay > deadline` 则直接走 Fallback 或失败。

### 3.3 上游可能重复处理

`timeout_headers` 时上游可能已经开始推理。重试会造成少量重复算力消耗（最多 `retry.max` 次）。
这是**可接受的代价**：连接错误/超时远多于真实重复，且长流场景首字前重试率很低。
流水里用 `retry_count > 0` 标记，便于按业务核算"重试成本"。

---

## 4. Fallback 执行器

### 4.1 链解析

```yaml
fallback:
  max_depth: 2
  chains:
    qwen-general: [qwen-backup, deepseek-chat]
```

- 从 `models.fallback_chain`（DB）或配置读取；DB 优先（管理端可改）；
- 解析时做**静态校验**：目标模型存在、启用、链无环、深度 ≤ `max_depth`；
- 运行时每跳重新检查：模型可见性（当前 Key 是否有权）、模型启用状态、结束时间。

### 4.2 每跳执行

```
for (const target of chain) {
  if (depth++ > max_depth) break;
  if (now > deadline) break;
  if (visited.has(target)) continue;          // 环检测
  if (!canAccess(key, target)) { record scope_skipped; continue; }
  const endpoint = pickEndpoint(target);      // 过熔断/健康过滤
  if (!endpoint) { record no_endpoint; continue; }
  const result = await attempt(endpoint, { retryBudget: 1 });  // 每跳最多 1 次重试
  if (result.ok) { record fallback_path; return result; }
}
return failure(failure_class);
```

**每跳预算**：默认 1 次尝试 + 最多 1 次重试（可配 `fallback.retry_per_hop`），避免 Fallback 变成"重试放大器"。

### 4.3 记录

| 字段 | 示例 |
|---|---|
| `fallback_path` | `["qwen-general","qwen-backup"]`（含起始模型） |
| `fallback_reason` | `timeout_headers` / `breaker_open` / `http_5xx` |
| `final_model_id` | `qwen-backup` |
| `actual_model_id` | `Qwen-27B`（备选模型的 backend 名） |

---

## 5. 熔断器

### 5.1 状态机

```
                失败率 ≥ 50% (n≥20)
   ┌─────────┐ 或连续 5 次失败   ┌────────┐
   │ CLOSED  │──────────────────▶│  OPEN  │
   │ 正常放行 │                   │ 快速失败│
   └────▲────┘                   └───┬────┘
        │ 成功 2 个                  │ 冷却 10s（失败翻倍，≤60s）
        │                            ▼
   ┌────┴─────────┐  任一探测失败  ┌───────────┐
   │  HALF_OPEN   │──────────────▶│   OPEN    │
   │ 放行 ≤3 探测  │               │ 冷却重置   │
   └──────────────┘               └───────────┘
```

### 5.2 统计口径

- 滑动窗口 30 s（环形数组 30 个 1 s 桶），统计 `success / failure`；
- 只统计"**是否到达上游并得到明确结果**"：连接失败、超时、5xx 计入；429 不计；
- 客户端取消、请求错误（4xx）不计；
- 半开探测单独计数，不参与失败率（避免自我实现）。

### 5.3 快速失败

OPEN 时 `pickEndpoint` 直接跳过该端点，耗时 ≤1 ms。若所有端点都 OPEN：

- 有 Fallback 链 → 继续走链；
- 没有 → 直接 503 `all_endpoints_open`（**不要**再逐个尝试等超时）；
- 记录 `breaker_open_skips` 计数。

### 5.4 半开与惊群

- 半开最多放行 `half_open_probes=3` 个并发探测；其余请求直接走备选；
- 探测成功计数达 `half_open_success=2` → CLOSED；任一失败 → OPEN，冷却从 `open_ms` 重新计；
- 冷却时间按连续打开次数翻倍（10 → 20 → 40 → 60 s 封顶），成功后重置。

### 5.5 每实例独立

状态在进程内存，不共享。多实例下可能出现"实例 A 已熔断、实例 B 还在试"，
这是**有意为之**：不需要 Redis，且能避免一次网络抖动导致全局摘除（与 v0.26 的"本地判定"一致）。
文档需明确："熔断状态是实例级视图，不是集群共识。"

---

## 6. 路由优先级

### 6.1 求值顺序（deny 优先）

```js
function resolve(request, key) {
  // 1. 显式规则：按 priority 升序，先命中先返回
  const rule = rules.filter(r => r.enabled && match(r.match, request)).sort(byPriority)[0];
  const modelId = rule ? rule.target_model : request.model;

  // 2. 权限边界：不可见 → 403，不静默回退
  assertModelAccess(key, modelId);          // 失败即终止

  // 3. 逻辑模型解析（别名 / backend）
  const model = registry.resolve(modelId);

  // 4. 策略：配额/限流/并发/deadline
  enforcePolicy(key, model);

  // 5. 选端点
  return pickEndpoint(model);               // 熔断 → 健康 → 权重/会话哈希
}
```

**deny 优先的含义**：任何一步判定"不允许"就立即终止，不能因为后面的规则"允许"而放行。
规则只能改变"访问哪个模型"，不能扩大权限。

### 6.2 匹配字段

| 字段 | 示例 | 说明 |
|---|---|---|
| `header` | `{ "x-canary": "1" }` | 精确匹配；大小写不敏感 |
| `path` | `/v1/messages` | 前缀匹配 |
| `tenant` | `t001` | 来自鉴权结果，**不可伪造** |
| `business` | `b007` | 同上 |
| `model` | `qwen-general` | 客户端请求的逻辑模型名 |

多个条件同时存在时是 **AND**；同一字段多值是 **OR**。

### 6.3 校验规则（保存时）

1. `target_model` 必须存在且启用；
2. `priority` 唯一（冲突时拒绝保存，避免"谁先谁后"不确定）；
3. `match` 不能为空（空匹配会吞掉所有流量）；
4. 规则上限 200 条；
5. `tenant/business` 匹配不能指向不存在的实体；
6. **可见性预检**：保存时提示"目标模型对匹配的租户/业务是否可见"；不可见不阻止保存（可能是先配规则后授权），
   但运行期命中后会 403 并记录 `route_rule_denied`，不会悄悄改用原模型。

### 6.4 决策轨迹

```json
{
  "rule": "canary-qwen",
  "requested_model": "qwen-general",
  "resolved_model": "qwen-canary",
  "endpoints": ["ep-qwen-canary-1"],
  "attempts": [
    { "endpoint": "ep-qwen-canary-1", "result": "timeout_headers", "ms": 1200 },
    { "endpoint": "ep-qwen-canary-1", "result": "connect", "ms": 8, "retry": 1 }
  ],
  "breaker": { "ep-qwen-canary-1": "closed" },
  "fallback": { "path": ["qwen-canary", "qwen-general"], "reason": "timeout_headers" },
  "final": { "model": "qwen-general", "endpoint": "ep-qwen-2", "status": 200 }
}
```

存 JSON 到流水（截断 ≤4 KB），看板渲染为时间轴。

---

## 7. 异步统计与日志

### 7.1 队列分级

| 队列 | 内容 | 满时策略 | 丢失影响 |
|---|---|---|---|
| `metering` | 请求流水、token、聚合增量 | 落本地 spool，不丢 | 计量缺失（需对账） |
| `analytics` | 看板中间量、SLA 样本 | 丢最旧 | 图表短暂缺口 |

- 热路径只 `push` + 自增计数；`flush` 在定时器里做；
- `metering` 队列长度 > 10,000 时告警（可能 DB 卡住）；
- `analytics` 队列长度 > 1,000 直接丢弃并计数，不阻塞。

### 7.2 重计算移出请求

| 计算 | 现在 | 改为 |
|---|---|---|
| SLA 达标判定 | 请求结束时可能触发 | 每 60 s 定时扫描 |
| 小时/天聚合 | 随流水写入 | 保持不变（增量 upsert 已足够轻） |
| P95/分位 | 看板查询时算 | 看板缓存 30 s；不在请求路径 |
| 端点健康评分 | 每次结果写库 | 内存计数 + 30 s 批量落库（v0.14 PERF-02） |

### 7.3 可选的 worker

若压测显示聚合仍占 >5% CPU，把"聚合 + SLA"搬到 `worker_threads`（v0.14 PERF-05 同一套基础设施），
主线程只发消息。默认不启用，保持单线程可调试。

---

## 8. 可观测

### 8.1 指标

| 指标 | 类型 | 标签 |
|---|---|---|
| `sg_retry_total` | counter | `class`, `outcome` |
| `sg_fallback_total` | counter | `from`, `to`, `reason` |
| `sg_breaker_state` | gauge | `endpoint`（0=closed,1=half_open,2=open） |
| `sg_breaker_open_skips_total` | counter | `endpoint` |
| `sg_analytics_dropped_total` | counter | `queue` |
| `sg_retry_budget_remaining` | gauge | — |

### 8.2 日志

- 状态迁移：`breaker open/half_open/closed`（`warn`，含端点、失败率、样本数）；
- Fallback：`info`，含 `from→to`、原因、耗时；
- 重试：`debug`（量大），失败重试耗尽时 `warn`；
- 所有日志带 `request_id`，可与流水串联。

### 8.3 看板

- 端点卡片：熔断状态、最近 5 分钟失败率、平均 TTFT；
- 流水详情："决策轨迹"时间轴；
- 总览：Fallback 比例、重试比例、打开中的熔断器数量。

---

## 9. 测试矩阵

| 类型 | 用例 | 断言 |
|---|---|---|
| 单元 | 错误分类（12 类） | 映射正确、重试/熔断决策正确 |
| 单元 | 退避公式 + jitter 范围 | 落在 `[0, min(cap, base·f^n)]` |
| 单元 | 令牌桶预算 | 耗尽后不再重试 |
| 单元 | 熔断状态迁移 | 5 次失败开、2 次成功闭、半开失败重开 |
| 单元 | 冷却翻倍封顶 | 10/20/40/60/60 |
| 单元 | 规则优先级与 deny | 越权规则拒绝保存、deny 即终止 |
| 集成 | 端点在首字节前挂掉 | 重试/切换成功，客户端无感 |
| 集成 | 端点在流中途挂掉 | 不重试；返回中断；流水 `partial` |
| 集成 | 429 + Retry-After | 在预算内等待，否则 Fallback |
| 集成 | 全部端点 OPEN | 快速 503，耗时 <5 ms |
| 集成 | Fallback 链有环 | 拒绝保存/运行时终止 |
| 混沌 | 30% 端点 500，持续 10 min | 成功率 ≥99.5%，重试率 ≤10% |
| 混沌 | 端点延迟 2 s（不失败） | 熔断不误开；P95 可控 |
| 混沌 | 网络分区 | 熔断打开、恢复后半开闭合 |
| 安全 | 越权 Fallback 目标 | 跳过并记录 `scope_skipped` |
| 计量 | 重试 2 次后成功 | 流水 1 条、token 1 份 |

---

## 10. 默认参数总表

| 参数 | 默认 | 可配 | 说明 |
|---|---|---|---|
| `retry.max` | 2 | ✅ | 单端点额外尝试 |
| `retry.budget_ratio` | 0.1 | ✅ | 重试预算 |
| `retry.retry_after_first_byte` | false | ⚠️ 不建议改 | 红线 |
| `breaker.enabled` | true | ✅ | |
| `breaker.min_requests` | 20 | ✅ | 样本不足不熔断 |
| `breaker.failure_rate` | 0.5 | ✅ | |
| `breaker.consecutive` | 5 | ✅ | |
| `breaker.open_ms` | 10000 | ✅ | 冷却基数 |
| `breaker.half_open_probes` | 3 | ✅ | |
| `fallback.max_depth` | 2 | ✅ | |
| `fallback.chains` | `{}` | ✅ | 默认不跨模型 |
| `routing.rules` | `[]` | ✅ | 默认无规则 |

---

## 11. 代码改动点

| 文件 | 改动 |
|---|---|
| `src/upstream.mjs` | 抛错时附带 `failure_class`；暴露"是否已发送首字节"给重试层 |
| `src/api/client.mjs` | 抽出 `attemptRequest()`；调用新的流水线；终结时写 `route_trace` |
| `src/registry.mjs` | `pickEndpoint` 接受"排除集合"与熔断过滤 |
| 新增 `src/resilience/retry.mjs` | 退避、预算、错误分类 |
| 新增 `src/resilience/breaker.mjs` | 状态机、滑动窗口、半开单飞 |
| 新增 `src/resilience/fallback.mjs` | 链解析与逐跳执行 |
| 新增 `src/resilience/route.mjs` | 规则求值、优先级、校验 |
| `src/repo.mjs` | `route_rules` CRUD、流水新字段、端点健康批量写 |
| `src/metering.mjs` | 队列分级、`analytics` 丢弃计数 |
| `src/config.mjs` | 新增 `retry/breaker/fallback/routing` 配置与默认值 |
| `src/web/app.js` | 决策轨迹、熔断状态、重试/Fallback 图表 |

**保持零 npm 依赖**：以上全部用 Node 内置模块实现，不引入 p-limit、cockatiel 等库
（它们的核心逻辑不到 200 行，自己写反而更可控、更可审计）。
