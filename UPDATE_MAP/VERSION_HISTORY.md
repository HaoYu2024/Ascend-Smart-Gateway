## 0.13.4 · 应急密钥（Break-glass）

- 背景：Python 业务崩溃、网关进程挂掉时，看板打不开、值班人员手里也没有裸金属平台凭据。新增一条不依赖业务进程的应急通道：崩溃后自动把裸金属平台 API Key 发给平台管理员与策略指定的关键用户。
- 配置层：`config/gateway.*.yaml` 新增 `emergency:` 段；`.env` 新增 `SMART_GATE_EMERGENCY_*`、`SMART_GATE_MAIL_*`、`SMART_GATE_SMTP_*`、`SMART_GATE_BAREMETAL_API_KEY`、`SMART_GATE_NODE_ID`/`SMART_GATE_CLUSTER_ID`；优先级 env > 数据库 settings > 文件默认值，设置页热更新。
- 数据：迁移 v8 新增 `emergency_contacts` / `emergency_events` / `emergency_deliveries` / `emergency_leases`；事件生命周期 pending → delegated/sending → sent/partial/failed → acked，每跳投递单独记账。
- 投递：HTTP 邮件 API 为主（`fetch`，内置 custom/resend/sendgrid，custom 支持 JSON 模板）；SMTP 兜底（`node:net`/`node:tls`/`node:crypto`，25/587/465，AUTH PLAIN/LOGIN）。失败重试、超时、429/5xx 退避。
- 触发：进程内自检（数据库读写、近 5 分钟失败率、端点健康、可选 Python 健康地址，连续 N 次失败触发，恢复后补发通知）；外部看门狗 `scripts/emergency-watch.mjs` 独立进程读库发信，覆盖"网关进程已死"场景。
- 特殊用户：设置页弹窗增删改；CSV 模板下载/上传/预览校验/合并或替换导入，支持中英文表头、引号与逗号转义、UTF-8 BOM。
- 集群：节点心跳 + 发信托管租约（同一时刻只有一台发信）；无外网节点把事件记为 delegated，由能联网节点认领；全离线时 network_unavailable 并明确报错，不假装成功。
- 安全：裸金属 Key / 邮件 API Key / SMTP 口令 AES-256-GCM 加密落库（`enc:v1:`），接口只回掩码与指纹；应急接口仅平台管理员；CSV 与邮件头按不可信输入处理；全部动作写审计。
- 看板：设置页新增「应急密钥」卡片（状态 chips、通道/策略表单、联系人表格、事件列表、演练/测试/探测/确认），新增联系人弹窗与 CSV 导入弹窗。
- 测试：新增 `tests/emergency.test.mjs`（20 项），全套 **220 / 220** 通过；`_probe/ui-smoke.mjs` 增加设置页与两个弹窗的渲染断言。
- 文档：README §11、`docs/emergency.md`、`docs/api.md` §3.7、`docs/security.md` §9、本发布说明。

## 0.13.3 · 用量分析：直读请求流水

- 根因：用量页的表格来自 `request_logs`、曲线来自 `usage_hourly`/`usage_daily`，而聚合表只在网关写流水时增量维护；导入/恢复/同步的库会缺行，页面就出现"表格有数、曲线空白"。合计又是把表格 Top N 行相加，分组一多就偏小。
- 取数改为单一事实来源：新增 `usageReport`（repo）与 `buildUsage`（queries）重写，曲线 / 分组 / 合计 / 分位全部来自 `request_logs`，与「请求流水」「体验分析」同口径；聚合表只在显式 `path=aggregate` 时使用，并返回边界误差说明。
- 精确合计与真实分位：`totals` 是整窗口 `COUNT/SUM` 聚合（不受 Top N 截断），平均 TTFT 按请求加权，另给窗口级 TTFT / 端到端 P50/P95 与吞吐；`coverage` 标注每类指标的样本数。
- 多维与筛选：分组维度扩到 8 个（业务/模型/租户/用户/服务/服务器/端点/接入方式），支持按用户/业务/模型/服务/服务器过滤与 `status` 过滤；非法维度 400 `invalid_group_by`。
- 任意粒度复用体验分析的分桶逻辑：`bucket=5m…1d`，桶数 >400 不补空桶，计划点数 >1500 自动合并粒度并在 `notes` 说明。
- 数据源适配器契约（`src/data/adapters/*`）：sqlite / remote 从 `source.mjs` 拆出并注册到 `registerSourceAdapter`，为将来的 PostgreSQL 等远端数据库留接口；未注册类型降级为 `adapter_missing` 而不是 500，配置层接受 `type: postgres|mysql` 并提示"缺适配器"。远端请求透传 `group_by` / `bucket` / `path` / 筛选参数。
- 修 `normalizeLimit(null)`：`URLSearchParams.get()` 缺参返回 `null`，`Number(null)=0` 会让缺省 `limit` 变成 1（接口只返回一行）；现在空值走 fallback。
- 看板：用量页重做筛选条（8 维分组 + 5 类筛选 + 粒度弹窗 + 数据源）、5 张 KPI（请求/Token/成功率/TTFT P95/吞吐）、可切换排序的 Top 12 排名、带 Token 占比与平均单次的明细表、三态提示与说明条；静态资源版本号升到 `?v=0.13.3`。
- 测试：新增 `tests/usage.test.mjs`（12 项：导入库无聚合、合计不受截断、失败口径、8 维度、筛选、粒度对齐、自动合并、非法参数、聚合路径、适配器缺失、limit 缺省），全套 **200 / 200** 通过；真实 Chrome 回归 8 维度切换、5m 粒度、模型筛选与重置。
- 对账：24h 窗口 API 合计 1,725 请求 / 2,769,589 Token / TTFT P95 2,295ms，与 SQL 直算逐项一致。详见 `docs/usage-analytics.md`。

