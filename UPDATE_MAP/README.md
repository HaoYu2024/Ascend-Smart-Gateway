# UPDATE_MAP · 演进计划（v0.13 → v0.28）

> 这个目录只回答**还没做的事**：为什么做、怎么做、做到什么程度算完。
> 已经做完的事在 `docs/`（现状）与 `VERSION_HISTORY.md`（历史）里，两边不重复。

- 当前已发布基线：**V0.11**（74 项自动化测试 + 38 项安全测试），**V0.12** 数据 Pipeline 优化完成
- 本文档集覆盖的时间窗：**2026-12 → 2027-Q2**
- 触发本次规划的风险：**高业务压力下时延升高；单节点是单点故障；1000 人之后缺少可扩展路径；纳管范围靠人工登记**

---

## 0. 一页结论

### 0.1 先纠正一个前提

现有网关是 **Node.js 24（零 npm 依赖 + 内置 `node:sqlite`）**，不是 Python。
如果"Python 迁移到 C/Rust"指的是 LiteLLM 那类 Python 代理，本文的对比一并覆盖（见 [ADR-001](research/adr-001-runtime-choice.md)）；
如果指的是"把整个网关重写成 Rust/C"，结论是：**现在不做，留出触发条件与渐进路径**。

### 0.2 压力下时延升高的真实原因

不是"转发代码慢"，而是**所有请求在同一个事件循环上排队**，而排队点上还挂着同步磁盘 I/O：

