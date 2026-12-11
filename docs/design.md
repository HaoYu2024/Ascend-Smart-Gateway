# 设计方案与实现映射（V0.1）

本文说明「昇腾智能网关」V0.1 如何落地原始设计方案，以及在实现过程中做出的取舍、边界与后续衔接点。面向研发、验收与后续版本规划，不替代 [API 参考](api.md) 与 [部署手册](deployment.md)。

---

## 1. 定位与 V0.1 边界

**定位**：轻量级、非侵入式的 AI 推理算力经营与调度网关。从 CPU 侧切入，先让算力**可见**，再逐步让算力**可控、均衡、提效**。

V0.1 明确不做的事：

| 不做 | 原因 |
|---|---|
| 改造 vLLM-Ascend / MindIE 内部调度 | 属于推理引擎与 MindIE Motor 的职责，网关重复实现只会引入不稳定 |
| 在 NPU 上安装代理或 sidecar | 提高接入门槛，客户运维成本高 |
| 强制 Kubernetes / 强制 ModelMate | 单机 910B 局点不需要 |
| 存储 Prompt 与回答正文 | 数据合规与客户信任；确需采集时走独立授权流程 |
| 自研 Batch Scheduler | 无法与引擎内 Continuous Batching 竞争，收益不可验证 |
| 宣称「完整兼容」OpenAI / Anthropic | 协议细节（thinking、logprobs、citations）无法保真，必须显式声明边界 |

---

## 2. 总体架构

```
 业务系统 / 智能体 / 风控引擎
   │  OpenAI Chat / Anthropic Messages / 通用 HTTP
   ▼
┌─────────────────────────────────────────────────────────────────┐
│ Ascend Smart Gateway（CPU 单进程，SQLite）                      │
│                                                                 │
│  HTTP 层 ──▶ 鉴权（tenant-user-business-secret）                 │
│           ├─▶ 限流（可选）/ CORS / 请求体上限                    │
│           ├─▶ 模型注册表：逻辑模型 → 端点（加权轮询 + 健康摘除） │
│           ├─▶ 协议层：透传 或 OpenAI ⇄ Anthropic 转换            │
│           ├─▶ 上游调用：超时、客户端断开传播、稳定 session 头    │
│           └─▶ 计量：TTFT / TPOT / usage / 状态 → 批量写 SQLite   │
│                                                                 │
│  管理面：/admin/api/* + 零依赖看板（静态 SPA）                   │
│  可选采集：vLLM/MindIE /metrics（L2）、NPU Exporter（L1）        │
└─────────────────────────────────────────────────────────────────┘
   │
   ▼
 vLLM-Ascend / MindIE（OpenAI 兼容或 Anthropic 兼容接口）
```

一次流式请求的时序：

```
client → gateway: POST /v1/chat/completions {stream:true}
gateway → auth:   校验 key → 解析租户/用户/业务
gateway → registry: 逻辑模型 → 端点（健康、权重）
gateway → upstream: 改写 model 为 backend_model，注入 include_usage，写入 session 头
upstream → gateway: SSE 事件逐个到达
gateway → client:  立即转发（同协议原样，跨协议重编码）
gateway:           观测器记录首个内容事件（TTFT）、文本长度、最终 usage
gateway → sqlite:  200ms 批量提交 request_logs + usage_hourly/daily
```

**关键点：不攒包。** 任何"等模型生成完再统一返回"的实现都会让 TTFT 指标失效，并让智能体客户端表现为卡死。

---

## 3. 与设计方案的对应关系

