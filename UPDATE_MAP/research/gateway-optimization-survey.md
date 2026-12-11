# 调研：别人的 AI 网关怎么优化（以及哪些做法不适用）

> **结论**：公开基准里最一致的结论不是"Rust 一定快"，而是——
> **① 单线程运行时在高并发下会排队到几百毫秒；② 每请求的同步 I/O 和日志是主要开销；③ 语言只决定上限，架构决定实际。**
> 对本项目：先做 v0.14 的 8 项去阻塞，再考虑 v0.18 的 Rust 数据面。

调研时间：2026-12。所有外部数字均标注来源与测量条件；**不同基准的绝对数字不可直接横向比较**。

---

## 1. 先看三组可复现数据

### 1.1 同一个网关，三种语言（Langfuse，2026-11）

条件：2 vCPU / 4 GiB，同一压测器、同一上游，每个网关做同样的工作（解析 Key、转发、统计 token）。

| 指标 | Rust（axum/tokio） | Node.js（Hono） | Python（FastAPI） |
|---|---|---|---|
| 持续流式 req/s（错误 <0.1%） | **964** | 127 | 100 |
| Node 双副本（各 1 vCPU） | — | 211 | — |
| 100 并发流下附加 TTFT（中位） | **3.2 ms** | **734 ms** | 729 ms |
| 附加 TTFT P99 | **15.7 ms** | 1,166 ms | 1,668 ms |
| 单请求时（无并发）附加 | 6–17 ms | 6–17 ms | 6–17 ms |

