# 验证报告（V0.1）

本文件记录昇腾智能网关 V0.1 的测试范围、实测结果与**未验证项**。所有数字均来自本机实跑，可按下文命令复现。

---

## 1. 验证环境

| 项目 | 值 |
|---|---|
| 主机 | Windows x86_64，Node.js v24.21.0（`node:sqlite` 内置） |
| 网关版本 | 0.1.0，profile = `local` |
| 数据库 | SQLite 3.53.4，WAL，`data/local/gateway.db` |
| 上游 | OpenCode Zen Go（`https://opencode.ai/inference/go`），公网 |
| 容器 | Docker 29.9.2，镜像 `ascend-smart-gateway:0.1.0`（node:24-alpine） |
| 真实 NPU | **无**（本机无昇腾硬件，L1/L2 未接入） |

> 重要：本环境的上游是**公网第三方推理网关**，不是局点内的 vLLM-Ascend / MindIE。
> 因此端到端时延、吞吐只反映"公网 + 通用模型"的表现，不能作为生产性能结论。

---

## 2. 测试矩阵

| 层级 | 内容 | 数量 | 结果 |
|---|---|---|---|
| 单元测试 | 配置解析、协议转换、Token 估算、仓储、引导合并 | 41 | ✅ 全通过 |
| 集成测试 | 桩上游 + 真实网关进程内联调 | 24 | ✅ 全通过 |
| 数据管道测试 | 数据同步/对账（并行开发模块） | 9 | ✅ 全通过 |
| 权限模型测试 | 密钥 scope、自助兑换、模型/服务租户隔离 | 7 | ✅ 全通过 |
| 冒烟测试 | 真实上游端到端 | 17 | ✅ 17/17 |
| 安全测试 | 鉴权、注入、SSRF、传输层、限流 | 38 | ✅ 38/38 |
| 附加开销测量 | 固定时延桩，直连 vs 经网关 | 40 样本 | ✅ 完成 |
| 流量模拟 | 多业务并发、流式/非流式、异常注入 | 2 轮 | ✅ 完成 |
| 容量压测 | 模拟上游，100～2000 并发 | 5 组 | ✅ 完成（见 performance.md） |
| 容器验证 | 构建、启动、健康检查、空白库 | — | ✅ 通过 |
| 交付包验证 | 解压 zip 独立启动、看板数据 | — | ✅ 通过 |

```bash
npm test                                          # 81 个测试
node scripts/smoke.mjs --profile local            # 17 项端到端
node scripts/security-test.mjs --base http://127.0.0.1:8082 --profile perf   # 38 项安全
node scripts/bench.mjs --profile local --samples 40
node scripts/load-sim.mjs --duration 25 --concurrency 6
node scripts/load-test.mjs --profile perf --mode mixed --concurrency 150 --duration 90
```

> V0.11 的完整结果与容量推导见 [v0.11.md](v0.11.md)、[performance.md](performance.md)、[security.md](security.md)。

---

## 3. 单元与集成测试（48/48）

| 文件 | 覆盖点 | 用例数 |
|---|---|---|
| `tests/config.test.mjs` | YAML 子集解析、注释/缩进/内联数组、环境变量展开、配置校验、两个 profile 可加载 | 10 |
| `tests/convert.test.mjs` | Anthropic ⇄ OpenAI 请求/响应转换、工具调用、图片、停止原因、不支持特性报错 | 11 |
| `tests/tokens.test.mjs` | 中英文估算、图片当量、usage 归一化（含缓存/推理）、TPOT | 7 |
| `tests/repo.test.mjs` | 三级身份绑定与吊销/过期/停用、跨租户拒绝、别名解析、加权轮询与故障摘除、聚合与 P95、SLA 评估、保留清理、审计 | 10 |
| `tests/gateway.test.mjs` | 401、非流式/流式计量、usage 注入与剥离、双向协议转换、工具调用、Embeddings、404 归因、管理鉴权、`/metrics`、客户端中断 | 13 |

关键断言举例：

* 伪造 `t001-u001-b001-AAAA…` 必须 401；前三个字段正确但不是原密钥同样拒绝。
* 客户端未申请 `include_usage` 时，网关不得把 usage-only chunk 泄露给客户端；落库的 `usage_source` 必须是 `observed`。
* 客户端中断流式请求后，流水状态必须是 `cancelled` 且 `error_code = client_cancelled`。
* Anthropic 输入 token 归一化后必须等于 `input + cache_read + cache_create`。

运行耗时约 5.5 秒。

---

## 4. 端到端冒烟（17/17）

最近一次完整结果：

```
✓ 健康检查 /healthz                          profile=local
✓ 未授权请求被拒绝（401）                     code=missing_credentials
✓ 伪造密钥被拒绝（401）
✓ 模型列表 /v1/models                         6 个模型，选用 qwen-general
✓ OpenAI 非流式对话                           tokens=68+85，用法来源=observed
✓ OpenAI 流式对话 + TTFT                      20 chunk，首字 891ms，落库 TTFT 2173ms
✓ Anthropic /v1/messages 非流式               stop=end_turn
✓ Anthropic /v1/messages 流式                 6 个事件
✓ Anthropic → OpenAI 上游（跨协议）            finish=stop
✓ 跨协议工具调用                              get_weather({"city":"Beijing"})
✓ Embeddings                                 dim=4096
✓ Anthropic 模型列表形状                       has_more=false
✓ count_tokens 估算                            input_tokens=19
✓ 管理总览接口                                24h 请求 1520，成功率 98.95%
✓ 管理鉴权拒绝无效令牌
✓ 流水已写入计量库                            三级身份完整
✓ 导出 CSV
结果：17/17 通过
```