| 设计方案要点 | 实现落点 | 状态 |
|---|---|---|
| 统一 API 入口（OpenAI / Anthropic / 通用 HTTP） | `src/api/client.mjs` | ✅ |
| 三级业务身份，Key 格式 `<tenant>-<user>-<business>-<secret>` | `src/repo.mjs#createApiKey / authenticateKey` | ✅ |
| 数据库只存密钥摘要 | SHA-256 + 随机 256 bit secret | ✅ |
| 模型注册与静态路由（逻辑 ID → 后端） | `models` / `endpoints` 表 + `src/registry.mjs` | ✅ |
| 请求级 Token / 时延 / 状态计量 | `request_logs`，31 个字段 | ✅ |
| SSE 流式透传 + TTFT | `src/protocol/sse.mjs` + 观察器 | ✅ |
| TPOT 外部观察值 | `tpot = (latency - ttft)/(output-1)`，明确标注口径 | ✅ |
| usage 缺失时标记估算/未知 | `usage_source` = `observed / estimated / partial / unknown` | ✅ |
| 小时 / 天级聚合 | `usage_hourly` / `usage_daily` 增量 upsert | ✅ |
| SLA 策略与统计 | `sla_policies` + `evaluateSla` | ✅ |
| 审计日志 | `audit_logs`，管理写操作全部留痕 | ✅ |
| L4/L3 监控自采 | 网关自身 | ✅ |
| L2/L1 复用官方组件 | 可选 Prometheus 文本抓取（vLLM / MindIE / NPU Exporter） | ⚙️ 可选 |
| 看板与导出 | 零依赖 SPA + CSV/JSON 导出 | ✅ |
| 不存 Prompt / 回答 | `store_content: false` 默认关闭 | ✅ |
| 单容器、CPU 侧、无 K8s | `docker/Dockerfile` + 两套 compose | ✅ |
| 高可用 / 多实例 | 未实现（V0.1 明确为单点，需保留回退路径） | ⏳ |
| 智能调度 / 任务聚合 / 模型分级 | 未实现，预留逻辑模型层与流水字段；调测沙盒先提供**分流预演**与**Batch 聚合预演**（V0.14） | ⏳ V0.4+ |
| 调测与可观测（页面 + 代码） | `src/debug/` + `/admin/api/debug/*` + `scripts/debug.mjs`，独立 `debug_runs` 不写业务流水 | ✅ V0.14 |

---

## 4. 关键设计决策

### 4.1 为什么用 Node.js 而不是 Go

原方案建议「复用 New API 时用 Go 写扩展模块」。本项目选择从零实现网关主体，因此优先考虑**离线可交付性**：

* Node.js 24 内置 `node:sqlite`、`node:http`、`fetch`、`AbortSignal`，**零 npm 依赖**即可完成全部功能；
* 昇腾局点通常无法访问公网 npm registry，交付物必须自包含；
* 单进程事件循环天然适配「大量长连接 + 流式转发」的 IO 密集场景；
* 本项目后续的智能调度（任务分类、模型评估）仍可用 Python 独立服务承接，与网关解耦。

代价：CPU 密集型逻辑（如复杂分词、向量计算）不适合放在网关进程内。V0.1 的 Token 计数只做轻量估算，正是为此。

### 4.2 配置文件 vs 数据库

* 配置文件只负责**首次引导**（`bootstrap.models` / `bootstrap.services`），启动时 `merge` 进 SQLite；
* 此后**数据库是本局点元数据的唯一事实来源**，管理界面的修改不会被下次启动覆盖；
* 空白版 `bootstrap.models: []`，一切由初始化向导建立；
* 这样既满足"一行命令启动"，又避免"配置文件与数据库两套真相"。

### 4.3 逻辑模型与端点分离

| 层 | 示例 | 变更影响 |
|---|---|---|
| 逻辑模型 `models.id` | `qwen-general` | 业务代码只认这个 |
| 实际模型 `models.backend_model` | `Qwen-27B` | 换模型版本：改一行 |
| 端点 `endpoints` | `http://10.0.0.11:8000/v1` | 换服务器/扩实例：加一行 |

同一逻辑模型可挂多个端点，网关做**平滑加权轮询**；连续 3 次失败标记 `down` 并从轮询中摘除，恢复成功后自动回归。

### 4.4 计量语义

