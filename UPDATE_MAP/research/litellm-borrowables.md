# 外部对标（二）：LiteLLM——同位置竞品，抄"度量与降级"，不抄"功能面"

> **结论（先看这 6 条）**
>
> 1. LiteLLM 是四家里**与我们位置最接近的**（网关 + 计量 + 多租户 + 管理面），
>    所以它的**产品形状**最值得看；但它的**复杂度**最不值得学。
> 2. 立刻能做（P0，约 4 人日）：**分项时延**（排队 / 网关开销 / 上游）、**指标基数上限与溢出桶**、
>    **探针契约**（liveness 不查依赖、readiness 只查库、backlog、drain）与**未认证探针不回拓扑**。
> 3. 第二优先（P1）：`order` 层级 + **每类错误独立的重试/熔断策略** + **重试唯一所有者**（防 `(1+N)²`）、
>    **端点级并发闸门**（满了立刻 429、不排队、不计入熔断）。
> 4. 最值得研究的长期项：它的**自动路由**——7 维启发式打分、`cause=` 决策标记、四档 tier、
>    窗口升级、会话 pin。这是 v0.30 的直接参照，且**不需要 LLM 分类器**就能落地。
> 5. 两个必须记住的教训：**2026-10-21 v1.107.0 供应链投毒**（PyPI + 镜像，攻击者用近似仓库名
>    触发发布流水线），以及**Rust 化的边界成本**（自下而上只快 2 倍，跨 Python/Rust 边界反复
>    甚至更慢——这直接质疑我们 ADR-001 的"sidecar 只做 SSE"阶段 1）。
> 6. 不要学：100+ provider、虚拟密钥/预算/计费、guardrails、MCP/A2A、语义缓存、Terraform/Helm 全家桶。
>    它的账单是：**6,258 个 open issue、3.5 GB 仓库、2.2 MB 的 `uv.lock`**。

---

## 0. 口径与版本

| 项 | 事实 | 来源 |
|---|---|---|
| 版本 | `1.115.0`（2026-12）；Python `>=3.10,<3.16` | `pyproject.toml` |
| 形态 | **Python 网关 + Rust 扩展**：`maturin` + `pyo3`，模块 `litellm.rust_bridge._rust`，源码在 `litellm/rust/crates/python-bridge` | `pyproject.toml` 的 `[tool.maturin]` |
| 许可 | `litellm/enterprise/` 之外 **MIT**；enterprise 目录单独许可 | `LICENSE` |
| 规模 | 64,971 stars、13,985 forks、**6,258 open issues**、仓库 3.5 GB、`uv.lock` 2.2 MB、`pyproject.toml` 27.5 KB | GitHub API / 仓库根 |
| 文档 | 已拆到独立仓库 `BerriAI/litellm-docs`（Docusaurus） | README |
| 基准 | 见 §8；**每一条都带前提，不能裸引** | docs/benchmarks.md |

> 与我们最大的结构差异：它是 **Python 应用 + 海量依赖 + 外部 PG/Redis**；我们是 **零依赖 Node + 单文件 SQLite**。
> 所以凡是以"它能跑"为由引入中间件的建议，一律不采纳（与 [v0.21 §1](../plans/v0.21-fault-tolerance.md) 的轻量红线一致）。

> **分工（避免两份 LiteLLM 文档口径分叉）**：本文只回答 **"借什么、先做什么"**（可执行清单 + 人日 + 版本）；
> LiteLLM 与本项目的**完整对比、能力评分、"是否继续自研"的判断、以及源码审查 P0/P1 清单**见
> [reference-litellm.md](reference-litellm.md)。那边回答"要不要做"，本文回答"下一步做什么"。

---

## 1. 概念映射：它的配置模型 ≈ 我们已有的表

看完它的配置分层，我的判断是：**我们的数据模型不缺东西，缺的是把"路由策略"从代码里搬到配置里。**