## 0.13.3 · API Key 有效期与时钟偏差

- 临时密钥：签发支持 永久 / 1 天 / 7 天 / 1 个月（30 天）/ 6 个月（180 天）/ 1 年（365 天）/ 自定义日期；数据库新增 `api_keys.expires_on`（v7 迁移，历史 `expires_at` 自动回填日期）。
- 鉴权改为"日期比较"：网关当天 &gt; 有效日期才失效，**到期日当天仍可用**；过期返回 `401 key_expired`（信息带有效日期）；自助邀请码仍按精确 24 小时一次性。
- 时钟偏差修正：设置页可调 `clock.offset_minutes`（±366 天，分钟），持久化在 settings、保存即时生效；`/whoami`、`/keys`、`/keys/{id}/usage` 返回 `clock {offsetMinutes,today,now}`。
- 看板：密钥列表显示有效日期与剩余天数，新增「7 天内到期」筛选；详情抽屉显示有效日期/剩余天数/网关当天；设置页新增可编辑「时钟与有效期」卡片。
- 数量口径：治理页 KPI 排除已删除密钥；「租户与密钥」卡片明确提示「本租户 X 个 / 全平台 Y 个」，解释两页差异（同一 `api_keys` 表，范围不同）。
- CLI：`scripts/keys.mjs` 支持 `--days` / `--expires-on`，列表增加 EXPIRES ON 列。
- 测试：新增 `tests/key-expiry.test.mjs`（10 项），全套 **188 / 188** 通过。

## 0.13.2 · 体验分析的输入、粒度与对比

- 用户筛选从下拉框改成输入框：支持 ID / 姓名的关键词联想（局部 DOM 更新，输入不失焦），回车生效；完全匹配、唯一模糊命中、无命中三种情况都有明确提示。
- 时间粒度改成「按钮 + 弹窗 + 输入」：支持 auto / 1m / 5m / 15m / 30m / 1h / 6h / 1d 与任意 `Nm|Nh|Nd`；后端按任意粒度分桶并补齐空桶（≤400 桶），非法值返回 400 `invalid_bucket`。
- 维度对比支持「选择对象」：弹窗多选、全选/清空、chips 移除，选择与取消直接用缓存重绘（不重新取数）。
- 数据源层区分错误类型：4xx 参数错误原样返回，不再被当成「数据源不可用」降级。
- 测试：**178 / 178** 通过（新增 4 项粒度用例与 5 条看板渲染断言），并用 CDP 在真实 Chrome 里回归了输入联想、粒度切换与对象多选。

## 0.13.1 · 数据源抽象、体验下钻与可视化

- 数据源抽象层（`src/data/source.mjs`）：`sqlite`（本机或只读挂载另一个库）与 `remote`（通过端口读对端 `/admin/api`）两种取数方式；`data_sources` + `default_data_source` 配置，未配置自动注入 `local`。
- 降级语义：远端超时 / 401 / 404 / 5xx 不再变成 500，统一返回 `dataState`（ok / empty / unavailable）+ `dataSourceInfo.reason`，并支持上次成功快照（`stale`）兜底。
- 细颗粒度体验：新增 `GET /admin/api/experience/detail`，支持「用户 × 时间段 × 服务 / 模型 / 服务器 / 业务 / 租户」任意组合，返回 summary（含各指标样本数 n）、时间曲线与多维拆解。
- 分位计算改为一次扫描 + 内存最近秩分位（`scanExperience` / `experienceDetail`），替代「维度数 × 指标数」次全表扫描；24h 全量 detail 约 90ms。
- 缺失数据三态：数据源不可用 / 确实没有调用 / 某指标无样本（`coverage` + `n=0`），前端显示「无样本」而不是 0。
- 看板：体验与用量页重做为「筛选条 + KPI + 图表 + 表格」；内联 SVG 折线 / 柱状 / 条形图，每张图支持**下载 PNG**（2 倍分辨率）与**导出 CSV**（UTF-8 BOM）。
- 修复「点按钮不重绘」：取数层增加 25s 超时、渲染异常兜底、主动刷新绕过缓存、静态资源版本号（`app.js?v=0.13.1`）、全局 unhandledrejection 提示。
- 新增 `GET /admin/api/data/sources`（含 `?probe=1`）、`/data/sources/:id/probe`、`/data/options`；分析接口统一支持 `?source=` 与显式 `from`/`to`。
- 测试：新增 `tests/data-source.test.mjs`（14 项，含远端 500/401/404/断连/快照降级）与 `tests/ui-render.test.mjs`（无浏览器渲染 + 点击重绘冒烟），全套 **174 / 174** 通过。