| 问题 | 决策 |
|---|---|
| 拿不到 usage 怎么办？ | 用字符/中日韩字符估算，并标记 `estimated`；绝不冒充 `observed` |
| Anthropic 的 `input_tokens` 是否含缓存？ | 不含。网关折算为 `input + cache_read + cache_create`，与 OpenAI `prompt_tokens` 可比 |
| 非流式请求的 TTFT？ | 记为 `null`，不做假；看板只对流式样本算 P95 |
| 客户端中途断开？ | 中断上游请求，记录 `cancelled` + 已产生的 usage（`partial`） |
| 上游 429 / 5xx？ | 计入端点健康与失败率；4xx 请求错误不摘除端点 |

### 4.5 批量写入

每条请求在内存入队，200ms 或 200 条触发一次事务批量提交（`request_logs` + `usage_hourly` + `usage_daily` 同一事务）。进程退出前强制 flush。

单条流水约 0.5 KB，1 QPS 下 90 天约 778 万条 ≈ 4 GB 原始数据，计入索引约 6–8 GB。小型局点（日均数千次调用）通常在 100 MB 以内；演示库 2 万条实测约 12 MB。

### 4.6 协议转换的边界

| 能力 | OpenAI → Anthropic | Anthropic → OpenAI |
|---|---|---|
| 文本 / system | ✅ | ✅ |
| 图片（URL / base64） | ✅ | ✅ |
| tools / tool_use / tool_result | ✅ | ✅ |
| 流式逐事件转换 | ✅ | ✅ |
| thinking / reasoning | ❌ 丢弃（跨厂商不可保真） | ❌ 丢弃 |
| logprobs / n>1 / response_format | — | ❌ 返回 400 |
| document / citations | ❌ 返回 400 | — |

遇到不支持特性时返回 `400 unsupported_feature` 并说明原因，**不静默降级**。

### 4.7 错误语义

* 客户端 401/403/404 与上游 5xx 分开记录，避免把调用方问题算到算力服务头上；
* 上游错误信息截断后透传（便于定位），但不泄露网关堆栈；
* 499 表示客户端主动断开，不计入服务失败率，单独统计取消率。

---

## 5. 数据模型

```
tenants ─┬─ users ──────────┐
         └─ businesses ─────┤
                            └─ api_keys (tenant/user/business + 摘要)
models ─── endpoints (多端点、健康、权重)
services (受控 HTTP 转发白名单)
request_logs (请求流水，核心数据资产)
usage_hourly / usage_daily (增量聚合)
sla_policies / audit_logs / metric_samples / settings
```

`request_logs` 关键字段（完整 31 列见 `src/db.mjs`）：

| 字段 | 说明 |
|---|---|
| `request_id` | 全局唯一，同时作为 `x-request-id` 返回 |
| `tenant_id` / `user_id` / `business_id` | 三级身份，鉴权时确定 |
| `model_id` / `actual_model_id` / `endpoint_id` | 对外模型、真实模型、实际端点 |
| `protocol` / `upstream_protocol` | 客户端协议 / 上游协议（用于分析转换开销） |
| `input_tokens` / `output_tokens` / `cached_tokens` / `reasoning_tokens` | 计量值，可为 null |
| `usage_source` | 数据可信度 |
| `ttft_ms` / `tpot_ms` / `latency_ms` | 服务质量 |
| `status` / `error_code` / `http_status` | 结果与错误归因 |
| `data_source` | `live` / `seed`，演示数据可区分 |
| `request_body` / `response_body` | 默认 null（`store_content` 显式开启才写入） |

索引：`created_at`、`(tenant_id, created_at)`、`(business_id, created_at)`、`(model_id, created_at)`、`(status, created_at)`。

---

## 6. 与华为组件的复用策略