| LiteLLM | 我们的对应物 | 差距 |
|---|---|---|
| `model_list[].model_name`（模型组） | `models.id`（逻辑模型） | 一致 |
| `litellm_params`（api_base / api_key / rpm / tpm / weight） | `endpoints` 行 | 我们缺 **rpm/tpm/并发上限** 三个属性 |
| `model_info`（id / base_model / mode / supports_vision / 上下文窗口） | `endpoints` 元数据 | 我们缺 **能力声明**（→ BR-12） |
| `router_settings`（routing_strategy / cooldowns / fallbacks / retries） | `gateway.*.yaml` 的 `upstream` 段 | 我们只有 `max_retries` + 权重 + 3 次摘除 |
| `general_settings`（master_key / db / reload） | `server` / `security` 段 | 大体对应 |
| `litellm_settings`（callbacks / json_logs / timeout） | `observability` / `log` | 对应 |

结论：**不要照搬它的配置键名**（那是给 100+ provider 设计的），但可以借它的**分层方式**：
"路由策略"与"安全/服务"与"可观测"三段分开，别像我们现在这样都堆在 `upstream` 里。

---

## 2. 借什么（L-01 ~ L-08，按价值排序）

### L-01 分项时延：把"慢在哪"变成三个数（P0，1–2 人日）

它同时暴露四个度量，并给出了一条**诊断规则**：

| 它的度量 | 含义 |
|---|---|
| `x-litellm-overhead-duration-ms` 响应头 + `litellm_overhead_latency_metric` | **网关自身开销**（不含上游耗时） |
| `litellm_request_queue_time_seconds` | 请求在 handler 之前排队的时间 |
| `litellm_in_flight_requests`（gauge，多 worker `livesum`） | 当前在途数 = pod 队列深度 |
| `GET /health/backlog` → `{"in_flight_requests": 47}` | 不接 Prometheus 也能看 |

**它的诊断规则（原文意思）**：
`高 in_flight + 高端到端耗时` → 过载，扩容；
`低 in_flight + 高端到端耗时` → **延迟发生在 ASGI handler 之前（事件循环阻塞）**。

这条规则正好命中我们的处境：[README §0.2](../README.md) 已经论证"根因是所有请求在同一个事件循环排队"，
但**我们没有任何一个数能证明它**——现在只有端到端 P95。而 Gate A 的出口标准是"能归因到 top3 热点"。

建议（三处改动，全部在 `src/server.mjs` 与观测层）：