来源：[Designing the Langfuse AI Gateway](https://langfuse.com/blog/2026-11-11-building-the-langfuse-ai-gateway)

**这张表最重要的不是 964 vs 127，而是最后一行**：单请求时三者几乎一样。
差距全部来自**排队**——Node 的单线程事件循环、Python 的 GIL，在并发下把 CPU 工作串行化了。
作者的原话是："每个请求需要做同样的工作，额外的时间是在排队。"

> 对号入座：我们的网关正是 Node 单进程，且每请求还有同步 SQLite 读写——排队点比 Langfuse 更多。

### 1.2 AI 网关横评（On the Bench，2026-12）

条件：AWS m7g.4xlarge（Graviton3，16 核），网关固定 4 核，同一 mock 上游，c=8 测 CPU/请求。

| 网关 | 语言 | CPU/请求 | 附加时延 P50 | 附加时延 P99 |
|---|---|---|---|---|
| Busbar（基准方，也是参赛者） | Rust | 69 µs | 78 µs | 89 µs |
| APISIX | Lua/C（OpenResty） | 186 µs | 179 µs | 340 µs |
| Kong | Lua/C | 221 µs | 213 µs | 410 µs |
| LiteLLM · Rust | Rust | 273 µs | 249 µs | 279 µs |
| Higress | Go（Envoy） | 709 µs | 718 µs | 943 µs |
| LiteLLM · Python | Python | **8.6 ms** | **8.5 ms** | **9.5 ms** |
| One-API | Go | 未测 | **34 ms** | **590 ms** |

来源：[On the Bench · Gateways](https://onthebench.ai/gateways/performance)、[CPU 图](https://onthebench.ai/gateways/charts)

**两个反直觉的点**：

1. **Go 的 One-API 比 Python 的 LiteLLM 慢 4 倍**（P50 34 ms vs 8.5 ms）。语言不是决定因素，
   每请求做什么（写日志、查库、同步调用）才是。One-API 的实现会在请求路径上做较多同步工作。
2. **Rust 与 Lua/C 的差距只有 2–3 倍**，不是数量级；到了百万级 rps 才由架构与内核主导。

> 对号入座：我们的短请求实测 3,558 req/s（约 280 µs/请求），已经优于 LiteLLM Python，
> 说明"Node 慢"不是当前的痛点；痛点是我们额外加的同步 DB 写。

### 1.3 合成基准：Rust vs Node 的"纯框架"差距（Sharkbench，2025-08）

Ryzen 7 7800X3D，Docker/Linux，hello-world 级处理器：

| 框架 | req/s | 时延 |
|---|---|---|
| Actix / Hyper / Axum / Rocket | 18,047–21,965 | 1.4–1.7 ms |
| Fastify / Koa / Express | 5,766–9,340 | 3.4–5.5 ms |

来源：[Rust vs Node.js: backend benchmark and latency](https://aurabase.cloud/blog/rust-vs-nodejs-latence)（转引 Sharkbench）

纯转发场景差距 2–3.5 倍；Langfuse 的 7.6 倍来自"Node 只用 1 核 + 每请求 CPU 工作"的叠加。
**结论**：语言收益随"每请求 CPU 工作量"增大而增大；我们的瓶颈恰好是 CPU 上的 DB 与 JSON，而不是语言本身。

---

## 2. 通用代理的性能排序（作为参照系）

| 基准 | 结论 |
|---|---|
| [SBproxy 横评](https://raw.githubusercontent.com/soapbucket/sbproxy/857c2df330d89df352ddc9cc869a05ed7384a89a/BENCHMARK.md)（2026-07） | 纯反向代理：nginx / HAProxy 仍最快，其后是 Kong、Envoy、Traefik、Caddy；专用 AI 网关在中游 |
| [Tako 的 HTTPS 基准](https://github.com/tako-sh/tako/blob/915d1fb3724fa7799d6d60e53e8f3e247b84e603/website/src/content/blog/tako-vs-envoy-caddy-haproxy-nginx-https-proxy-benchmarks.md)（2026-06） | 2 vCPU 小机器上 nginx/HAProxy 仍是吞吐冠军；TLS 终结会吃掉 30%+ CPU |
| [Titanium Web Proxy 对比](https://github.com/justcoding121/titanium-web-proxy/blob/d61652b353f78433ea1e8f04d039201b82261431/wiki/Performance.md) | 同一请求形状下 nginx/HAProxy/Envoy/YARP 差距在 1.2 倍内；**配置与缓冲策略**比实现语言影响更大 |

**对我们的意义**：如果客户已有 Nginx/HAProxy/云 LB，**让它做 TLS 与健康检查**，
网关专注业务计量与协议转换——这比把网关写成 Rust 更省事，也更符合"不重复造轮子"的定位（见 `docs/design.md` §6）。

---

## 3. 别人踩过的坑（可直接避）

### 3.1 Node 单线程：CPU 工作会阻塞所有流

Node 官方文档明确：

- `JSON.parse` / `JSON.stringify` 是 O(n)，但常数很大；官方示例里 50 MB 字符串的 `stringify` 约 0.7 s、`parse` 约 1.3 s；
- 同步的 `crypto` / `zlib` / `fs` API 会阻塞事件循环，服务端不应使用；
- 复杂正则可能触发 REDOS，被一个恶意输入打死。

来源：[Don't Block the Event Loop](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)

**我们的现状**：`readBody` 全量进内存后 `JSON.parse`（[common.mjs:7-33](../../src/api/common.mjs#L7-L33)），
且 `node:sqlite` 是同步 API，每请求多次调用。这不是"理论风险"，是正在发生的事。

### 3.2 内存不可预测 → 容器被杀 → 所有流一起断

Langfuse 的观察：Node 与 Python 的 GC/分配器不会在请求结束时立刻归还内存；
突发流量下进程内存高于"当前在途请求所需"，一旦超过容器限制就被 OOM kill，**该进程上所有流同时中断**。

**对策**：显式内存预算（每流 ≤256 KB）、连接/在途上限、慢客户端快速断开、RSS 告警。
不要指望 GC "自己会降下来"。

### 3.3 网关自己成为瓶颈却没被发现

常见原因：每请求写一条日志到磁盘、每请求查一次数据库、每请求更新一次 `last_used_at`、
健康检查做全表 `count(*)`。这些都是"看起来无害的一行代码"。

**我们的现状恰好命中 3 条**（见 [v0.14 PERF-01/02/03](../plans/v0.14-throughput.md)）。

### 3.4 健康检查的误杀

Envoy 的 outlier detection 默认值值得参考：

- `consecutive_5xx = 5`（连续 5 次 5xx 才摘）
- `base_ejection_time = 30 s`，且每次再犯翻倍，有上限
- `max_ejection_percent = 10%`（最多摘 10%，避免全摘）

来源：[Envoy Outlier Detection](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier)

**对我们的意义**：v0.16 的"单次最多摘 1 台、连续 3 次才摘、30 s 半开"就是同一思路的本土化。

### 3.5 心跳参数的行业参考

| 系统 | 心跳 | 判死阈值 | 备注 |
|---|---|---|---|
| etcd | 100 ms | 选举超时 1,000 ms（10×） | 官方建议至少 10× 以吸收抖动 |
| Cassandra | — | φ ≥ 8（约 18 s 静默） | φ-accrual 自适应 |
| SWIM / memberlist | 1 s 级 | 间接探测 + 怀疑机制 | 每成员 O(1) 带宽，可扩展到大集群 |

来源：[Failure Detection: Deciding a Node Is Dead](https://github.com/handbook-academy/engineering-handbook/blob/main/content/hld/part-3-distributed-systems-theory/08-failure-detection.md)

**对我们的意义**：内网 1 s 心跳、3 s 超时、5 s 判死是合理区间；不要照抄 etcd 的 100 ms（我们不需要那么快，
也不该承担那个流量与误判率）。见 [heartbeat-protocol.md](../design/heartbeat-protocol.md)。

---

## 4. 可以直接抄的 8 个做法

按"投入产出比"排序，均已映射到本项目的任务号：

| # | 做法 | 别人怎么做 | 我们怎么做 | 对应任务 |
|---|---|---|---|---|
| 1 | **热路径零同步 I/O** | 网关把日志/计费异步批量写；Envoy 只在内存计数 | 鉴权缓存、`touch/last_used` 批量、flush 事务化 | PERF-01/02 |
| 2 | **健康检查轻量化** | 探针只做"能不能服务"，不查业务统计 | `/readyz` 只 `select 1` | PERF-03 |
| 3 | **注册表内存快照** | 控制面下发快照，数据面零查库 | 版本号 + 快照 | PERF-04 |
| 4 | **大 body 不占主线程** | Rust 天然多线程；Node 网关用 worker 池 | >128 KB 交 worker | PERF-07 |
| 5 | **连接复用** | 所有代理都维护 upstream keep-alive 池 | 显式连接池与超时 | PERF-12 |
| 6 | **指标基数受控** | 生产网关用路由模板做标签 | `/proxy/{service}` 而非原始路径 | PERF-09 |
| 7 | **限流 O(1)** | GCRA / 令牌桶，单键常数内存 | 替换滑动窗口数组 | PERF-10 |
| 8 | **无状态 + 共享存储** | 主流网关都是无状态，会话放 Redis/PG | v0.15 落地 | DIST-01 |

---

## 5. 不该照抄的

| 不抄 | 原因 |
|---|---|
| 插件体系 / WASM 扩展（Envoy、APISIX） | 我们只有单局点、少量定制需求，插件框架的复杂度远大于收益 |
| 服务网格 / sidecar（Istio） | 客户不装 K8s，NPU 侧不允许放组件（V0.1 定位） |
| 完整 L7 特性（重试风暴、熔断矩阵、流量镜像） | 需求未验证；先把基础时延与可用性做好 |
| 自研 HTTP/2、HTTP/3 栈 | Node 内置够用；等入口真需要多路复用时再评估 |
| 全量 Rust 重写 | 见 [ADR-001](adr-001-runtime-choice.md)；收益与成本不匹配当前阶段 |
| 跨机房多活 | 当前交付形态是单局点；跨机房是另一个量级的工程 |

---

## 6. 调研结论

1. **时延随压力上升的机制是排队，不是"代码慢"**；降低每请求的临界区长度（同步 I/O、JSON、DB）比换语言有效得多。
2. **语言收益有上限**：纯转发 2–3.5 倍，叠加"每请求 CPU 工作"才到 7 倍；我们的工作正在被移出主线程，收益会递减。
3. **不要重复造基础设施**：TLS、健康检查、限流可以交给 Nginx/云 LB；网关守住"计量 + 协议转换 + 路由"。
4. **可用性靠"检测 + 摘除 + 演练"**，不靠"多起两个进程"；参数照抄行业默认值（5 次/30 s/10% 上限）。
5. **保留换语言的门**：量化触发条件写在 ADR，到了再评估，避免"永远在重写"或"永远不重写"两种极端。

---

## 7. 来源清单

| 来源 | 用途 | 链接 |
|---|---|---|
| Langfuse AI Gateway 设计 | 三语言对比、Node/Python 排队、内存 OOM | [langfuse.com](https://langfuse.com/blog/2026-11-11-building-the-langfuse-ai-gateway) |
| On the Bench 网关横评 | CPU/请求、附加时延、One-API 反例 | [onthebench.ai](https://onthebench.ai/gateways/performance) |
| Sharkbench（转引） | 纯框架吞吐差距 | [aurabase.cloud](https://aurabase.cloud/blog/rust-vs-nodejs-latence) |
| Node.js 官方 | 事件循环阻塞、JSON 成本、REDOS | [nodejs.org](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop) |
| Envoy 文档 | outlier detection 默认值 | [envoyproxy.io](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier) |
| 故障检测综述 | etcd / Cassandra / SWIM 参数 | [engineering-handbook](https://github.com/handbook-academy/engineering-handbook/blob/main/content/hld/part-3-distributed-systems-theory/08-failure-detection.md) |
| SBproxy 基准 | 通用代理排序 | [GitHub](https://raw.githubusercontent.com/soapbucket/sbproxy/857c2df330d89df352ddc9cc869a05ed7384a89a/BENCHMARK.md) |
| Tako HTTPS 基准 | TLS 成本、小机器基准 | [GitHub](https://github.com/tako-sh/tako/blob/915d1fb3724fa7799d6d60e53e8f3e247b84e603/website/src/content/blog/tako-vs-envoy-caddy-haproxy-nginx-https-proxy-benchmarks.md) |
| Titanium 代理对比 | 配置比语言更影响结果 | [GitHub](https://github.com/justcoding121/titanium-web-proxy/blob/d61652b353f78433ea1e8f04d039201b82261431/wiki/Performance.md) |

> 外部基准均为第三方数据，测量条件不同，不可直接与本文档的实测数字混用；
> 引用时只用于说明**趋势与量级**，不作为本项目的验收依据。
