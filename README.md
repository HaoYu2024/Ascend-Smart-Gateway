# 昇腾智能网关 · Ascend Smart Gateway

[![version](https://img.shields.io/badge/version-V0.14.0-2ea44f.svg?style=flat-square)](#15-文档索引)
[![tests](https://img.shields.io/badge/tests-237%20passed-2ea44f.svg?style=flat-square)](#13-二次开发)
[![security](https://img.shields.io/badge/security-38%20passed-2ea44f.svg?style=flat-square)](#10-安全)
[![npm deps](https://img.shields.io/badge/npm%20deps-0-blue.svg?style=flat-square)](#13-二次开发)
[![node](https://img.shields.io/badge/node-%3E%3D22.5-339933.svg?style=flat-square)](#2-30-秒跑起来)

> 给 AI 推理算力装一块「电表」和「入口」：谁在用、用在哪个业务、花了多少 Token、服务质量如何——
> 全部在一个轻量网关里完成，不改造客户模型、不装 K8s、不在 NPU 上放任何组件。

**当前版本 V0.14.0** · 237 项自动化测试 · 38 项安全测试 · 单节点实测 1,000 条在途长流零失败

![运行态势总览](resources/总览.png)

---

## 目录

1. [这是什么](#1-这是什么)
2. [30 秒跑起来](#2-30-秒跑起来)
3. [两个版本：演示版与交付版](#3-两个版本演示版与交付版)
4. [它是怎么工作的](#4-它是怎么工作的)
5. [能力清单](#5-能力清单)
6. [业务系统怎么接](#6-业务系统怎么接)
7. [API Key 与权限模型](#7-api-key-与权限模型)
8. [超参数怎么配](#8-超参数怎么配)
9. [能扛多少人](#9-能扛多少人)
10. [安全](#10-安全)
11. [应急密钥（Break-glass）](#11-应急密钥break-glass)
12. [日常运维](#12-日常运维)
13. [二次开发](#13-二次开发)
14. [交付与打包](#14-交付与打包)
15. [文档索引](#15-文档索引)
16. [常见问题](#16-常见问题)
17. [版权、使用许可与免责声明](#17-版权使用许可与免责声明)

---

## 1. 这是什么

一套部署在 **CPU 侧**、位于业务系统与推理服务之间的网关。它解决四件事：

1. **统一入口**：OpenAI 与 Anthropic 两套协议、Embeddings、通用 HTTP 转发，都从一个地址进出。
2. **算力归属**：每个请求在进入网关时就确定了「租户 / 用户 / 业务」，不再是一笔糊涂账。
3. **请求级计量**：Token、缓存命中、首字时延（TTFT）、TPOT、成功率、取消率，逐条落库。
4. **经营视角**：谁在消耗算力、哪个模型慢、哪个业务该扩容，看板上能直接回答。

它刻意**不做**的事：不接管推理引擎调度、不做模型推理、不存储业务正文（默认）、不强制容器编排。
压测与安全基线在 V0.11 补齐，三个会影响生产判断的 P1 缺陷同期修掉；V0.13.x 又补上了数据源抽象、体验下钻与密钥治理。

---

## 算力监控范围

昇腾智能网关聚焦于**请求侧体验计量**与**推理引擎 `/metrics` 指标采集**，边界明确，不越界做底层硬件与全链路运维监控。

### 能获得什么
* **单个用户的请求体验**：按租户、用户、业务维度记录单次请求的端到端体验指标，包括首字时延（TTFT）、字间耗时（TPOT）、总耗时、流式/非流式状态、请求成功率/取消率、错误归因，以及 Token 用量与缓存命中情况（精确值标记 `observed`，无返回估算值标记 `estimated`）。
* **`/metrics` 提供的引擎参数**：通过抓取上游推理引擎（如 vLLM-Ascend / MindIE）暴露的 `/metrics` 接口获取引擎侧统计参数，用于辅助观察调度、队列、延迟分布与缓存等推理运行态指标。

### 没有哪些能力
* **不采集 NPU 芯片与宿主机底层硬件指标**：不在 NPU 上部署组件，也不直接采集昇腾 NPU 算力利用率、HBM 显存带宽/温度、算子级 Profiler 明细，以及宿主机的 CPU、内存、磁盘、网卡等系统级指标。
* **不提供单次请求内部阶段拆解与全链路追踪**：不会把单次请求拆分为网络传输、网关排队、引擎队列排队、Prefill 与 Decode 的精确分步耗时，也不替代分布式链路追踪（APM / OpenTelemetry）。
* **不直接等同于物理算力核算**：网关统计的是请求、Token 与时延等业务/推理计量维度，不包含物理算力折算与计费结算逻辑。


---

## 2. 30 秒跑起来

项目没有 npm 运行依赖。启动源码需要本机安装 Node.js 22.5.0 或更高版本；也可以按[便携运行时与离线包制作指南](docs/node-runtime.md)准备本地运行时或制作自包含交付包。

```powershell
cd smart-gate            # 进入仓库根目录
.\start-local.cmd        # 本地演示版：优先用本地运行时，否则使用系统 Node.js
```

等价写法（想看清启动细节时）：

```powershell
node --no-warnings src\main.mjs --profile local
```

启动后控制台会打印：

```
监听地址   : http://127.0.0.1:3333
管理看板   : http://127.0.0.1:3333/admin/
管理员令牌 : <随机生成，也写入 data/local/admin-token.txt>
演示密钥   : data/local/api-keys.json
```

打开看板 <http://127.0.0.1:3333/admin/>，粘贴令牌即可。

### 端口规划（重要）

| 用途 | 端口 | profile | 数据库 | API Key |
|---|---|---|---|---|
| 演示 / demo 渲染 | **3333**（主） | `local` | `data/local` | 与 8080 共享同一套演示 Key |
| 演示别名 | **8080** | `local` | 同上（同一个 SQLite） | 同上 |
| 真实业务 | **3334** | `blank` | `data/blank` | **独立 Key**，与演示互不通用 |
| 压测 | **18080** | `perf` | `data/perf` | 压测专用 Key，不参与业务 |

* 3333 与 8080 只是同一个演示库的两个入口：签发/吊销 Key 在任意一边生效，另一边立即看到。
* 3334 是独立库：演示 Key 在 3334 上返回 401，3334 的 Key 在 3333 上同样 401。
* 自检命令：`node scripts/check-ports.mjs`（打印各 profile 端口、数据目录、运行状态，并实际验证 Key 共享/隔离）。
> 端口被占用时：`.\start-local.cmd --port 8081`（启动器会把参数透传给网关）。
> 如果你的机器已有 Node 24，`node src/main.mjs --profile local` 等价。
> Windows PowerShell 下 `npm` 可能被执行策略拦截，用 `npm.cmd`。

### 发一个请求

```powershell
$key = (Get-Content .\data\local\api-keys.json -Raw | ConvertFrom-Json)[0].apiKey

curl.exe http://127.0.0.1:3333/v1/chat/completions `
  -H "Authorization: Bearer $key" -H "Content-Type: application/json" `
  -d "{\"model\":\"qwen-general\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}],\"stream\":true}"
```

响应里的 `model` 永远是**逻辑模型名**；真实后端换机、换模型、换框架，业务代码不用改。

---

## 3. 两个版本：演示版与交付版

| | 本地环境版 `local` | 空白版 `blank` |
|---|---|---|
| 用途 | 演示、联调、验收预演 | 交付客户局点 |
| 数据库 | 首次启动生成 14 天约 2 万条演示流水 | 完全空库 |
| 预置 | 3 租户 / 7 用户 / 6 业务 / 6 密钥 / 6 模型 | 无，全部走初始化向导 |
| 上游 | OpenCode Zen Go（需 `.env` 填 Key） | 客户自己的 vLLM-Ascend / MindIE |
| 看板 | 打开即有数据 | 空态 + 初始化清单 |
| 启动 | `--profile local` | `--profile blank` |

另有一个 **压测版 `perf`**：上游指向本机模拟服务，开启 `/__test/*`，不产生任何模型费用。

```powershell
.\start-blank.cmd        # 交付版：空库 + 初始化向导
```

空白版登录后按「租户 → 用户 → 业务 → API Key → 逻辑模型 → 端点 → SLA」完成初始化。

---

## 4. 它是怎么工作的

```
业务系统 / 智能体 / 风控引擎
   │  OpenAI Chat · Anthropic Messages · 通用 HTTP
   ▼
┌───────────────────────────────────────────────────────────────┐
│ Ascend Smart Gateway（CPU 单进程 + SQLite）                   │
│                                                               │
│  鉴权（租户-用户-业务） → 限流/并发 → 逻辑模型路由            │
│         → 协议转换（可选） → 流式透传 → 计量入队              │
│                                                               │
│  管理面：/admin/api + 零依赖看板                               │
│  可选：vLLM/MindIE /metrics（L2）、NPU Exporter（L1）          │
└───────────────────────────────────────────────────────────────┘
   │
   ▼
 vLLM-Ascend / MindIE（OpenAI 或 Anthropic 兼容接口）
```

一次流式请求的关键点：

* **不攒包**：上游每个事件立刻转发，否则 TTFT 失真、智能体像卡死。
* **拿得到就记、拿不到就标**：上游返回 usage 记 `observed`，否则估算并标 `estimated`，绝不假装精确。
* **断开就断上游**：客户端离开会中断上游连接，避免推理空转（V0.11 修复）。
* **写库不阻塞**：流水在内存排队，200ms 批量事务落库。

---

## 5. 能力清单

| 能力 | 状态 | 说明 |
|---|---|---|
| OpenAI Chat / Models | ✅ | `/v1/chat/completions`、`/v1/models` |
| Anthropic Messages | ✅ | `/v1/messages`，含 tools / 图片 / 流式 |
| 双向协议转换 | ✅ | OpenAI ⇄ Anthropic，流式逐事件转换 |
| Embeddings / Responses | ✅ | Embeddings 直通；Responses 直通（P1） |
| 受控 HTTP 转发 | ✅ | `/proxy/{service}/{path}`，服务注册 + 路径白名单 |
| 三级身份 + API Key | ✅ | 只存 SHA-256，支持吊销与过期 |
| 密钥权限模型 | ✅ | 项目 / 租户超级 / 平台全局 / 自助邀请码，模型与服务可按租户隔离 |
| 自助申请 | ✅ | /apply/ 邀请码换密钥，无需登录，24h 一次性 |
| 体验颗粒度 | ✅ | 服务器 / 租户 / 用户 / 模型 / 服务 维度的 TTFT、上游 TTFB、ITL、端到端与引擎指标；支持「某用户 × 某时间段 × 某服务/模型」下钻 |
| 服务器元数据 | ✅ | 裸金属 / 虚拟机 / K8s / 云，端点归属服务器与部署形态 |
| 引擎指标 | ✅ | 抓取 vLLM-Ascend / MindIE /metrics，归一化 TTFT/ITL/排队/KV Cache |
| 逻辑模型 + 多端点 | ✅ | 加权轮询、连续失败摘除、自动恢复 |
| 请求级计量 | ✅ | Token / 缓存 / TTFT / TPOT / 状态 / 错误归因 |
| 小时/天聚合 + SLA | ✅ | 成功率、P95 TTFT、P95 TPOT 达标评估 |
| 数据源抽象 | ✅ | 本机 SQLite 与远端端口两种取数方式，可切换、可降级、可快照兜底；适配器可注册扩展（PostgreSQL 等已预留接口） |
| 用量分析 | ✅ | 直读请求流水：整窗口精确合计 + 任意粒度曲线 + 8 维分组，可与「请求流水」逐项对账 |
| 可视化与导出 | ✅ | 体验/用量页均为图表 + 表格，每张图可下载 PNG、导出 CSV |
| 应急密钥（Break-glass） | ✅ | 崩溃/网关不可用时自动外发裸金属平台 Key；HTTP 邮件 API + SMTP 兜底、集群选主、CSV 联系人、弹窗维护、全程审计 |
| 调测沙盒（V0.14） | ✅ | 以任意租户/用户/业务身份向任意模型发真实请求，返回内容 + Token + TTFT/TTFB + 阶段轨迹；页面与代码都能调，不写业务流水 |
| 经营看板 + CSV/JSON 导出 | ✅ | 11 个页面，零前端依赖，图表全部内联 SVG |
| L2/L1 深度监控 | ⚙️ 可选 | 抓取 vLLM/MindIE 与 NPU Exporter |
| 配额 / 优先级 | ⏳ V0.2 | 已有每 Key 限流与并发上限作为过渡 |
| Batch API | ⏳ 后续 | 明确返回 501 |

### 界面预览

截图取自演示版（`--profile local`）的内置模拟流水。看板零前端依赖，图表全部内联 SVG，每张图可下载 PNG、每张表可导出 CSV。

**用量分析** — 按业务 / 用户 / 模型分组的 Token 结构与占比。

![用量分析](resources/用量分析.png)

**体验分析** — 请求量、成功率与 TTFT / ITL 分位值，叠加每小时分布与 P95 趋势，支持按用户 × 时间段 × 模型/服务下钻。

![体验分析](resources/体验分析.png)

**API Key 治理** — 全平台密钥清单：类型、归属、生命周期、窗口用量，行内即可暂停、吊销、删除。

![API Key 治理](resources/API_KEY治理.png)

**密钥详情抽屉** — 窗口请求 / Token / 成功率与分位时延趋势，附最近调用流水，链接可分享。

![密钥详情](docs/screenshots/keys-detail.png)

**调测沙盒（V0.14）** — 模拟任意租户/用户/业务，选模型发一次真实请求：回答、Token、TTFT/TTFB、阶段轨迹一次看全；支持分流预演、Batch 聚合预演、协议转换、端点与服务探测。

![调测沙盒](resources/调测沙盒.png)

更多界面见 `docs/screenshots/`：请求流水、模型与服务、租户与密钥、SLA、系统状态、设置、登录、自助申请。

---

## 6. 业务系统怎么接

**OpenAI SDK / 兼容客户端**：把 `base_url` 指向 `http://<gateway>:3333/v1`，`api_key` 用网关签发的 Key，`model` 用逻辑模型名。

**Anthropic 客户端 / Claude Code**：

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:3333
export ANTHROPIC_AUTH_TOKEN=t001-u003-b007-<secret>
```

**OpenCode**（`opencode.jsonc`）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "smart-gate": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://127.0.0.1:3333/v1", "apiKey": "t001-u003-b007-<secret>" },
      "models": { "qwen-general": { "name": "Qwen General（网关）" } }
    }
  },
  "model": "smart-gate/qwen-general"
}
```

**通用 HTTP**（仅限已注册服务）：`http://<gateway>:3333/proxy/<service>/<path>`。

---

## 7. API Key 与权限模型

网关不做用户登录，**身份完全由 Key 承载**。key 的第一段到第三段是租户/用户/业务标识，最后一段是 256 bit 随机凭据，数据库只存 SHA-256。

```
t001-u003-b007-<43 字符随机 secret>
 │    │    │      └── 认证凭据，只存哈希
 │    │    └───────── 业务（项目 / 算力归属最小单元）
 │    └────────────── 用户 / 服务账号
 └─────────────────── 租户
```

### 四种 Key

| 类型 | 格式 | 能访问什么 | 签发前提 |
|---|---|---|---|
| 项目密钥 | `t001-u003-b007-…` | 绑定的一个业务；本租户模型 + 公共模型 | 默认，管理员可签发 |
| 租户超级密钥 | `sg:tenant:…` | **本租户任意业务**；本租户模型 + 公共模型 | 租户开启「超级密钥」 |
| 平台全局密钥 | `sg:global:…` | **所有租户、所有模型、所有受控服务** | 用户开启「全局密钥」 |
| 自助邀请码 | `sg:invite:…` | 只在 `/apply/` 换取项目密钥，24h、一次性 | 业务开启「自助申请」 |

调用时可用 `x-smart-gate-business: b003` 指定归属业务：项目密钥只能填自己，租户密钥限本租户，全局密钥可跨租户。模型/服务也可以设置 `tenant_id`，为空即公共，非空则只对该租户的密钥可见。

### 网页上怎么操作

在 **租户与配发** 页面选择租户并配置权限。

1. 每个租户/用户/业务右侧有权限开关：`+ 超级密钥`、`+ 全局密钥`、`+ 自助申请`，点击即开启；关闭会**立即吊销**该范围内已签发的密钥。
2. 在「为所选租户配发密钥」选择用户、业务及配发范围，保存一次性显示的明文。
3. 选择「自助邀请码」时，横幅会给出邀请码、`/apply/` 申请链接和一键复制。
4. 申请人打开 `/apply/`，粘贴邀请码即可自助换取项目密钥，无需管理员登录；兑换后邀请码立即作废。

管理员按项目需求配发。需要按用户和业务核算时，为每位用户单独签发用户专用密钥（`project`）。需要本租户跨业务共用时，签发租户共享密钥（`tenant`）。共享调用仍记录目标业务，但流水中的用户是密钥的归属账号，共用者的个人用量无法拆分。

在 **资源 → 密钥治理**（`#/keys`）管理已发密钥。点击「CSV 批量配发」可下载模板、导入配置并保存本批签发结果。

* **看**：全部租户的密钥清单，含掩码、类型、归属（租户/用户/业务）、生命周期状态、有效日期与剩余天数、窗口内请求数、Token、成功率与最近调用时间；可按租户/状态（含「7 天内到期」「已过期」）/类型筛选，也可按掩码、标签、租户、用户、业务搜索。
* **查用量**：点行首的图表按钮打开详情抽屉——窗口请求/Token/成功率/平均时延、累计调用、按小时或按天的趋势、按模型/结果状态/端点的分布、最近 12 条调用流水。详情链接可分享（`#/keys?key=key_xxx`）。
* **暂停 / 恢复**：暂停立即失效（调用方收到 `401` + `key_paused`），可随时恢复；历史流水与审计记录保留。
* **吊销**：不可恢复，用于确认作废。
* **删除**：立即失效并从列表隐藏；为保留对账依据是**软删除**（流水、审计都在）。从未被调用过的密钥可在详情里「彻底删除」做物理删除。

### 临时密钥：有效期与日期判断

签发密钥时可选择 **永久有效 / 1 天 / 7 天 / 1 个月（30 天）/ 6 个月（180 天）/ 1 年（365 天）/ 自定义日期**。

规则刻意做得简单、可解释：

* 数据库里只存 **有效日期**（`api_keys.expires_on`，`YYYY-MM-DD`，Asia/Shanghai）；
* 鉴权时只比较 **网关当天 > 有效日期** 就过期——到期日当天仍然可用，次日 00:00 起返回 `401 key_expired`；
* 自助邀请码例外，仍按精确 24 小时一次性。

真实服务器时钟可能不准，离线局点又无法校时，所以在 **设置 → 时钟与密钥有效期** 里提供「偏差修正」（分钟，可正可负，±366 天），并给出 `+1 小时 / -1 天` 等一键按钮。保存后立即生效，不必重启；页面会显示当前网关日期与偏差。偏差只影响有效期判断与展示，不改写流水时间戳。

**租户管理者**（V0.13 起）拿到的是租户作用域令牌：登录后只看得到本租户的 API Key，可以查看用量、签发项目密钥/邀请码、暂停/恢复/吊销/删除本租户密钥；租户以外的页面与平台级配置一律 403。配置方式见 [§8](#8-超参数怎么配) 与 [docs/api.md](docs/api.md)。

### 自助申请流程

```
管理员：业务开启「自助申请」 → 生成邀请码（24h） → 发给申请人
申请人：打开 /apply/ → 粘贴邀请码 → 拿到项目密钥（只显示一次）
网关：邀请码作废；按 IP 限流 10 次/分钟；全程审计
```

![自助申请页](docs/screenshots/apply.png)


### 其他方式

| 方式 | 命令/位置 |
|---|---|
| 命令行 | `node scripts/keys.mjs --profile local --issue t001 u003 b007 --label "说明" [--days 7 \| --expires-on 2027-01-31]`；`--list` / `--pause <id> --reason "…"` / `--resume <id>` / `--revoke <id>` / `--remove <id> [--purge]` |
| 管理 API | `POST /admin/api/keys`（`scope` 可选四种）；`PATCH /admin/api/key-policy` 开关权限 |
| 密钥治理 API | `GET /admin/api/keys`（带窗口用量）、`GET /admin/api/keys/{id}/usage`、`POST …/pause`、`POST …/resume`、`POST …/revoke`、`DELETE …/{id}`（`?purge=1` 物理删除） |
| 自助 API | `POST /v1/keys/apply`（邀请码换项目密钥） |

密钥生命周期：`active`（可用）→ `paused`（暂停，可恢复）→ `revoked`（吊销）→ `deleted`（删除，默认软删除）。
密钥被暂停、吊销、删除、过期，或所属租户/用户/业务停用，立即 401；越权访问返回 403 `scope_denied`。
暂停的密钥返回 `key_paused`，与 `key_revoked` / `key_expired` 区分，便于调用方提示运维。

> 明文密钥不要写进代码或文档。演示环境的明文在 `data/local/api-keys.json`，交付包中不会包含。

---

## 8. 超参数怎么配

配置文件在 `config/gateway.<profile>.yaml`，环境变量优先。改完重启生效。

最常调的几项：

| 参数 | 默认 | 什么时候改 |
|---|---|---|
| `server.port` | `3333`（local）/ `3334`（blank）/ `18080`（perf） | 端口冲突 |
| `server.shutdown_grace_ms` | `15000` | 长回答业务，滚动发布不想截断，调到 60000 |
| `security.rate_limit_per_minute` | `0`（不限） | 生产按业务设置，如 120 |
| `security.max_inflight_per_key` | `0`（不限） | 防止单一业务打满上游，如 64 |
| `storage.store_content` | `false` | 仅在你明确承担合规责任时打开 |
| `storage.log_retention_days` | `90` | 按磁盘与审计要求调整 |
| `upstream.timeout_ms` | `600000` | 长上下文/慢模型可调大 |
| `upstream.max_retries` | `1` | 上游抖动多可调 2，代价是故障时更慢 |
| `metering.inject_stream_usage` | `true` | 关闭后流式 Token 会降级为估算 |

模型与端点写在 `bootstrap.models`：`id` 是对外逻辑名，`backend_model` 是引擎里的真实名，
`endpoints` 可挂多个实例（权重轮询、故障摘除）。**管理端改过之后，YAML 不会覆盖数据库**（merge 只补缺失）。

### 看板数据源（V0.13.1）

看板默认读本机 SQLite；也可以配一个「远端数据源」，通过端口读另一台网关的分析接口：

```yaml
data_sources:
  - { id: local, type: sqlite, label: 本机库 }
  - id: core
    type: remote
    label: 核心局点（3334）
    base_url: http://10.0.0.20:3334
    token: ${SMART_GATE_REMOTE_TOKEN:-}
    timeout_ms: 2500
default_data_source: local
data_source_cache_ttl_seconds: 600   # 远端抖动时用上次成功快照兜底
```

* 不配置也能跑：自动注入 `local`，老配置零改动。
* 远端超时/401/404 会在页面上显示原因（不会 500，也不会显示成「没有数据」）。
* 令牌只从环境变量读，配置文件里不出现明文；对端只读它自己的本地库，不会互相转发成环。
* **用量分析直读请求流水**：曲线、分组、合计、分位都来自 `request_logs`，与「请求流水」「体验分析」逐项对得上；`usage_hourly` 只在 `?path=aggregate` 时使用（快，但只有小时/天粒度）。
* **取数用适配器实现**：`sqlite` / `remote` 内置，新增 `type: postgres` 这类数据源只需实现 `read/options/probe` 并 `registerSourceAdapter`——看板和前端都不用改。契约见 [docs/usage-analytics.md](docs/usage-analytics.md#4-数据源接口给未来的远端数据库)。

详见 [docs/v0.13.1.md](docs/v0.13.1.md) 与 [docs/usage-analytics.md](docs/usage-analytics.md)。

完整参数表、部署形态与备份见 [docs/deployment.md](docs/deployment.md)。

---

## 9. 能扛多少人

用本机模拟上游压测（不调用真实模型），完整方法和数据在 [docs/performance.md](docs/performance.md)。

| 场景 | 实测 |
|---|---|
| 纯网关（鉴权+计量+HTTP） | **3,558 req/s**，100 并发，P95 67ms |
| 1,000 条在途长流（每条约 11s） | **82.2 req/s**，100% 成功，RSS 320MB |
| 2,000 条在途长流 | 101 req/s，100% 成功 |
| 混合业务 90 秒浸泡 | 34,807 请求，383 req/s，P95 678ms |
| 网关自身附加时延 | P50 1.55ms / P95 3.03ms |

**1000 人结论**：按每人 2 次/分钟、20 秒长回答、峰值 2 倍估算，需要约 67 req/s 与 800 条在途流，
实测能力为 82 req/s @ 1,000 在途，**余量约 20%–60%**。

但要清醒：真正的瓶颈通常是**推理集群**，不是网关。如果 1000 人都是重型用户（每人 5 次/分钟），
网关会先触顶，此时需要双实例 + PostgreSQL + 上游额度隔离。单节点仍是单点故障，正式强制纳管前建议保留回退路径。

---

## 10. 安全

38 项安全测试覆盖：Key 生命周期、伪造/吊销/过期、SQL 注入、XSS、CRLF 注入、SSRF、路径穿越、
超大报文、请求走私、安全响应头、CORS、限流与并发上限、管理令牌爆破。

V0.11 修复的实际问题：

* 签发 Key 时 `expires_at` 被静默忽略（临时密钥永久有效）——已修复；
* 413 未关闭连接导致大报文客户端挂死——已修复；
* 429 缺 `Retry-After`——已修复；
* 交付包曾包含 `.env`——现在**绝不包含**，且启动会提示缺失密钥。

生产前请确认：`test_endpoints: false`、管理面限内网 + TLS、限流已配置、密钥已轮换、数据目录 0700。
启用应急通道时额外确认：裸金属 Key 只通过 `.env` 或加密存储提供、主密钥已随库备份、
应急接口只有平台管理员可达、演练后已轮换外发过的 Key。
细则见 [docs/security.md](docs/security.md) 与 [docs/emergency.md](docs/emergency.md)。

---

## 11. 应急密钥（Break-glass）

先说清用途：**这套机制是为"业务已经不可用"准备的**。当网关或它前面的 Python 业务代码崩溃、
管理入口打不开、运维又没有其它取数通道时，网关的应急通道会按策略把**裸金属平台 API Key**
通过邮件发给平台管理员与关键用户，让人能直接到裸金属平台侧接管资源。

它**不是**日常运维通知，也**不是**密钥分发系统：平时关闭，只在应急时触发，并且全程留痕。

### 11.1 它解决什么问题

| 场景 | 常规手段 | 应急密钥要做的 |
|---|---|---|
| Python 推理服务崩溃、网关后端全挂 | 等人到现场、翻文档找 Key | 连续自检失败后自动发信，正文直接带 Key |
| 网关进程本身挂了 | 谁都发不出告警 | 外部看门狗进程（独立于网关）读库发信 |
| 多节点集群只有一台能出公网 | 其它节点发不出也报不了错 | 数据库租约选主，事件委派给能联网的节点 |
| 值班表在 Excel 里 | 页面上一条条加不现实 | 弹窗维护 + CSV 模板下载/上传 |
| Key 存哪都不放心 | 明文放配置文件 | 落库前 AES-256-GCM 加密，接口只回掩码 |

### 11.2 配置在哪（三层，优先级从高到低）

1. **`.env`**（运维可快速接管，页面上会显示"由 .env 提供"）：
   `SMART_GATE_EMERGENCY_ENABLED`、`SMART_GATE_EMERGENCY_SECRET`、
   `SMART_GATE_MAIL_API_URL`、`SMART_GATE_MAIL_API_KEY`、`SMART_GATE_MAIL_FROM`、
   `SMART_GATE_MAIL_PROVIDER`、`SMART_GATE_SMTP_*`、`SMART_GATE_BAREMETAL_API_KEY`、
   `SMART_GATE_EMERGENCY_ADMIN_EMAILS`、`SMART_GATE_NODE_ID`、`SMART_GATE_CLUSTER_ID`。
2. **数据库 settings**：看板「设置 → 应急密钥」里保存的值，热更新、无需重启。
3. **`config/gateway.*.yaml` 的 `emergency:` 段**：默认值与启动期参数。

`.env.example` 已给出逐项注释；最小可用配置只有三行：

```ini
SMART_GATE_EMERGENCY_ENABLED=true
SMART_GATE_MAIL_API_URL=https://api.resend.com/emails
SMART_GATE_MAIL_API_KEY=re_xxxxxxxx
SMART_GATE_MAIL_FROM=gateway@example.com
```

> 主密钥：`SMART_GATE_EMERGENCY_SECRET`（64 位 hex / base64）。不设置时自动生成
> `<data_dir>/emergency.key`（0600）。**它和数据库必须一起备份**，丢了已存密钥只能重新录入。

### 11.3 邮件通道：HTTP 邮件 API 为主，SMTP 兜底

* **HTTP 邮件 API**（`fetch()`）：内置 `resend`、`sendgrid`、`custom` 三种模板。
  阿里云邮件推送、腾讯云 SES、企业自建网关用 `custom`：配一段 JSON 模板，
  用 `${to}` / `${from}` / `${subject}` / `${text}` / `${html}` 占位即可，无需改代码。
* **SMTP**（`node:net` + `node:tls` + `node:crypto`）：25 明文 / 587 STARTTLS / 465 隐式 TLS，
  支持 `AUTH PLAIN` / `AUTH LOGIN`，用于"公网 HTTP 出不去、只有内网中继"的局点。
* 两者都失败才判失败；HTTP 失败会自动降级到 SMTP。

### 11.4 特殊用户：弹窗 + CSV

看板「设置 → 应急密钥 → 应急联系人」：

* **新增/编辑**走弹窗（姓名、邮箱、角色、租户/用户/业务归属、启停、备注）。
* **批量**走 CSV：`下载模板` → 线下填写 → `上传 CSV` → `预览校验` → `确认导入`。
  表头中英文都认：
  `name,email,role,tenant_id,user_id,business_id,enabled,note`
  （`姓名,邮箱,角色,租户ID,用户ID,业务ID,启用,备注`）。
* 角色：`admin`（平台管理员）、`key_user`（策略指定关键用户）、`oncall`（值班）。
  导入模式 `merge` 按邮箱合并，`replace` 先清空再导入；任何一行出错都不影响其它行。
* 平台管理员（`users.role=admin` 且有邮箱）会被自动纳入收件人，可用
  `policy.include_admin_users=0` 关闭。

### 11.5 什么时候触发

1. **进程内自检**（默认每 30s）：数据库读写、近 5 分钟失败率（阈值 + 最小样本）、
   上游端点健康、可选的 Python 服务健康地址（`policy.probe_url`）。
   连续 `unhealthy_failures`（默认 3）次不健康 → 发告警；恢复后补发"已恢复"。
2. **外部看门狗**（网关本身挂掉时唯一有效的手段）：

```powershell
# 单次检查（适合 cron / systemd timer），--once 退出码 0 健康、1 不健康
node scripts/emergency-watch.mjs --profile blank --once

# 常驻（30s 一次，连续 3 次失败才发信）
node scripts/emergency-watch.mjs --profile blank --gateway http://127.0.0.1:3334 --interval 30 --failures 3

# 只看会发什么，不真发
node scripts/emergency-watch.mjs --profile blank --once --dry-run
```

cron 示例（每分钟检查一次，失败时写库并投递）：

```cron
* * * * * cd /opt/smart-gate && node scripts/emergency-watch.mjs --profile blank --once >> /var/log/smart-gate-emergency.log 2>&1
```

### 11.6 联网要求与集群选主

* 保存/启用应急配置前会**先探测联网**（DNS + HTTP 或 TCP）。本机不通且**集群里没有可联网节点**时拒绝保存。
  纯内网调试可关闭 `policy.require_network=false`。
* 多节点：`SMART_GATE_NODE_ID` 唯一、`SMART_GATE_CLUSTER_ID` 一致。
  每台节点把自己的联网状态心跳写进 `emergency_leases`；**发信托管租约**保证同一时刻只有一台机器发信。
* 不能出网的节点会把事件写成 `delegated`，由能联网的节点（看门狗或进程内自检）认领投递；
  谁都联不上时事件记为 `network_unavailable` 并明确报错，**不会假装发送成功**。

### 11.7 安全与审计

* 裸金属 Key、邮件 API Key、SMTP 口令落库前加密（AES-256-GCM，随机 IV + AAD）；
  接口只返回 `bm-…7890` 形式的掩码与指纹。
* 应急接口**仅平台管理员**可用；租户管理者访问返回 403。
* 每次触发、抑制、委派、每跳投递、确认动作都落库（`emergency_events` / `emergency_deliveries`），
  并写审计日志；演练也是真实发信，会留下完整证据链。
* 建议：演练时先 `--dry-run`；正式演练后**立即轮换**已外发的裸金属 Key。

### 11.8 验收四步

```powershell
# 1. 配置并保存（也可以只在页面上点）
# 2. 探测联网
curl -X POST http://127.0.0.1:3334/admin/api/emergency/probe -H "x-admin-token: <token>"

# 3. 发测试告警（默认不带真实密钥）
curl -X POST http://127.0.0.1:3334/admin/api/emergency/test -H "x-admin-token: <token>" -H "content-type: application/json" -d "{}"

# 4. 演练（真实带 Key）→ 在页面上点「确认」归档
curl -X POST http://127.0.0.1:3334/admin/api/emergency/trigger -H "x-admin-token: <token>" -H "content-type: application/json" -d "{\"includeKey\":true}"
```

完整接口、CSV 字段与排障见 [docs/emergency.md](docs/emergency.md)。

---

## 12. 日常运维

```powershell
# 健康与就绪（readyz 含在途请求数）
Invoke-RestMethod http://127.0.0.1:3333/healthz
Invoke-RestMethod http://127.0.0.1:3333/readyz

# 在线备份（VACUUM INTO，不阻塞读写，产出一致性快照）
node scripts/backup.mjs --profile local

# 重建演示数据（会清空 local 库）
node scripts/seed.mjs --profile local --reset

# 应急通道：单次健康检查 / 常驻看门狗 / 只看不发
node scripts/emergency-watch.mjs --profile blank --once
node scripts/emergency-watch.mjs --profile blank --interval 30 --failures 3
node scripts/emergency-watch.mjs --profile blank --once --dry-run
```

* **停机**：`Ctrl+C` 后先 `/readyz` 变 503，再等长流跑完（默认 15s）。
* **升级**：备份数据库 → 停服务 → 替换代码（保留 `data/` 与 `config/`）→ 启动，自动跑迁移。
* **应急通道巡检**：把 `emergency-watch.mjs --once` 挂进 cron，并定期在看板「设置 → 应急密钥」做一次演练与确认。
* **排障**：`SMART_GATE_LOG_LEVEL=debug`、`SMART_GATE_LOG_FORMAT=pretty`；常见错误对照见 [docs/deployment.md](docs/deployment.md#9-排障)。

---

## 13. 二次开发

技术栈刻意保持简单：**Node.js 内置模块 + SQLite + 原生前端**，零 npm 依赖，无需构建。

```
src/
├── main.mjs        启动、迁移、引导、优雅停机
├── server.mjs      HTTP 分发、看板静态资源、健康检查
├── config.mjs      YAML 子集 + 默认值（新增配置改这里）
├── db.mjs          表结构与迁移（新增字段改这里）
├── repo.mjs        唯一写 SQL 的数据访问层
├── registry.mjs    模型解析、端点选择
├── upstream.mjs    上游调用、超时与取消
├── metering.mjs    流水批量落库
├── protocol/       SSE、Token、协议转换
├── debug/          调测沙盒：场景目录、执行器、身份模拟、SDK（V0.14）
├── emergency/      应急密钥：加密、联网探测、SMTP/HTTP 发信、CSV 联系人、自检与选主
├── api/            client / admin / test / emergency / debug 五组接口
├── web/            看板（index.html + app.js + styles.css）
└── seed/           演示数据
```

约定：纯 ESM、中文注释、错误统一 `GatewayError`、迁移只追加、SQL 只写在 `repo.mjs`。
改完跑 `npm.cmd test`（237 项）和 `node scripts/smoke.mjs --profile local`（17 项）。
调测沙盒的扩展方式见 [docs/debug.md](docs/debug.md#7-扩展一个新场景)：新增一个场景文件即可，前端零改动。

**给智能体的操作手册在 [SKILL.md](SKILL.md)**：环境事实、启动命令、Key 生成、超参数、改动配方、红线与验收流程。

---

## 14. 交付与打包

```powershell
# 源码交付包（不含 Node 运行时和密钥；需要本机 Node.js）
node scripts/package-dist.mjs

# 自包含离线包（运行时目录由 .gitignore 排除，需先按 docs/node-runtime.md 准备）
$env:SMART_GATE_NODE_RUNTIME = (Resolve-Path .\dist\node-runtime).Path
$env:SMART_GATE_TARGET = 'win-x64'
& .\dist\node-runtime\node.exe scripts/package-dist.mjs
Remove-Item Env:\SMART_GATE_NODE_RUNTIME
Remove-Item Env:\SMART_GATE_TARGET
```

产物在 `dist/`：

```
ascend-smart-gateway-local-0.14.0/     本地演示版
ascend-smart-gateway-blank-0.14.0/     客户交付版
*.zip                                  对应压缩包
dist/node-runtime/                      本地准备的运行时（Git 忽略；离线包可嵌入）
```

包内**没有 `.env`、没有密钥**。首次使用：

```
cp .env.example .env      # 本地版填写 OPENCODE_ZEN_API_KEY；空白版可直接留空
start-local.cmd  /  ./start-local.sh
```

Docker 部署：`docker/docker-compose.local.yml`、`docker/docker-compose.blank.yml`，镜像基于 `node:24-alpine`。

---

## 15. 文档索引

| 文档 | 内容 |
|---|---|
| [SKILL.md](SKILL.md) | 智能体二次开发手册（环境、命令、配置、红线） |
| [docs/design.md](docs/design.md) | 设计取舍、数据模型、与华为组件的复用关系 |
| [docs/api.md](docs/api.md) | 客户端与管理端 API 参考 |
| [docs/deployment.md](docs/deployment.md) | 部署、配置、备份、升级、排障 |
| [docs/node-runtime.md](docs/node-runtime.md) | Windows 与 Linux Node.js 便携运行时制作 |
| [docs/performance.md](docs/performance.md) | 压测方法、容量推导、瓶颈排序 |
| [docs/security.md](docs/security.md) | 威胁模型、38 项测试、残余风险 |
| [docs/emergency.md](docs/emergency.md) | 应急密钥：架构、配置、CSV 字段、集群选主、演练与排障 |
| [docs/debug.md](docs/debug.md) | 调测沙盒：架构、场景、接口、代码调测、扩展新场景、性能口径与安全边界 |
| [docs/v0.14.md](docs/v0.14.md) | V0.14.0 发布说明（调测沙盒 · Debug Sandbox） |
| [docs/v0.13.4.md](docs/v0.13.4.md) | V0.13.4 发布说明（应急密钥 · Break-glass） |
| [docs/usage-analytics.md](docs/usage-analytics.md) | 用量分析的取数口径、接口参数与数据源适配器契约（给未来的远端数据库） |
| [docs/v0.13.2.md](docs/v0.13.2.md) | V0.13.2 发布说明（用户体验输入联想、时间粒度弹窗、对比对象多选） |
| [docs/v0.13.1.md](docs/v0.13.1.md) | V0.13.1 发布说明（数据源抽象、体验下钻、可视化与导出） |
| [docs/v0.13.md](docs/v0.13.md) | V0.13 发布说明（体验数据口径、颗粒度、服务器元数据） |
| [docs/v0.11.md](docs/v0.11.md) | V0.11 发布说明（3 个 P1 修复） |
| [docs/verification.md](docs/verification.md) | 验证矩阵与实测证据 |

---

## 16. 常见问题

**Q：需要给每台 NPU 服务器装东西吗？**
不用。网关在 CPU 侧，通过 API 转发接入；深度监控（引擎/NPU 指标）是可选项。

**Q：换了模型或推理框架，业务要改代码吗？**
不用。业务只认逻辑模型名，改 `backend_model` 或端点地址即可。

**Q：Token 数准确吗？**
上游返回 usage 时是准确的（`observed`）；拿不到时估算并明确标记 `estimated`。非流式的 TTFT 记为未知，不编造。

**Q：能统计到「哪个业务用了多少算力」吗？**
能统计到业务/用户/模型/端点维度的 Token、请求数与时延。但 Token ≠ 物理算力，两者在看板上分开呈现。

**Q：单机能撑 1000 人吗？**
按 2 次/分钟的中等负载，有余量；重型负载需要双实例和更强的推理集群。见 [§9](#9-能扛多少人)。

**Q：网关挂了，应急邮件还能发出去吗？**
能，但必须部署外部看门狗：`node scripts/emergency-watch.mjs --profile blank --once` 挂在 cron / systemd timer 上。
它不依赖网关的 HTTP 服务，直接读数据库并走同一套应急通道。只依赖进程内自检的话，网关进程死了就没人发信。

**Q：管理令牌提示"无效/过期"？**
管理令牌**不会过期**。401 通常是用了别的 profile 的令牌（local / blank / perf 各不相同），或浏览器里存着旧令牌。
运行 `node scripts/token.mjs --profile local` 可打印当前令牌与一键登录链接；清掉浏览器 localStorage 后重试。
轮换令牌：停服务 → 删除 `data/<profile>/admin-token.txt` → 重启（自动生成）。
**Q：为什么交付包里没有 `.env`？**
安全要求。首次启动会提示密钥缺失，复制 `.env.example` 填写即可。

---

## 17. 版权、使用许可与免责声明

Copyright © 2026 昇腾智能网关项目贡献者。项目源码可供查看、学习、修改和二次开发；使用、复制、修改或再发布须遵守仓库根目录 [`LICENSE.md`](LICENSE.md) 中的自定义许可。许可仅允许非商业用途；未经版权持有人事先书面许可，不得将本项目或其衍生版本用于商业目的、商业部署、收费服务或销售。

本项目按“现状”提供，不提供任何明示或默示保证。使用者须自行评估、测试并承担部署和使用风险。在适用法律允许的最大范围内，项目贡献者不对因使用、无法使用或部署本项目造成的业务中断、数据丢失、信息泄露、利润损失或其他直接及间接损失承担责任。该条款不排除适用法律规定不得排除或限制的责任。

本项目依赖的第三方软件、模型及服务各自适用其原有许可和条款；本项目许可不替代这些许可或条款。