1. `req` 到达时记 `t0`；进入业务处理前记 `t1`；写上游请求前记 `t2` → `queueMs = t1-t0`、`overheadMs = t2-t1`；
2. 响应头加 `x-sg-overhead-ms`，并落进 `request_logs` 的两列（可空，不加密）；
3. `/metrics` 暴露 `smart_gate_inflight`（已有 `ctx.inflight`，见 [server.mjs:49](../../src/server.mjs#L49-L52)）与
   `smart_gate_queue_ms` 直方图。

**为什么这是第一优先**：没有这三个数，v0.14 的"去阻塞"就无法验收，只能靠端到端数字猜。

### L-02 指标基数控制：我们踩的坑它有现成解法（P0，1 人日）

[README §0.2 第 5 条](../README.md) 说的就是这件事：`/proxy/*` 用原始 URL 路径做标签，
"任意路径会持续产生新时间序列，内存与 `/metrics` 渲染成本单调增长"。

它的做法（可直接抄语义）：

| 机制 | 它怎么做 | 我们怎么落 |
|---|---|---|
| 每指标序列上限 | `prometheus_metrics_max_series_per_metric`：**超出部分并进一个全 `other` 的标签组合**，计数总和仍准确，只丢明细 | 路由标签先模板化（`/proxy/{service}/*`），再加同样的上限 + 溢出桶 |
| TTL 回收 | `prometheus_metrics_ttl_seconds`（默认关） | **注意**：它明说多进程模式下 TTL **不生效**（Prometheus 客户端无法删除已写序列），只打印警告 |
| 标签裁剪 | `include_labels` / `exclude_labels` / `prometheus_exclude_metrics` | 我们直接少打标签：不采 `client_ip`、`user_agent`、原始路径 |
| 鉴权 | v1.85 起 `/metrics` **默认要求 API Key** | 我们的 `/metrics` 目前未鉴权（见 L-03） |

**它踩过的坑值得提前避开**：TTL 在多进程下不可用 → 等我们 v0.14 上多进程时，
正确做法是"**进程重启即清空 + 上限兜底**"，而不是指望 TTL。

另外它把 `/metrics` 挪到**独立端口/独立进程**（v1.101+，`--prometheus_metrics_port`），
理由是"大基数指标集会消耗服务请求的 worker 的 CPU，抬高尾延迟"。
我们不需要独立进程，但**必须预渲染 + 缓存**：现在 `/metrics` 每次调用都重新拼字符串，
数据量上去后又是一次事件循环停顿（与 [v0.13 OBS-07](../plans/v0.13-observability.md) 同源）。

### L-03 探针契约与"默认低信息量"（P0，0.5 人日，含一个真缺陷）

它的探针契约写得很干净：

| 端点 | 是否查依赖 | 说明 |
|---|---|---|
| `/health/liveliness` | **否** | 只证明进程活着；优雅下线期间返回 503 `shutting_down` |
| `/health/readiness` | 只查 DB | 返回 `{"status":"healthy","db":"connected\|disconnected\|Not connected"}`；DB 不可达 → 503 |
| `/health/readiness/details` | 是 | **需要鉴权**才给全量诊断（callbacks / cache / version） |
| `/health/backlog` | 否 | 只回在途数 |
| `/health/drain` | 否 | 给 K8s `preStop` 用，默认关闭，开启后需 `X-Drain-Token` |

它还明确一条原则：**默认 readiness 载荷"故意低细节"，以便安全地暴露给未认证探针**；
只在 `health_check_details: false` 时不回 `api_base` 之类的地址。

**我们的对照与两个问题**：

1. `/readyz` 现在做 `store.entityCounts()`（多个 `count(*)`，[server.mjs:88](../../src/server.mjs#L82-L96)），
   是"重探针"。它应该只做 `select 1` + 回 `db` 字段 + `inflight`；计数搬到 `/metrics` 的缓存里。
2. **`/healthz` 是未认证的，却回了 `profile` 和 `dataSources` 列表**（[server.mjs:72-80](../../src/server.mjs#L72-L80)）。
   这是把内部拓扑（有几个数据源、分别什么类型）白送给任何能连通端口的人。
   按它的原则，未认证探针只该回 `status` + `time`。**这是一处应该现在就改的小缺陷。**

顺带：`/health/backlog` 对我们几乎是免费的（`ctx.inflight` 已有），加一个 4 行的路由即可。

### L-04 `order` 层级 + 每类错误独立策略 + 重试唯一所有者（P1，v0.21）

**它的三层优先级模型**比我们 v0.21 的"显式 Fallback 链"更细，值得改成同构：

| 层 | 语义 |
|---|---|
| `order: 1/2/3…`（部署级） | **硬偏好**：小者先；同层内按路由策略选；本层失败才升到下一层；每层有自己的重试预算 |
| weighted failover | 同层内按权重重试其它成员（受 `max_fallbacks` 限制，默认 5） |
| `fallbacks` / `context_window_fallbacks` / `content_policy_fallbacks` | 跨模型组的**分类型**兜底链 |

`order` 与我们 BR-03 的 `tier` 是同一个东西——**成本档/质量档应该用层级表达，而不是用权重去"混"**。

**每类错误独立的策略**（我们 v0.21 只有两档"可重试/不可重试"）：

```yaml
retry_policy:      { BadRequestErrorRetries: 3, NotFoundErrorRetries: 0, DefaultRetries: 2 }
allowed_fails_policy: { RateLimitErrorAllowedFails: 100, ContentPolicyViolationErrorAllowedFails: 1000 }
```

规则细节值得抄：**最具体的字段胜**（`NotFoundErrorRetries` 管所有 404，不管上游异常类映射成了什么），
未设置的字段继续往下找，`DefaultRetries` 兜底。以及**per-deployment 覆盖**（某个第三方端点可以更早熔断）。

**最值钱的一条是它踩过的坑**：provider SDK 自带重试 + 网关重试会叠加成 `(1+N)²` 次上游调用。
它的解法是**把 provider client 的 `max_retries` 钉成 0，重试只留一个所有者**。
我们现在 `upstream.max_retries` 恰好是唯一所有者，但一旦有人在 `fetch` 层或 SDK 层再加重试就会中招。
**把它写成不变量**（进 [resilience-pipeline.md](../design/resilience-pipeline.md) 与 §4 的测试）。

还有一条成本意识：它规定"内容策略拒绝"与"无图返回"**不重试**，理由是"每次重试都是上游会计费的一次调用"。
我们的算力是客户的 NPU——**一次重试 = 一次真实的 GPU 秒**，所以拒绝类 4xx 一律不重试这条，我们比它更该坚持。

### L-05 端点级并发闸门：满了立刻 429，不排队（P1，v0.14）

它的 `max_parallel_requests` 语义非常干净，四个细节都可以照抄：

1. 槽位满 → **立刻 429**，body 里写明是哪个 deployment、上限多少；
2. **没有等待队列**，"要么跑要么拒"；
3. 拒绝发生在**调用上游之前**，所以**不计入该 deployment 的 cooldown**；
4. 路由把它当普通 429 处理（有第二个 deployment 就切过去）。

对我们的意义：v0.14 的限流如果只做"全局令牌桶"，会漏掉真正的约束——
**一个 NPU 端点的并发上限由显存决定，不是由 QPS 决定**。
把 `max_parallel` 做成端点属性（与 L-01 的 `inflight` 共用计数），比调令牌桶参数更贴近现实。

**注意一个口径差异**：它按"整请求"占槽位。我们的长流平均 11–12 s，
所以同样的槽位数在我们的场景下"周转率"低一个数量级——容量换算要按 `并发 × 平均流时长` 算，不能照搬它的 RPS 结论。

### L-06 自动路由：7 维启发式 + `cause` 标记 + "只看真人提问"（P2，v0.30 前置）

它是目前唯一把"按难度选模型"做成产品的开源网关，几个设计点直接可搬：

| 设计点 | 它的做法 | 对我们的价值 |
|---|---|---|
| 四档 | `SIMPLE / MEDIUM / COMPLEX / REASONING` | v0.30 的档位直接对齐（可改名，但不该更多） |
| 启发式打分 | 7 维：token 数、代码块、推理词、技术术语、简单指示词、多步模式、问号数量；**两个以上推理词直接 REASONING** | **零依赖、亚毫秒**，完全符合我们的约束；LLM 分类器可留作可选 |
| 关键词规则 | 命中即定档；多条命中取**最高档**（保证规则顺序不改变行为） | 让交付工程师能用配置"兜住"明显误判 |
| 决策标记 | 每次决策写 `cause=`（scorer / literal / semantic / session_pin / LLM / plugin） | 正好补 v0.21 的 `route_trace.reason` 枚举 |
| 抽取对象 | **不是整条请求**：抽"最后一条真人提问" + 最新 system，并剥掉 `<system-reminder>` 块 | **最重要**：agent 流量里 system 前缀巨大，把整包喂给分类器 → 永远判 COMPLEX → 等于没路由 |
| 窗口升级 | 决策后、下发前检查 prompt 是否装得下；`buffer 0.95`；只升不降；**未知窗口两个方向都不动** | 与我们的"能力声明"（BR-12）配合，避免"选了个装不下的模型" |
| 会话 pin | `session_affinity` TTL 3600；**pin 在 cooldown 期间保留，恢复后回到原 deployment**；`repin_on_failover` 默认 false | 补上 Twinkle 那条"粘滞路由"缺的语义细节 |

它明确**不做**的：不探测 provider 来推断能力（`supports_vision` 之类的声明靠配置/模型表），
"未知就当能"——这与我们"不静默降级"的原则需要重新权衡（见 §7 R-2）。

### L-07 "省了多少"：把金额换成算力（P2，v0.30）

它的节省口径设计得很严谨，值得整套照搬（只把单位从美元换掉）：

| 它的规则 | 我们的等价物 |
|---|---|
| **baseline 是推导出来的，不是配的**：没有路由器时你只能选"最难档里最贵的那个模型" | baseline = 该业务过去 7 天实际使用的模型组合（或"该业务最贵档模型"） |
| `savings = baseline − 实际 − 分类器成本` | `savings = baseline_token − 实际_token − 分类开销`（按 token 或端点秒） |
| **可以为负**（切模型让缓存变冷，创建缓存的费用可能超过省的） | 我们同样存在"切模型导致 prefix cache 失效"，必须允许负数并在看板说明 |
| **报覆盖率**：unknown / pending 的请求两边都不计入 | 我们同样要写"本次对比覆盖 N/M 个请求" |

这条让 v0.30 的"智能"**可被审计**，而不是自说自话。没有它，"智能路由"上线后没人能判断是不是真的省了。

### L-08 发布与运维：迁移不进服务路径、单例任务要选主（P1，v0.14–v0.15）

三条工程实践，成本都很低：

1. **迁移不在服务启动路径里**：它用 Helm `pre-install/pre-upgrade` 的独立 Job 跑 `prisma migrate deploy`，
   并在服务进程上设 `DISABLE_SCHEMA_UPDATE=true`。→ 我们对应：`scripts/migrate.mjs` 单独跑，
   服务进程发现"库版本落后"就**拒绝启动并给明确提示**，而不是自己偷偷迁移（也避免多实例同时迁移）。
2. **单例后台任务必须选主**：它承认"每个 Uvicorn worker 都会注册一份后台任务"，
   多 worker 时同样的任务会跑 N 份，只能用 `LITELLM_JOB_ROLE=serving` 或 Redis 选主来收敛。
   → 我们 v0.14 上多进程后，**计量 flush / 日聚合 / 应急巡检 / SLA 评估都会×N**。
   我们已经有现成的租约机制（v0.13.4 的应急发信托管租约），把它推广成通用的"单例任务租约"即可。
3. **定时任务错峰**：它按 job id + 进程身份算确定性偏移（`scheduled_job_stagger`），
   避免所有副本在同一秒打 DB。→ 我们的聚合/巡检定时器也应加固定抖动，而不是统一 `setInterval(60s)`。

---

## 3. 不要学（附它的账单）

| 不学 | 它的做法 | 为什么 | 我们的替代 |
|---|---|---|---|
| 100+ provider 适配 | 含 A2A、MCP、Agent harness（Claude Code/Codex）、Realtime、语音、图像、batch | 上游只有客户自己的 vLLM/MindIE；每多一个适配面就多一套测试与凭据托管责任 | 只做 OpenAI/Anthropic 两向；新引擎走 BR-15 适配器注册表 |
| 虚拟密钥 / 团队 / 组织 / 预算 / 计费 / spend logs | 一整套成本体系 + 每日汇总表 | [ROADMAP §6](../ROADMAP.md) 已排除"计费与结算"；计量≠计费 | 保留三级身份 + 配额（可选继承），不引入金额 |
| Guardrails / 内容安全 / 压缩 | 前置/后置钩子 + 第三方服务 | 属于客户安全边界外，且引入外部调用 | 只留"前置检查钩子"接口，不做实现 |
| 语义缓存 / embedding 路由 | 已被它自己标记为 deprecated（延迟 100–500 ms） | 需要向量库 + Embedding 服务，破坏零依赖 | 不做；命中靠上游 prefix cache |
| Terraform / Helm / Render / Railway / GCP 一键 | 多套云模板 + 组件化拆分 | 与"私有化离线交付"方向相反 | 一个 `docker/` + 一个离线包（已有） |
| 3 库 + Redis + PgBouncer + 每 worker 独立健康缓存 | 它自己承认"同一调用可能先 503 再 200"（每 worker 缓存独立） | 我们单机单写者，多一套中间件就多一处现场故障 | SQLite 单写者；PG 只在档位 C（见对标一 §7） |

**账单**：6,258 open issues、3.5 GB 仓库、2.2 MB lock、`pyproject.toml` 27.5 KB、依赖树里连 `truststore` 都要锁版本。
这不是批评它——这是**功能面的价格表**。我们每加一个"人家有"的功能，就买一份这个。

---

## 4. 两个必须记住的教训

### 4.1 供应链：2026-10-21 的 v1.107.0 投毒事件

这不是传闻，是它自己的事故公告 + 多国 CERT 通报：

| 事实 | 细节 |
|---|---|
| 时间 | 2026-10-21；PyPI 上 `litellm==1.107.0` 存活 11:39–13:23 UTC，Docker Hub 的 `v1.107.0` / `latest` / `main-latest` / `main-stable` 指向被投毒的镜像索引 |
| 手法 | 攻击者用**近似仓库名**（`Berri-AI/litellm`）触发发布流水线，改 `pyproject.toml` 注入 `cook.pth`、`cook.py`、`sitecustomize.py` 到 `site-packages` |
| 根因 | 一个公开仓库的配置文件里**误提交了内部平台的管理密钥**，且该 token 权限过大（不是只读 PAT） |
| 现有对策 | 2026-11-15 起所有 GHCR 镜像用 **cosign keyless 签名**，并给出 `cosign verify` 命令 |

**对我们的直接含义**（比"支持离线交付"更硬的理由）：

1. **零 npm 依赖本身就是最强的供应链对策**——我们没有 `node_modules` 可以投毒。
   这条应该写进交付材料，而不只是"体积小"。
2. 离线包必须**可验签**：`sha256` + 签名（团队 GPG 或 minisign），交付时给客户一条校验命令。
   这是 BR-04/BR-13 的自然延伸，成本 < 1 人日。
3. 镜像**按 digest 固定**，不用 `:latest`；`docker-compose*.yml` 里现在如果写了 tag，改成 digest。
4. **发布凭据最小化**：谁能在 CI 里触发发布？token 是否只读？这是流程问题，但值得在 `docs/deployment.md` 写一行。

→ 落地项见 §5 的 **L-09**（离线包 sha256 + 签名、镜像固定 digest），0.5 人日。

### 4.2 Rust 化的边界成本：**部分下沉可能更慢**

它 6 月的公开数据是"Rust 网关 vs Python 网关"：

| 指标 | Rust | Python | 差异 |
|---|---|---|---|
| 单请求开销 | 0.05 ms | 7.5 ms | ~150× |
| 负载下吞吐 | 6,782 req/s | 453 req/s | 15× |
| 峰值内存 | 32 MB | 359 MB | 11× |

但它 10 月的公告改了路线，理由是我们最该听的那一段：
**自下而上先搬"转换层 + 路由层"只带来约 2× 提升**，因为请求仍要经过 FastAPI、入站鉴权、
缓存检查、回调（改头、脱敏、写消费日志）；"**在边界上来回穿越 Python/Rust，甚至可能让性能略有下降**"。
于是它改为**整条热路径端到端进 Rust**（先做 `/v1/messages`），目标 ~1.5 ms。

**这直接质疑我们 ADR-001 §6 的阶段 1**："Rust sidecar 只做 SSE 转发与协议转换，Node 保留管理面、计量、鉴权"。
LiteLLM 的实证是：**只搬一段、其余还在原栈，收益会被边界吃掉**。
所以 v0.28/0.40 的 PoC 必须先回答一个问题：
**"这一次下沉，是否让一个请求完整地在同一边走完？"** 如果不是，先别做。
建议把这条写进 [ADR-001 §6](../research/adr-001-runtime-choice.md) 作为阶段 0 的准入条件。

（顺带：它最终选的是 **PyO3 扩展**而不是 sidecar —— 也就是我们 ADR-001 §4.2 的"Node-API 热函数"路线，
不是"独立进程 + UDS"。这个选择本身值得记录：同进程内调用省掉了序列化与往返。）

---

## 5. 优先序（并入既有 P0–P2）

> **已决策（2026-12）**：下面 P0 + P1 的 8 项已并入 **v0.15 的 A 线**（BRW-01 ~ BRW-11，约 17 人日），
> 见 [v0.15 计划](../plans/v0.15-distributed.md) §3.10；本表保留"来源与人日"，不再单独排期。
> P2 两项仍属 v0.30 预研。

### P0（约 4 人日 → v0.15 A 线 BRW-01 / 02 / 03 / 09）

| ID | 来自 | 做什么 | 人日 | 验收 |
|---|---|---|---|---|
| **L-01** | 分项时延 | `queueMs` / `overheadMs` 落库 + `x-sg-overhead-ms` + `smart_gate_inflight` / `queue_ms` 指标 | 2 | 压测报告能给"排队 / 网关 / 上游"三段分解 |
| **L-02** | 基数控制 | 路由标签模板化 + 每指标序列上限与 `other` 溢出桶 + `/metrics` 预渲染缓存 5 s | 1 | 灌 10 万条不同路径后，`/metrics` 序列数有上界、渲染 < 20 ms |
| **L-03** | 探针契约 | `/readyz` 改 `select 1` + `db` 字段；`/healthz` 去掉 `profile`/`dataSources`；新增 `/health/backlog` | 0.5 | 未认证探针不再泄露拓扑；`/readyz` P99 < 2 ms |
| **L-09** | 供应链 | 离线包 sha256 + 签名 + 客户校验说明；镜像固定 digest | 0.5 | 交付包有 `.sig` 与一条可复制的校验命令 |

### P1（约 8 人日 → v0.15 A 线 BRW-05 / 06 / 07 / 04）

| ID | 来自 | 做什么 | 人日 | 落点 |
|---|---|---|---|---|
| **L-05** | 并发闸门 | 端点级 `max_parallel`：满了立刻 429、不排队、不计入健康失败 | 2 | v0.15 BRW-05 |
| **L-08a** | 单例任务 | 把应急租约推广成通用"单例任务租约"（聚合/巡检/SLA） | 2 | v0.15 BRW-06（**必须在 B 线多实例前**） |
| **L-08b** | 迁移 | `scripts/migrate-db.mjs` 独立执行；服务启动检测库版本，落后即拒绝启动 | 1.5 | v0.15 BRW-07（与 DIST-02 同批） |
| **L-04** | 分层容错 | 分类表 + 预算不变量 + "重试唯一所有者" | 2.5 | v0.15 BRW-04（`order` 层级与每类错误阈值仍留 v0.21） |

### P2（研究项，v0.30 前置）

| ID | 做什么 | 产出 |
|---|---|---|
| **L-06** | 7 维启发式 + 四档 tier + `cause` 标记 + "只抽真人提问"；先做离线回放，不上线 | `design/smart-routing.md`（含权重与边界初值） |
| **L-07** | 节省口径（baseline 推导 / 可为负 / 报覆盖率），单位用 token 与端点秒 | 同上，附一个回放报表 |

---

## 6. 与既有计划的对接

| 版本 | 本文新增 | 说明 |
|---|---|---|
| **v0.15 A 线** | L-01 / L-02 / L-03 / L-04（分类）/ L-05 / L-08a / L-08b / L-09 → BRW-01 ~ BRW-09 | 与 BR-06（基准表模板）合并：表里加"排队/网关/上游"三列 |
| v0.15 B 线 | 无新增 | DIST-04 依赖 BRW-06（单例租约）与 BRW-11（结算唯一出口） |
| **v0.15 A 线（与 DIST-02 同批）** | L-08b | 与 BR-09（迁移报告）同一件事的两面 |
| v0.21 | L-04 的 `order` 层级 / 每类错误阈值 | 补 `order` 层级与每类错误策略；不替代 v0.21 的重试/熔断/Fallback |
| v0.30 | L-06 / L-07 | 智能选路的分类器与"省了多少"口径 |
| v0.28 / 0.40 | §4.2 的"整条热路径"准入条件 | 写进 ADR-001 §6 阶段 0 |

---

## 7. 风险

| # | 风险 | 触发信号 | 应对 |
|---|---|---|---|
| R-1 | **拿它的基准当我们的 SLA**：8 ms P95 是"4 实例 × 4 vCPU、mock 上游、Postgres、4 workers"的口径 | 汇报里出现"人家 8 ms，我们为什么 20 ms" | 引用必须带 §8 的前提；只比较"同口径"的项 |
| R-2 | 学它"未知能力就当支持"，与我们"不静默降级"冲突 | 请求打到不支持多模态的端点后失败 | 保持拒绝优先，但**能力未知时降级为"允许 + 记一条 `capability_unknown`"**，而不是拒绝（否则客户新端点全挂） |
| R-3 | 并发闸门误伤长流 | 429 集中在长流业务 | 按业务配置槽位；长流的槽位周转按"流时长"预算，不按 RPS |
| R-4 | Rust 下沉只做一段，收益被边界吃掉 | PoC 后性能提升 < 20% | 采用 §4.2 的准入条件：**一个请求必须完整地在一侧走完** |
| R-5 | 指标标签维度照搬（`client_ip`/`user_agent`）| 序列数暴涨、内存上涨 | 默认不采；需要时按 L-02 加上限与 TTL |

---

## 8. 附录：可复现数字

### A.1 高吞吐（3,000 RPS）

33 个 gateway pod × 4 workers × 4 vCPU / 16 GiB；50K/75K/100K token 提示各 1/3；50% 流式；`max_tokens: 16`；
本机 mock 模型；AWS ALB；**PostgreSQL + Redis + 虚拟密钥预算 + token 计数 + spend tracking + Prometheus**；
24 分 22 秒。结果：3,000 RPS、100% 200、p50 30.6 ms、**p95 54.0 ms**、p99 91.6 ms、TTFT p50 31.7 ms。

### A.2 短提示（与我们最可比）

| 指标 | 2 实例 | 4 实例 |
|---|---:|---:|
| RPS | 1,035.7 | 1,170 |
| 端到端 p95 | 630 ms | 150 ms |
| **网关开销 p95** | 29 ms | **8 ms** |

口径：每实例 4 vCPU / 8 GiB，4 实例用 4 workers；mock OpenAI；PostgreSQL；**Redis 关闭**；1,000 用户、间隔 0.5–1 s；
延迟含客户端与网络，网关开销来自 `x-litellm-overhead-duration-ms`。

### A.3 单 pod（最贴近我们的单机形态）

c7a.2xlarge（8 vCPU / 16 GiB），4 workers，80% 普通 + 20% 流式，`max_tokens: 64`，mock 上游 200 ms 延迟：

| 组合 RPS | 普通开销 p99 | 流式开销 p99 |
|---:|---:|---:|
| 100 | 47 ms | 45 ms |
| 150 | 91 ms | 93 ms |
| 200 | **651 ms** | 645 ms |

原文结论："为延迟余量，按 **每 4-worker pod 约 100 组合 RPS** 规划。"

### A.4 与我们基线的对照（重要）

| | LiteLLM 单 pod | 我们单进程 |
|---|---|---|
| 100 组合 RPS | p99 开销 47 ms | — |
| 1000 在途长流 | — | 82.2 req/s、零失败、RSS 320 MB |

两者**同量级**，这反过来支持对标一 §7 的结论：**100–1000 人，单机够用**。

**但有一个目标需要复核**：[ROADMAP](../ROADMAP.md) 的 v0.14 出口是"≥6,000 req/s（4 vCPU）短请求"。
LiteLLM 在 **16 vCPU** 上做到 1,170 RPS（且带 PG 与计量）；即便按语言差异打对折，
6,000 @ 4 vCPU 也意味着 **1,500 RPS/vCPU**，是它的 20 倍。
我们自己的实测 3,558 req/s 没有记录机器核数（这正是 BR-06 要补的字段），所以无法换算 per-vCPU。
**建议**：把 v0.14 目标改成 per-vCPU 口径，并明确"是否含落库、是否含鉴权缓存"，
否则 Gate B 的"达标/不达标"无法判定。

### A.5 引用

- 仓库：<https://github.com/BerriAI/litellm>（README、`pyproject.toml`、`LICENSE`）
- 路由与容错：<https://docs.litellm.ai/docs/routing>
- 生产清单：<https://docs.litellm.ai/docs/proxy/prod>
- 健康检查：<https://docs.litellm.ai/docs/proxy/health>
- 指标：<https://docs.litellm.ai/docs/proxy/prometheus>
- 自动路由：<https://docs.litellm.ai/docs/proxy/auto_routing>
- 基准：<https://docs.litellm.ai/docs/benchmarks>
- 供应链接事件：[官方时间线](https://docs.litellm.ai/blog/security-incident-oct-21-2026)、
  [攻击链分析](https://docs.litellm.ai/blog/security-incident-oct-21-2026-attack-chain)、
  [CERT-In CIAD-2026-0053](https://cert-in.org.in/s2cMainServlet?VLCODE=CIAD-2026-0053&pageid=PUBVLNOTES02)
- Rust 迁移：[路线调整公告](https://docs.litellm.ai/blog/rust-migration-rerouted)、
  [6 月数据](https://docs.litellm.ai/blog/june-townhall-updates)
- 本文引用的自有材料：[对标一](reference-projects-borrowables.md)、[ADR-001](adr-001-runtime-choice.md)、
  [v0.21](../plans/v0.21-fault-tolerance.md)、[README §0.2](../README.md)、[performance](../../docs/performance.md)

> 遵守 [README §3](../README.md) 的维护规则：A.1–A.4 中 LiteLLM 的数字为**第三方实测**，
> 我们的数字为**本项目实测**，§5 的人日为**估算**，§A.4 末段的目标复核为**推断**。