## 0.13 · 体验数据颗粒度

- 服务器元数据：新增 servers 表与端点归属（裸金属 / 负载均衡 / K8s / 云），请求可按服务器维度统计。
- 请求级体验：上游首字节（TTFB）、字间延迟（ITL p50/p95/max）、chunk 数；支持客户端 curl / SDK 上报 DNS、建连、首字节、总耗时、下载速率。
- 小时级 experience_hourly 聚合（带直方图），可按服务器 / 租户 / 用户 / 模型 / 接入方式合并求分位。
- vLLM-Ascend / MindIE /metrics 归一化：TTFT/ITL 直方图、排队、KV Cache，落 engine_snapshots。
- 新增 /admin/api/servers、/admin/api/experience 与看板「体验分析」。

## 0.13 · API Key 生命周期与用量治理

- 密钥状态机扩展：`active` / `paused`（可恢复）/ `revoked` / `deleted`（软删除）；新增 v5 迁移（paused_at、pause_reason、deleted_at、api_key_id+created_at 索引）。
- 管理 API：`GET /admin/api/keys` 带归属名称与窗口用量汇总；新增 `GET /keys/{id}`、`GET /keys/{id}/usage`（趋势、模型/状态/端点分布、最近流水）、`POST /keys/{id}/pause|resume`、`DELETE /keys/{id}`（`?purge=1` 仅限从未调用）。
- 鉴权语义：暂停返回 `401 key_paused`，与吊销/过期/删除区分；暂停的密钥不能直接吊销以外恢复。
- 看板新增「API Key」治理页：租户/状态/类型/关键字筛选、KPI、密钥清单、详情抽屉、暂停/恢复/吊销/删除；`#/keys?key=…` 可分享详情。
- 租户管理者令牌（`security.tenant_admin_tokens`）：仅可治理本租户密钥与只读身份查询，越权 403 `admin_scope_denied`，看板自动裁剪为单页视图。
- CLI：`scripts/keys.mjs` 增加 `--pause/--resume/--remove/--purge`，列表显示状态与暂停时间。
# 版本记录

> 说明：本文件只记录**已发布**版本。"规划中"的版本列在下方第一节，发布后移到历史区并补上交付内容。
> 规划细节见 [ROADMAP.md](ROADMAP.md)。

## 规划中（未发布，2026-12 制定）

| 版本 | 主题 | 状态 | 计划 |
|---|---|---|---|
| 0.13 | 可观测与性能基线 | 计划 | [plans/v0.13-observability.md](plans/v0.13-observability.md) |
| 0.14 | 单实例吞吐（去阻塞 + 多核） | 计划 | [plans/v0.14-throughput.md](plans/v0.14-throughput.md) |
| 0.15 | 分布式数据面（PG + Redis + 无状态） | 计划 | [plans/v0.15-distributed.md](plans/v0.15-distributed.md) |
| 0.16 | 高可用（心跳 / 摘除 / 演练） | 计划 | [plans/v0.16-high-availability.md](plans/v0.16-high-availability.md) |
| 0.17 | 容量运营与成本 | 计划 | 见 ROADMAP §1 |
| 0.18+ | 运行时演进（Rust 数据面，门控） | 待评估 | [research/adr-001-runtime-choice.md](research/adr-001-runtime-choice.md) |
| 0.20 | 自主纳管（设备/容器/服务发现，L0–L3） | 计划 | [plans/v0.20-autonomous-onboarding.md](plans/v0.20-autonomous-onboarding.md) |
| 0.21 | 容错与路由治理（重试/熔断/Fallback/路由优先级） | 计划 | [plans/v0.21-fault-tolerance.md](plans/v0.21-fault-tolerance.md) |

规划背景（一句话）：现有单节点可支撑约 1,000 人，但高压力下时延会因"单事件循环 + 同步 SQLite 写 + 单核"而上升；
继续扩容需要先优化热路径，再做多实例与心跳高可用；纳管范围则从"人工登记"走向"可发现、可审批"（0.20）；
故障切换从"摘除端点"走向"分类重试 + 熔断 + 显式 Fallback + 可解释路由"（0.21）。
详见 [README.md](README.md) §0。

## 0.12 · 数据 Pipeline 优化

- 使用两个 SQLite 库验证批量同步、失败恢复和重复执行，通过逐字段对账发现漏写、重复计数和数据差异。
- 修复计量队列在数据库持续写入失败时丢记录的问题，保留待写批次并自动重试。

## 0.11 · 高并发压测与优化

- 针对高并发请求和流式长连接开展压测，评估吞吐与响应延迟，优化网关的并发处理。
- 密钥权限模型：项目密钥 / 租户超级密钥 / 平台全局密钥 / 自助邀请码；管理端网页签发与权限开关，/apply/ 免登录自助换取；模型与服务可按租户隔离。