| 组件 | 本项目的关系 |
|---|---|
| **New API** | 本实现与其功能面重叠（多模型接入、Key、Token 统计）。差异在于本项目把「租户—用户—业务」三级身份、逻辑模型层、流式 TTFT/TPOT 计量与经营看板做成一等公民，且零依赖、单文件可交付。若客户已部署 New API，可保留其作为上游渠道，本项目作为业务计量与经营层。 |
| **华为云 APIG** | 企业级入口备选。若客户已有 APIG，可让 APIG 负责 TLS、WAF、限流，本项目专注业务计量。 |
| **ModelEngine / ModelMate** | 未做依赖。公开资料不足以确认其是否支持三级业务计量，V0.1 不假设。 |
| **MindIE / vLLM-Ascend** | 作为上游端点接入；`metrics_endpoint` 可对接其 `/metrics`。不修改其部署参数。 |
| **MindIE Motor** | V0.3 的实例级调度组件。本项目的 `endpoints` 表与健康状态为其预留了接入位；届时网关只决定"用哪个模型"，Motor 决定"哪个实例执行"。 |
| **MindCluster NPU Exporter** | L1 监控数据源，可选抓取，不强制部署。 |

---

## 7. 性能与容量

V0.1 的目标是「网关附加时延 P95 ≤ 10ms、吞吐损失 ≤ 2%」。本实现的架构选择为此服务：

* 请求转发不落盘、不解析整包：SSE 逐事件读写，无缓冲聚合；
* 计量写库异步批量，主路径只做内存入队；
* SQLite WAL + `synchronous=NORMAL`，读不阻塞写；
* 静态看板与 API 同进程，无额外服务。

实测（本机 x86 + OpenCode Zen Go 上游，见 [verification.md](verification.md)）：网关自身处理开销在毫秒级，端到端时延由上游生成时间主导。真实局点压测需在本地 vLLM-Ascend 上重跑，不能把公网上游数据当作生产结论。

---

## 8. 安全模型

| 面 | 措施 |
|---|---|
| 客户端密钥 | 256 bit 随机 secret，只存 SHA-256；明文仅签发时返回 |
| 管理令牌 | 环境变量 / 0600 文件；常数时间比较 |
| 后端地址 | 只能来自注册表；`/proxy` 白名单路径，禁止任意 IP |
| 请求体 | 默认 8 MB 上限，可配置 |
| 业务内容 | 默认不落盘；开启 `store_content` 需显式决策并承担合规责任 |
| 上游密钥 | 存于 SQLite（转发需要），必须限制 `data/` 目录权限并纳入备份加密 |
| 租户隔离 | 客户端无跨租户读接口；管理面仅管理员可见全部 |

**已知风险**：单节点网关是新的单点故障；正式强制纳管前应完成高可用，并保留受控的原始访问路径作为回退。

---

## 9. 演进与接口预留

| 版本 | 需要新增 | 已有基础 |
|---|---|---|
| V0.2 算力可控 | 配额表、限流器、优先级队列 | `sla_policies`、`rate_limit_per_minute`、三级维度聚合 |
| V0.3 算力均衡 | Motor 适配器、实例级健康 | `endpoints`、`consecutive_failures`、`pickEndpoint` |
| V0.4 算力提效 | 短队列聚合、缓存亲和调度 | 流水中的输入长度、`cached_tokens`、业务标识 |
| V0.5 算力优化 | 任务难度分类器、`auto` 逻辑模型 | 逻辑模型层、`aliases`、多端点 |
| V1.0 算力自治 | SLA/成本闭环 | `request_logs` 长期数据资产 |

数据模型上，`request_logs` 已经包含后续所有版本需要的维度（业务、模型、端点、Token、缓存、时延、状态、时间），不需要在 V0.2 之后做破坏性迁移。

---

## 10. 未决问题

1. **真实局点压测**：本机验证以上游公网服务为主，需在 910B + vLLM-Ascend 上重跑吞吐与时延基线。
2. **MindIE `metrics` 指标名映射**：不同版本的指标名不完全一致，L2 采集需要按版本做映射表。
3. **多网关实例**：SQLite 不适合多写实例，扩展时需切换 PostgreSQL（数据访问层已隔离，替换 `repo.mjs` 即可）。
4. **回答质量**：V0.1 不采集，后续需要业务侧反馈接口或评估器。
5. **密钥轮换**：已支持吊销与过期，尚未实现自动轮换与双密钥灰度。