说明：

* "落库 TTFT 2173ms" 大于客户端首字 891ms，因为网关 TTFT 从**请求进入网关**开始计时，包含上游连接建立与排队；客户端首字时间从收到响应头开始。
* 冒烟测试对 5xx 做一次重试：上游在公网偶发 `UND_ERR_CONNECT_TIMEOUT`，重试用于区分"网关缺陷"与"上游抖动"。

---

## 5. 网关附加开销（核心指标）

方法：在 `127.0.0.1` 启动固定 5ms 响应的桩上游，交替执行"直连桩"与"经网关"，40 个样本。桩消除了模型生成时间与公网抖动，差值即网关自身开销。

| 指标 | 直连桩 | 经网关 | 附加开销 |
|---|---|---|---|
| P50 | 14.79 ms | 16.37 ms | **1.55 ms** |
| P95 | 15.39 ms | 17.61 ms | **3.03 ms** |
| 均值 | — | — | **2.01 ms** |

该开销包含：请求体解析、三级身份鉴权（SHA-256 查询）、模型/端点解析、上游转发、响应回写、计量入队。
不包含：真实模型推理时间、磁盘写入（流水 200ms 批量提交）。

对照验收目标「P95 ≤ 10ms」，本机实测 **P95 3.03ms**，达标。

---

## 6. 流量模拟（模拟用户平台）

模拟 6 类业务形态：多轮智能体（流式 + 工具）、实时风控（非流式短输出）、知识库问答（长输入）、Embedding、热线摘要、短信分类，并注入 1% 非法密钥与 1% 未知模型。

**场景 A：混合业务，并发 6，25 秒**

| 指标 | 值 |
|---|---|
| 总请求 | 20（上游生成极慢，吞吐受限） |
| 成功 / 失败 | 19 / 1（失败为注入的非法密钥） |
| 成功率 | 95.0% |
| 端到端 P50 / P95 | 8.69 s / 40.95 s |
| TTFT P50 / P95 | 6.25 s / 25.17 s（6 个流式样本） |

**场景 B：风控短请求，并发 8，25 秒**

| 指标 | 值 |
|---|---|
| 总请求 | 67 |
| 成功率 | 100% |
| 吞吐 | 3.88 req/s |
| 端到端 P50 / P95 | 1.83 s / 2.82 s |

结论与边界：

* 短输出、非流式场景（风控）表现稳定；长输出智能体场景的时延由**上游生成速度**主导。
* 公网上游在并发 8 时出现过连接超时；网关识别为 `upstream_unreachable`，并在 `max_retries=1` 下自动重试，恢复后成功率回到 100%。
* **未验证**：千级并发长连接、真实 NPU 上的吞吐损失 ≤2%、P95 附加时延在万级 QPS 下的表现。这些必须在局点本地 vLLM-Ascend 上重跑。

---

## 7. 容器与交付包

| 项 | 结果 |
|---|---|
| 镜像构建 | ✅ `ascend-smart-gateway:0.1.0`，246 MB，node:24-alpine，非 root |
| 容器内 `node:sqlite` | ✅ 可用（空白库自动建表） |
| 健康检查 | ✅ `Up (healthy)`，`/healthz` 返回 200 |
| 空白版启动 | ✅ 无租户/密钥/模型，打印初始化提示 |
| `npm run dist` | ✅ 两个目录 + 两个 zip（各约 2.0 MB，含文档截图；纯源码约 171 KB） |
| 交付包独立运行 | ✅ 解压 local zip，独立端口启动，自动生成 14 天演示数据，`/v1/models` 返回 6 个模型，overview 返回 24 个小时点 |

交付包结构：

```
dist/
├── ascend-smart-gateway-local-0.11.0(.zip)   本地环境版（不含 .env，需自行配置密钥）
├── ascend-smart-gateway-blank-0.11.0(.zip)   空白版（无密钥、无数据）
└── MANIFEST.json
```

---

## 8. 数据与容量

| 项 | 实测 |
|---|---|
| 演示流水 | 19,995 条（14 天，`data_source=seed`） |
| 数据库大小 | 10.76 MB（含 WAL 约 22 MB） |
| 单条流水 | 约 0.5 KB |
| 小时/天聚合 | 每次请求增量 upsert，与流水同事务 |

---

## 9. 已知限制与未验证项

| 项 | 状态 | 说明 |
|---|---|---|
| 真实 NPU / vLLM-Ascend 接入 | 未验证 | 本机无昇腾硬件；协议层已按 OpenAI 兼容接口实现 |
| L1/L2 监控 | 未接入 | 无 NPU Exporter / MindIE 实例；代码路径与展示已就绪 |
| 千级并发连接 | 未验证 | 需在局点压测 |
| 吞吐损失 ≤2% | 未验证 | 需本地 vLLM A/B 对照 |
| 多网关高可用 | 未实现 | V0.1 单点，需保留原始访问路径回退 |
| 跨协议 thinking / logprobs | 不支持 | 明确返回 400，不静默降级 |
| 公网上游抖动 | 存在 | `UND_ERR_CONNECT_TIMEOUT` 偶发，已有单次重试与如实 502 |

---

## 10. 截图

| 页面 | 文件 |
|---|---|
| 总览 | `docs/screenshots/overview.png` |
| 用量分析 | `docs/screenshots/usage.png` |
| 请求流水 | `docs/screenshots/logs.png` |
| 模型与服务 | `docs/screenshots/models.png` |
| 租户与密钥 | `docs/screenshots/entities.png` |
| SLA | `docs/screenshots/sla.png` |
| 系统状态 | `docs/screenshots/status.png` |
| 登录 | `docs/screenshots/login.png` |
