# **LiteLLM vs Ascend Smart Gateway**

我通过 GitHub 读取了你的 [Ascend-Smart-Gateway](https://github.com/HaoYu2024/Ascend-Smart-Gateway?utm_source=chatgpt.com) 仓库。当前 README 标注版本为 **V0.13.4**，已经不是此前讨论的 v0.1 原型，而是一套具备独立部署、协议转换、密钥治理、请求计量、SLA 分析和应急容灾能力的网关。

**我的初步判断是：没有必要放弃 Ascend Smart Gateway，直接迁移到 LiteLLM。** 两者确实存在大量功能重叠，但产品设计目标已经出现明显分化。

> **分工**：本文负责**对比、评分、是否继续自研的判断与源码审查清单**；
> 可借鉴项的可执行清单（人日、落点、进哪个版本）见 [litellm-borrowables.md](litellm-borrowables.md)。

## **LiteLLM**

通用型 AI Gateway

核心目标

**统一访问全球模型服务**

主要优势

多供应商生态、复杂路由、企业级权限与预算管理

典型场景

公有云、混合云、大型 AI 应用平台

## **Ascend Smart Gateway**

轻量型私有算力运营网关

核心目标

**让私有推理算力可观测、可运营**

主要优势

零 npm 依赖、离线交付、业务级计量、推理体验分析

典型场景

昇腾、政企内网、高校、独立算力中心

## **1. 基础架构对比**

| 维度           | LiteLLM                | Ascend Smart Gateway |
| ------------ | ---------------------- | -------------------- |
| 主要语言         | Python，主分支引入 Rust 核心   | JavaScript / Node.js |
| 运行依赖         | Python 生态及相关组件         | 零第三方 npm 运行依赖        |
| 最小部署         | SDK 或 Proxy            | Node.js 22.5+        |
| 默认本地数据库      | 完整持久化网关通常使用 PostgreSQL | 内置 SQLite            |
| Redis        | 可选，用于部分缓存和分布式能力        | 不需要                  |
| Docker       | 支持                     | 支持，但非必须              |
| Windows 裸机交付 | 可以部署，环境相对复杂            | 专门设计便携运行时            |
| 离线交付         | 需要准备依赖或镜像              | 支持自包含 ZIP 包          |
| 前端           | 完整管理 UI                | 原生 JS、HTML、SVG       |
| 开发成熟度        | 大规模社区项目                | 早期独立项目               |
| 许可证          | 开源核心＋商业功能              | 自定义非商业许可             |

Ascend Smart Gateway 的一个重要优势是 **KISS 架构**：不需要在客户局点额外引入 Python、Redis、PostgreSQL 或 Kubernetes，就能部署基础网关及管理看板。

对于隔离网络、权限受限、环境难以变更的昇腾局点，这并不是一个无关紧要的优势。

## **2. 功能覆盖度对比**

以下区分实际已经存在的代码、预留接口和未来规划，不将路线图上的功能当作已实现功能。

| 功能             | LiteLLM         | Ascend Smart Gateway      |
| -------------- | --------------- | ------------------------- |
| OpenAI API     | 成熟              | 已实现                       |
| Anthropic API  | 成熟              | 已实现                       |
| 双向协议转换         | 成熟，多供应商         | 已实现，两套协议                  |
| Responses API  | 支持              | 直通                        |
| Embedding      | 支持              | 支持                        |
| 通用 HTTP 转发     | 支持              | 支持白名单                     |
| MCP Gateway    | 支持              | 未见实现                      |
| A2A Gateway    | 支持              | 未见实现                      |
| API Key 签发与吊销  | 支持              | 支持                        |
| 租户、用户、业务三级归属   | 支持类似机制，部分企业功能收费 | 原生设计                      |
| 自助申请密钥         | 支持相关管理流程        | 一次性邀请码                    |
| Token 计量       | 支持              | 支持                        |
| Token 估算与真实值区分 | 有相关机制           | 显式标记 observed / estimated |
| 金额计费及预算控制      | 成熟              | 尚不完整                      |
| RPM 限流         | 支持              | 支持                        |
| TPM 限流         | 支持              | 尚不完整                      |
| 并发限制           | 支持              | 支持                        |
| 加权负载均衡         | 支持              | 支持                        |
| 自动故障摘除         | 支持              | 支持                        |
| 请求失败后跨端点重试     | 成熟              | 相对有限                      |
| 智能模型分配         | 支持，部分为增值功能      | 规划中                       |
| Batch API      | 支持              | 暂未实现                      |
| Guardrails     | 成熟              | 未见完整实现                    |
| 分布式部署          | 成熟              | 规划中                       |
| 多数据源看板         | 支持多种外部集成        | 已有数据源抽象                   |
| 应急密钥自动分发       | 未发现同类内置方案       | 已实现                       |

LiteLLM 已经支持超过100种模型服务供应商、复杂的路由策略、预算管理、MCP 和 A2A 网关。但其 Project 管理等部分功能需要企业版许可，Auto Router 也有增值功能。

[image](https://www.google.com/s2/favicons?domain=https://docs.litellm.ai\&sz=32)

LiteLLM+4



所以不能简单地认为 LiteLLM 的所有功能都可以免费替代现有项目。

## **3. 算力监控能力：Ascend Smart Gateway 的差异化方向**

这是我认为你的项目最值得继续发展的部分。

| 监控维度         | LiteLLM      | Ascend Smart Gateway |
| ------------ | ------------ | -------------------- |
| 请求量、Token    | 强            | 强                    |
| API 消费金额     | 强            | 较弱                   |
| 业务维度算力归属     | 支持           | 原生支持                 |
| TTFT         | 支持           | 支持                   |
| TPOT         | 可通过相关指标及扩展实现 | 内置计算                 |
| ITL          | 需核实具体集成      | 内置流事件间隔统计            |
| 用户体验下钻       | 支持相关日志及集成    | 专门设计                 |
| 物理服务器归属      | 可通过标签扩展      | 原生数据模型               |
| vLLM 引擎指标采集  | 可外部集成        | 内置采集                 |
| MindIE 指标采集  | 需要适配         | 已有适配代码，需实测           |
| KV Cache 使用率 | 需要引擎侧集成      | 内置部分指标解析             |
| 引擎排队情况       | 需要引擎侧集成      | 内置采集                 |
| NPU Exporter | 需要外部集成       | 可选采集模块               |
| 请求级物理算力归因    | 未直接实现        | 未直接实现                |

LiteLLM 本身的可观测能力并不弱，官方支持 Prometheus、TTFT、缓存统计、日志、分布式追踪及外部可观测平台。

[image](https://www.google.com/s2/favicons?domain=https://docs.litellm.ai\&sz=32)

LiteLLM+2



但是两者的观察视角不同：

**LiteLLM**

用户 / API Key

请求 / Token

模型供应商

**费用与服务质量**

**Ascend Smart Gateway**

租户 / 用户 / 业务

请求 / Token / 体验

模型 / 端点 / 服务器

**推理算力运营**

我检查了你的 [`src/monitor.mjs`](https://github.com/HaoYu2024/Ascend-Smart-Gateway/blob/main/src/monitor.mjs?utm_source=chatgpt.com) 和 [`src/observability/prometheus.mjs`](https://github.com/HaoYu2024/Ascend-Smart-Gateway/blob/main/src/observability/prometheus.mjs?utm_source=chatgpt.com)，确认引擎指标采集并非只是 README 上的描述，而是确实存在相应实现。

这意味着后续可以围绕以下问题建立差异化能力：

- 某个业务为什么消耗了大量 Prefill 算力？
- 某台910B服务器为什么 TTFT 持续恶化？
- 哪些智能体产生了大量重复上下文，却没有命中 Prefix Cache？
- 哪些业务适合从27B模型迁移到2B蒸馏模型？
- 增加算力卡、启用PD分离、调整量化方式，哪个更能改善用户体验？

这些才是私有化算力运营真正需要回答的问题。

## **4. 性能对比**

你的仓库中已经有较详细的[性能测试报告](https://github.com/HaoYu2024/Ascend-Smart-Gateway/blob/main/docs/performance.md?utm_source=chatgpt.com)。

### **Ascend Smart Gateway 已披露压测结果**

纯网关路径吞吐

# **3,558**

请求/秒

网关附加时延 P95

# **3.03 ms**

历史直连对照测试

1,000 并发长流内存

# **320 MB**

RSS

短时长流并发验证

# **2,000**

在途请求，零失败

#### **长流并发与请求吞吐**

0306090120500 并发1000 并发2000 并发

模拟上游，每次生成约11秒。数据来自仓库报告，未经独立复测。

| 性能维度    | LiteLLM       | Ascend Smart Gateway |
| ------- | ------------- | -------------------- |
| 单进程轻量化  | 较强            | 设计优势                 |
| 基础代理性能  | 强             | 强                    |
| 大规模横向扩展 | 优势明显          | 尚待实现                 |
| 长流内存控制  | 成熟            | 已有背压机制               |
| 数据库写入   | PostgreSQL 体系 | SQLite 批量事务          |
| 多实例一致性  | 支持相关方案        | 当前主要依赖单节点            |
| 离线低资源部署 | 支持            | 架构更简单                |

**目前没有证据能够证明你的网关比 LiteLLM 更快。** 两者的压测环境、请求类型、数据库操作、并发条件均不同。

不过，对于单机8卡910B乃至几十台昇腾服务器的推理集群，当前网关的处理能力很可能已经足够，继续单纯追求 RPS 的边际收益未必很高。

## **5. 源码审查中发现的几个问题**

这部分比增加新功能更值得优先处理。

| 优先级 | 问题                            | 建议                 |
| --- | ----------------------------- | ------------------ |
| P0  | 引擎直方图直接计算累计分位数                | 改成时间窗口增量统计         |
| P0  | SSE 事件间隔不一定等于真实 ITL           | 区分事件间隔与真实 Token 间隔 |
| P0  | 同步 SQLite 写入可能阻塞 Node.js 事件循环 | 将写入移至独立 Worker     |
| P0  | 异常退出可能丢失内存队列中的计量记录            | 增加有界队列及持久化机制       |
| P0  | 应急邮件发送上游真实 Key                | 改为短期、有限权限应急凭据      |
| P1  | 端点选择与重试策略不够完善                 | 参考 LiteLLM Router  |
| P1  | PostgreSQL/MySQL 尚未提供完整内置驱动   | 完成生产级存储适配          |
| P1  | MindIE 指标名及单位映射需验证            | 建立版本化指标适配器         |
| P1  | 管理令牌生命周期与会话安全                 | 增加有效期、轮换与登录保护      |

> **裁决记录（2026-12）**：其中"应急邮件发送上游真实 Key"一条已单独决策——**保留真实 Key**
> （网关挂掉时只剩原始端口 + Key 可用，短期凭据无法离线兑换），但补齐"有限权限 + 一次性 +
> 双通道告警 + 轮换提醒 + 审计"等补偿控制，见 [design/emergency-key-policy.md](../design/emergency-key-policy.md)。
> 其余项的落点：端点选择与重试 → v0.15 BRW-04；计量丢失 → BRW-11；指标与分位数 → v0.13 OBS + BRW-02；
> SQLite 阻塞 → v0.14 PERF；PG 驱动 → v0.15 DIST-02；MindIE 指标映射 → BRW-08。

### **特别值得关注：引擎指标准确性**

在 [`prometheus.mjs`](https://github.com/HaoYu2024/Ascend-Smart-Gateway/blob/main/src/observability/prometheus.mjs?utm_source=chatgpt.com) 中，当前代码直接从累积 histogram bucket 中计算 P50、P95。

这可能带来三个问题：

1. 算出来的是引擎启动以来的累计分布，而不是最近5分钟的分布。
2. 多个具有不同标签的 histogram 可能被错误混合。
3. 当局点模型性能突然恶化时，历史数据可能掩盖当前异常。

此外，当前 TTFT 和 ITL 的归一化映射主要使用 vLLM 指标名，MindIE 的实际覆盖程度还需要进一步验证。

这些问题不解决，可能影响客户根据看板作出的扩容判断。

### **SQLite 异步写入并不等于非阻塞写入**

你的 [`metering.mjs`](https://github.com/HaoYu2024/Ascend-Smart-Gateway/blob/main/src/metering.mjs?utm_source=chatgpt.com) 已经实现了内存入队、200ms批量落库和失败重试。

但是批量事务仍在主线程同步执行，而且数据库持续失败时，队列可能不断增长。

建议保持零依赖，但使用 Node.js 内置的 `worker_threads` 将 SQLite 写入隔离出去。

这样既不需要引入 Redis，又可以避免磁盘抖动影响大量长流请求。

## **6. 综合能力评分**

LiteLLM

Ascend Smart Gateway

API 生态兼容

10

6

离线轻量交付

7

10

租户及业务治理

9

8

推理引擎感知

5

7

模型路由与调度

10

4

分布式高可用

9

3

昇腾局点适配设计

5

8

二次开发可控性

7

9

安全成熟度

8

5

社区及维护生态

10

2

10分制主观工程评估，以昇腾私有化交付为背景，并非第三方基准测试。

## **7. 是否应该继续开发自己的网关？**

我认为应该，但应该改变竞争方向。

不建议将 Ascend Smart Gateway 发展成另一个 LiteLLM。没有必要自行适配100多家模型供应商，也没有必要重复构建一套复杂的云端模型生态。

建议支持两种运行模式。

### **模式 A：纯私有化轻量部署**

客户应用 / 智能体

**Ascend Smart Gateway**

计量 · 治理 · 体验分析

MindIE Motor / vLLM-Ascend

昇腾算力池

适合高校、政企、内网及独立算力中心。

### **模式 B：混合模型生态部署**

客户应用 / 智能体

**Ascend Smart Gateway**

统一业务身份及算力运营

MindIE Motor

本地昇腾模型

**LiteLLM**

外部商业模型

LiteLLM 作为可选供应商适配层，而非整个系统的强制依赖。需要避免双重计量、重试放大及重复限流。

## **8. 下一阶段建议的发展路线**

| 版本    | 核心建设内容             | 参考或复用对象                |
| ----- | ------------------ | ---------------------- |
| V0.14 | 指标准确性、计量可靠性、事件循环优化 | Prometheus、Node Worker |
| V0.15 | 分布式部署、共享数据库、全局限流   | LiteLLM                |
| V0.16 | 引擎感知路由、KV Cache 感知 | MindIE Motor           |
| V0.17 | 昇腾算力消耗估算与归因        | NPU Exporter、msProf    |
| V0.18 | 基于任务难度的模型选择        | LiteLLM Auto Router    |
| V0.19 | 智能任务聚合、离线任务调度      | 推理引擎 Batch 能力          |
| V0.20 | 智能体自动部署与模型服务发现     | ModelMate、现有 Subskills |
| V0.21 | 自动化模型蒸馏与训推闭环       | Twinkle、LLaMA-Factory  |

尤其值得研究的是 V0.17：**算力消耗归因**。

Token 数量并不等于算力消耗。百万 Token 的短文本分类与百万 Token 的长上下文推理，消耗的物理资源可能差别巨大。

可以逐渐建立：

\\[ \widehat C\_{\text{request}}= C\_{\text{prefill}}+ C\_{\text{decode}}+ C\_{\text{cache}} \\]

结合模型架构、输入长度、输出长度、缓存命中、量化方式、实测吞吐以及硬件利用率，估算每个业务实际占用了多少 NPU 卡秒。需要注意，在 continuous batching 环境中，这只能是经过标定的归因估算，而不是天然精确的物理计量。

如果这套能力做出来，你的项目就不只是一个 LiteLLM 的轻量替代品，而是一个真正面向昇腾的算力运营系统。

## **9. 最终评价**

| 产品定位             | 适合程度   |
| ---------------- | ------ |
| LiteLLM 的全面替代品   | 不建议    |
| 轻量私有化 AI Gateway | 适合     |
| 昇腾推理体验监控平台       | 非常适合   |
| 昇腾算力运营平台         | 值得重点发展 |
| 智能化训推一体管理平台      | 长期潜力方向 |

另外有两个需要注意的事项：

你的仓库目前采用[自定义非商业许可](https://github.com/HaoYu2024/Ascend-Smart-Gateway/blob/main/LICENSE.md?utm_source=chatgpt.com)，客户商业交付需要明确授权及知识产权归属。同时仓库中包含一个约16MB的 `data/cases/case.db`，我没有检查其内部记录，建议确认其中不存在真实客户数据、凭据或其他敏感信息。

本次比较读取了 README、完整文件树、关键模块源码、性能及安全报告，并核对了 LiteLLM 官方文档，但没有实际运行两个项目进行同环境 A/B 测试。

**我建议把 Ascend Smart Gateway 的发展目标从 AI Gateway 转变为 Ascend Compute Operations Gateway（昇腾算力运营网关）。**

LiteLLM 解决的是如何调用模型，而你的项目更应该解决的是：一批昂贵的昇腾算力被谁使用、如何使用、使用效率如何，以及下一步如何优化。