| # | 证据（代码位置） | 压力下的后果 |
|---|---|---|
| 1 | 每请求执行 **6–7 次同步 SQLite 读 + 3 次同步写**：`authenticateKey` 读 4 张表（[repo.mjs:408-465](../src/repo.mjs#L408-L465)）；`resolveModel`/`pickEndpoint` 各读一次端点表；`touchApiKey`（[client.mjs:109](../src/api/client.mjs#L109)）、`pickEndpoint` 的 `last_used_at`（[repo.mjs:630-651](../src/repo.mjs#L630-L651)）、`recordEndpointResult`（[client.mjs:380](../src/api/client.mjs#L380)）每请求各写一次 | SQLite 单写者 + WAL 提交，写入串行化；请求越密，单次提交越慢，尾部时延被放大 |
| 2 | `/readyz`、`/metrics` 每次调用做 **8 个 `count(*)`**，其中 `request_logs` 会随流水增长线性变慢（[repo.mjs:1297-1308](../src/repo.mjs#L1297-L1308)、[server.mjs:79-93](../src/server.mjs#L79-L93)） | K8s/负载均衡每几秒探一次，就每几秒制造一次事件循环停顿；数据越多越明显 |
| 3 | 请求体先整体读入内存再 `JSON.parse`，上限 8 MB（[common.mjs:7-33](../src/api/common.mjs#L7-L33)）；Agent 请求常带完整上下文 | `JSON.parse` 是同步的，解析期间**所有**在途流都不转发（Node 官方文档给过 50 MB JSON 解析 1.3 s 的示例） |
| 4 | 单进程 = 单核。Node 的 JS 只跑在一个线程上 | 4 核机器只用到 1 核；加机器前先被单核天花板卡住 |
| 5 | 指标以原始 URL 路径为标签（[server.mjs:150](../src/server.mjs#L150)、[server.mjs:159](../src/server.mjs#L159)） | `/proxy/*` 任意路径会持续产生新时间序列，内存与 `/metrics` 渲染成本单调增长 |

来源：[docs/performance.md](../docs/performance.md) 的实测（1000 在途长流 82.2 req/s、RSS 320 MB）说明**网关还能扛**，
但它没有解释"再加人就掉"的机制。上面的 1–3 条才是机制。

### 0.3 关于"要不要改成 Rust/C"的结论

| 选项 | 结论 | 理由（数据见 [调研报告](research/gateway-optimization-survey.md)） |
|---|---|---|
| 继续 Node.js | **v0.13–v0.16 主线，先做** | 当前瓶颈是同步 I/O 与单进程，不是语言；这些改完仍有 2–3 倍空间，成本最低 |
| 全量重写 Rust | **不在当前路线，设触发条件** | Langfuse 2 vCPU 基准确认空载转发 Node 127 vs Rust 964 req/s，但我们的长流是 IO-bound；重写 3–6 人月且要重跑全部协议/安全验证 |
| 改 Go | 不推荐 | 同为 Go 的 One-API 在独立基准里 p50 附加时延 34 ms，说明**架构决定时延，语言只决定上限** |
| 改 C | 排除 | 内存安全与开发效率代价，收益不如 Rust |

**真正该做的顺序**：把阻塞点移出事件循环 → 用满多核 → 多实例 → 消除单点 → 最后才讨论数据面换语言。
每一道"要不要重写"的量化门槛写在 [ADR-001](research/adr-001-runtime-choice.md#5-决策触发条件何时重新评估)。

### 0.4 目标状态

| 能力 | 现在（V0.11/0.12） | v0.26 目标 |
|---|---|---|
| 单实例长流吞吐 | 82 req/s @ 1000 在途 | **≥ 250 req/s @ 3000 在途** |
| 短请求吞吐 | 3,558 req/s @ 100 并发 | ≥ 6,000 req/s（4 vCPU） |
| 网关附加时延 | P50 1.55 ms / P95 3.03 ms（低载） | P95 ≤ 10 ms @ 1000 在途；P99 ≤ 20 ms |
| 事件循环延迟 | 未测量 | P99 ≤ 20 ms，且进 `/metrics` |
| 实例数 | 1（单点） | ≥ 3，任意 1 台故障不影响成功率 |
| 存储 | 单机 SQLite | PostgreSQL 主备（或 SQLite→PG 兼容层） |
| 集群感知 | 无 | 心跳 + 成员视图 + 自动摘除 |
| 可用性 | 单点，无 SLA | 99.95%（月度），MTTR ≤ 5 min |
| 容量结论 | 1000 人（约 20%–60% 余量） | 5000–10000 人，容量可预测 ±20% |

### 0.5 v0.20 自主纳管（一句话）

网关要"自己知道该管谁"：定时任务或本地 subskill 探测设备、容器与模型服务 → 生成候选 → 管理员审批 → 写入注册表。
**默认 L0 零登录**——智能体不登录服务器，只跑探针脚本、只经 API 改本地 `gateway.db`；
L1 本地代理 / L2 受限 SSH / L3 Break-glass 逐级显式授权，全部由契约层约束。
支持 docker / k8s / nerdctl / 裸金属，且**全部能力都能在 HTML 里完成**，智能体只是可选加速器。
见 [v0.20 计划](plans/v0.20-autonomous-onboarding.md)。

### 0.6 v0.21 容错与路由治理（一句话）

在现有"加权轮询 + 连续失败摘除"之上，补一条有顺序的失败流水线：
**错误分类 → 带预算与抖动的重试 → 熔断快速失败 → 显式 Fallback 链 → 路由优先级（deny 优先）**，
并把"重试几次、为什么切走、最终命中谁"写进流水。全部在内存 + SQLite 内完成，**不新增任何外部依赖**；
单机无 Redis 也完整可用。它既提升可用性，也为 v0.30 智能选路提供决策轨迹与失败归因。
见 [v0.21 计划](plans/v0.21-fault-tolerance.md)。

### 0.7 外部对标（一句话）

对标 ModelScope **Twinkle**、Rust 网关 **GPROXY** 与 **LiteLLM** 后，结论是**借架构纪律、不借功能面**：
11 项借壳项（约 17 人日，零新增依赖）已作为 **v0.15 的 A 线"一致性地基"** 写进计划，
B 线（PG/Redis 多实例）按档位 C 触发。落地设计见 [v0.15 计划](plans/v0.15-distributed.md) §3.10；
取舍理由见 [对标一](research/reference-projects-borrowables.md) 与 [对标二](research/litellm-borrowables.md)。

### 0.8 产品分支：Lite / Pro（**已暂缓，2026-12**）

两分支方案（Lite = 当前 Node + SQLite，Pro = LiteLLM + 算力经营层）**暂缓执行**，先让当前产品成熟；
主线、版本表、人力估算都不变。重启判据（产品/能力/市场/组织四条，满足任意 2 条）与
暂缓期间"不做什么/可做什么"见 [ADR-002 §12](research/adr-002-two-editions.md)。

### 0.9 v0.16 智能调度基建（一句话）

v0.16 让网关**认识请求**（场景 + 标签，含信任分层）并**能下策略**（优先级 / 分流 / 限流 + 相同请求合批），
配套策略试跑与 5 个管理页面；**标签永不产生权限**，priority/limit 只认可信标签。
"偶数批次 / 图命中"只有在我们自己打包时才成立，因此与**打包一起放 v0.17**。
见 [v0.16 计划](plans/v0.16-policy-and-metadata.md)。

---

## 1. 目录与阅读顺序

```
UPDATE_MAP/
├── README.md                        ← 你在这里（结论 + 导航）
├── ROADMAP.md                       ← 版本表、依赖、决策门、风险登记
├── VERSION_HISTORY.md               ← 已发布版本（追加，不改写）
├── plans/
│   ├── v0.13-observability.md       ← 先能测：事件循环/分段耗时/压测矩阵
│   ├── v0.14-throughput.md          ← 再去阻塞：单实例 2–3x、用满多核
│   ├── v0.15-distributed.md         ← 一致性地基（A 线）+ 分布式数据面（B 线）
│   ├── v0.16-policy-and-metadata.md ← 认识请求：场景/标签、策略中心、B1 合批（含 v0.17/18 分期）
│   ├── v0.20-autonomous-onboarding.md ← 自主纳管：发现设备/容器/服务 → 候选 → 审批
│   ├── v0.21-fault-tolerance.md     ← 容错与路由：重试/熔断/Fallback/决策轨迹
│   └── v0.26-high-availability.md   ← 最后消单点：心跳、摘除、lease、演练（原 v0.16）
├── design/
│   ├── heartbeat-protocol.md        ← 心跳报文、状态机、参数、伪代码
│   ├── capacity-and-latency-budget.md ← Little 定律、排队模型、时延预算、压测矩阵
│   ├── discovery-contract.md        ← 契约层：签名、能力令牌、命令白名单
│   ├── security-levels.md           ← L0–L3、威胁模型、20 条红队用例
│   ├── subskill-discovery.md        ← 本地 subskill 目录、CLI、证据格式、recipe
│   ├── admin-html-onboarding.md     ← HTML 纳管五个页面与 API
│   ├── emergency-key-policy.md      ← 应急 Key 为何投递真实 Key + 11 条补偿控制（已决策）
│   └── resilience-pipeline.md       ← 错误分类、熔断状态机、Fallback、路由优先级
└── research/
    ├── gateway-optimization-survey.md ← 别人怎么优化（含可复现数据与引用）
    ├── reference-projects-borrowables.md ← 对标一：Twinkle / GPROXY 的借鉴项与 P0–P2
    ├── litellm-borrowables.md         ← 对标二：LiteLLM 的度量/降级/自动路由与它的账单
    ├── reference-litellm.md           ← 对标三：LiteLLM 全面对比、评分与源码审查 P0/P1
    ├── adr-002-two-editions.md        ← Lite / Pro 两分支（已暂缓）：Pro 换底座 LiteLLM
    └── adr-001-runtime-choice.md      ← Node / Go / Rust / C 的决策记录
```

**推荐阅读顺序**

| 你是谁 | 先读 | 再读 |
|---|---|---|
| 决策者 | README §0 | ROADMAP、ADR-001 §5、[ADR-002](research/adr-002-two-editions.md)（两分支，已暂缓）、[对标一 §7](research/reference-projects-borrowables.md)（B 线档位） |
| 产品/交付 | [ADR-002 §12](research/adr-002-two-editions.md)（暂缓决定与重启判据） | [ADR-002 §5](research/adr-002-two-editions.md)（采购清单对照，仅存档）、[v0.16 §5](plans/v0.16-policy-and-metadata.md)（场景/标签契约） |
| 研发（首轮改进） | [v0.15 §3.10 借壳项](plans/v0.15-distributed.md)（BRW-01 ~ BRW-11） | 对标一 §2–§4、[对标二 §2](research/litellm-borrowables.md)（理由与反例） |
| 研发（v0.30 预研） | [对标二 §2 L-06](research/litellm-borrowables.md)（四档 + 7 维启发式） | [v0.21 §8](plans/v0.21-fault-tolerance.md)、对标二 §2 L-07（节省口径） |
| 研发（流量治理线） | [v0.16 §6–§8](plans/v0.16-policy-and-metadata.md)（策略/合批/图友好） | [v0.21 §8](plans/v0.21-fault-tolerance.md)（轨迹）、对标二 §2 L-06（启发式） |
| 研发（性能线） | v0.14 + capacity 模型 §1–2 | 调研报告 §4（可直接抄的 8 项） |
| 研发（分布式线） | v0.15 + heartbeat 协议 | v0.26 演练清单 |
| 研发（容错线） | v0.21 + resilience-pipeline | v0.15 §4（失败模式）、v0.15 DIST-06（端点健康） |
| 管理员/交付 | v0.20 + admin-html 设计 | security-levels（L0 默认细则） |
| 安全/红队 | security-levels §6–7 | discovery-contract §6 |
| 交付/运维 | v0.26 §1 单点清单 | capacity 模型 §3 容量换算 |

---

## 2. 版本号约定

- 已发布：`0.11`、`0.12`（见 [VERSION_HISTORY](VERSION_HISTORY.md)）
- 本计划使用 `0.13` 起（不占用历史号段），文件名前缀与版本号一一对应
- **`0.16`–`0.18` 是智能调度三期**（策略与元数据 → 合批与图友好 → 自适应），
  分期理由与依赖见 [v0.16 计划 §12](plans/v0.16-policy-and-metadata.md)；`0.17`/`0.18` 暂不单独建计划文件
- **原 `0.16`/`0.17`/`0.18` 已顺延为 `0.26`/`0.27`/`0.28`**：高可用等容器化与分布式就绪，容量运营等 HA 数据，
  Rust 门控让位给自适应调度；`0.19` 仍不设单独版本
- `0.28` 为可选门控项（Rust 数据面，原 `0.18`）；`0.20` 的代码落点是 `subskill/discover/`（探针与 recipe）与
  `src/discovery/`（编排、契约、审批），规划见 [v0.20](plans/v0.20-autonomous-onboarding.md)
- `0.21` 的代码落点是 `src/resilience/`（重试/熔断/Fallback/路由）与 `request_logs` 新增列；
  `0.30` 仅定位、不排期，见 [ROADMAP §9](ROADMAP.md)
- `UPDATE_MAP/v0.1/`、`UPDATE_MAP/v0.2/` 是早期留下的**空占位目录**，与本次规划无关；
  为避免歧义，本次计划全部放在 `plans/`、`design/`、`research/` 下，不再使用 `vX.Y/` 目录形式
- 每次发布后：把计划文件状态改为"已交付"，并在 `VERSION_HISTORY.md` 追加一条（只追加，不改写历史）

---

## 3. 维护规则（重要）

1. **结论先行**：每份文档第一段写"结论"，再展开论证。
2. **数字必须可复现**：写清机器、Node 版本、上游是 mock 还是真实引擎、脚本与参数。
   上游是 `scripts/mock-upstream.mjs` 的结论**只能**说明网关侧容量，不能当端到端容量。
3. **区分实测与推算**：表格里分别标注"实测 / 推算 / 目标"，不要把目标写成实测。
4. **不做的事也要写**：范围外的东西写进 ROADMAP §6，避免评审时反复拉扯。
5. **风险要落到人**：ROADMAP §5 的风险登记表必须写"触发信号 + 应对 + 谁负责"。
6. **纳管变更有证据链**：候选必须带证据哈希，应用必须写审计；智能体不得直接改注册表（只走管理 API）。

---

## 4. 与 `docs/` 的分工

| 目录 | 内容 | 时效 |
|---|---|---|
| `docs/` | 已实现的设计、API、部署、安全、实测报告 | 描述"现在的系统" |
| `UPDATE_MAP/` | 未实现的计划、设计草案、调研与决策记录 | 描述"下一步要做成什么" |
| `SKILL.md` | 智能体二次开发手册（命令、红线、验收流程） | 操作约束 |

当计划落地后：实现细节写回 `docs/`，计划文件只保留"当初为什么这么定"的结论与决策记录。
