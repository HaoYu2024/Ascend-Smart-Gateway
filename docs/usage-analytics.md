# 用量分析（V0.13.3）：直读请求流水，数字可对账

![用量分析](screenshots/usage-v0133.png)

## 1. 问题：页面在渲染，数字却对不上

旧版用量页有两个口径混在一起：

| 区块 | 数据来源 | 后果 |
|---|---|---|
| 分组表格 | `request_logs` | 有流水就有数据 |
| Token 曲线 | `usage_hourly` / `usage_daily` | 聚合表缺行时曲线空着/少一截 |
| 合计 / 成功率 | 表格前 N 行相加 | 分组一多，合计比真实值小，成功率被截断后的样本带偏 |
| 平均 TTFT | 分组均值的再平均 | 不是按请求加权，"均值"可以比任何一次真实调用都快 |

聚合表只在**网关自己写流水**时增量维护。一旦数据来自别处，它就不会自动补齐：

* 恢复的备份、`VACUUM INTO` 出来的对账库；
* 压测 / 导入的历史流水；
* `scripts/data-pipeline` 从另一个库同步过来的数据；
* 只读挂载的另一个 SQLite 文件。

这些场景下表格有数据、曲线却没有，页面看起来"正常"，但数字对不上——这正是"不能真实渲染"的根因。

现在：

* 用量分析的**曲线、分组、合计、分位全部来自 `request_logs`**，与「请求流水」「体验分析」同一张表、同一组过滤条件；
* `usage_hourly` / `usage_daily` 只在显式 `path=aggregate` 时使用，并在页面上说明它的边界；
* 合计是整窗口的 `COUNT/SUM` 聚合，不受表格 Top N 截断影响；
* 平均 TTFT 按请求加权，P95 是整窗口的最近秩分位。

## 2. 取数模型

一次请求做三次 SQL 聚合（同一个 `WHERE`），不再按"维度数 × 指标数"反复全表扫描：

```
WHERE created_at ∈ [from, to) AND 各维度过滤
├─ totals  : 整窗口 COUNT / SUM / AVG            → KPI 与"合计"
├─ series  : GROUP BY (epoch / 步长) * 步长       → 曲线（任意粒度）
├─ rows    : GROUP BY 维度列 ORDER BY Token DESC  → Top N 明细
└─ 分位     : 一次扫描 ttft_ms / latency_ms       → P50 / P95
```

几个实现细节：

* **任意粒度**用整数整除对齐：`(cast(strftime('%s', created_at) as integer) / cast(? as integer)) * cast(? as integer)`。
  SQLite 的 `/` 只有在两个操作数都是整数时才做整除，绑定参数默认是 REAL，所以两处都必须 `cast`。
* **空桶补齐**：桶数 ≤ 400 时补齐没有调用的时间桶，否则折线会把相隔几小时的两段连成一条直线；超过 400 不补，避免响应体膨胀。
* **点数上限 1500**：`14d × 1m` 会规划出两万个点，后端自动合并到 ≤1500 并在 `notes` 里说明实际生效的粒度。
* **失败口径**与请求流水一致：`error / timeout / upstream_error` 计为失败，`cancelled` 单独计数，不混进成功率。
* **Top N 的截断口径跟随排序开关**：页面切到"按请求数"，后端就用 `ORDER BY count(*) DESC` 取前 N，而不是把 Token 前 N 重排一遍（否则请求量大但单次 Token 少的分组会被漏掉）。

## 3. 接口

```http
GET /admin/api/usage
```

| 参数 | 说明 |
|---|---|
| `window` | `1h` / `6h` / `24h` / `7d` / `14d`，或显式 `from` + `to`（ISO-8601） |
| `group_by` | `business` / `model` / `tenant` / `user` / `service` / `server` / `endpoint` / `deployment` |
| `bucket` | 时间粒度：`auto`（默认）、`1m`…`30m`、`1h`、`6h`、`1d`；非法值 400 `invalid_bucket` |
| `path` | `logs`（默认，原始流水）/ `aggregate`（小时/天聚合表，快但只有小时级、无分位） |
| `sort` | 分组 Top N 的截断口径：`tokens`（默认）/ `requests` |
| `limit` | 分组 Top N，默认 20，上限 200 |
| `source` | 数据源 ID（`config.data_sources`），缺省用默认源 |
| `tenant_id` / `user_id` / `business_id` / `model_id` / `service_id` / `server_id` / `endpoint_id` | 维度过滤 |
| `status` | 只统计某类状态（例如只看 `error` 的 Token） |

响应（节选）：

```json
{
  "window": { "from": "2026-12-10T08:29:58Z", "to": "2026-12-11T08:29:59Z",
              "label": "24h", "bucket": "1h", "bucketSeconds": 3600 },
  "groupBy": "business",
  "path": "logs",
  "rows": [
    { "key": "b007", "name": "园区智能体助手", "requests": 574, "successes": 572,
      "failures": 0, "cancelled": 0, "successRate": 0.9965,
      "inputTokens": 833677, "outputTokens": 188153, "cachedTokens": 51272,
      "totalTokens": 1021830, "avgTokensPerRequest": 1780.19,
      "avgTtftMs": 1638.02, "avgLatencyMs": 10789.83 }
  ],
  "series": [ { "bucket": "2026-12-10T08:00:00Z", "requests": 84, "inputTokens": 107465,
                "outputTokens": 14479, "totalTokens": 121944, "successRate": 1 } ],
  "totals": { "requests": 1725, "successes": 1714, "failures": 1, "cancelled": 10,
              "successRate": 0.9936, "inputTokens": 2444596, "outputTokens": 324993,
              "cachedTokens": 195890, "totalTokens": 2769589, "tokens": 2769589,
              "avgTtftMs": 1079.91, "avgLatencyMs": 6352.5,
              "ttft": { "p50": 1216, "p95": 2295, "n": 1724 },
              "latency": { "p50": 2325, "p95": 16964, "n": 1725 },
              "throughputTps": 32.05, "avgTokensPerRequest": 1605.56 },
  "coverage": { "requests": 1725, "ttft": 1724, "latency": 1725, "tokens": 1722 },
  "notes": [],
  "partial": false,
  "dataState": "ok",
  "dataSourceInfo": { "id": "local", "type": "sqlite", "degraded": false, "latencyMs": 3 }
}
```

`tokens` 是 V0.13.2 之前的旧字段（等于 `totalTokens`），保留是为了不破坏外部脚本。

### `path=aggregate` 的边界

聚合表按整小时/整天存储，所以：

* 只有小时/天粒度，`bucket=5m` 不会生效；
* 没有分位（`totals.ttft.n = 0`），页面显示"无样本"；
* 窗口起止不在整点上时，边界那一小段会多算或少算（实测 24h 非整点窗口差 77 条），`notes` 里会写明"对账请用原始流水"。

默认永远走 `logs`。只有"窗口很长 + 库很大 + 只看总量"时才建议手动切聚合表。

## 4. 数据源接口：给未来的远端数据库

V0.13.3 把取数拆成三层，看板只认一份 JSON 结构，不认数据库品牌：

```
config.data_sources[]         配置：id / type / label / 连接参数
        ↓
src/data/source.mjs           选源、缓存、快照、健康、降级（与品牌无关）
        ↓
src/data/adapters/*.mjs       真正读数据：sqlite（本机或挂载文件）、remote（对端 HTTP）
```

适配器契约（`src/data/adapters/index.mjs` 顶部有完整注释）：

```js
{
  type: 'postgres',
  capabilities: {
    kinds: ['overview', 'usage', 'requests', 'experience', 'experienceDetail'],
    usagePath: ['logs', 'aggregate'],   // 支持哪些取数路径
  },
  async read(kind, params) -> { data, latencyMs },   // data 与 queries.mjs 同构
  async options() -> { tenants, users, businesses, models, services, servers },
  async probe() -> { ok, latencyMs, reason, info },
  close(),                                            // 可选
}
```

新增一种数据源只要两步，**不需要改 source.mjs，也不需要改前端**：

```js
// src/data/adapters/pg.mjs
import { buildUsage, buildOverview } from '../queries.mjs';
export function createPgAdapter({ entry }) {
  const pool = connect(entry.options.dsn);
  return {
    type: 'postgres',
    capabilities: { kinds: ['overview', 'usage', 'requests'], usagePath: ['logs'] },
    async read(kind, params) { /* 用 SQL 复刻 queries.mjs 的结构 */ },
    async options() { /* 返回同构实体清单 */ },
    async probe() { return { ok: true, latencyMs: 1 }; },
    close() { pool.end(); },
  };
}

// src/data/adapters/index.mjs
registerSourceAdapter('postgres', createPgAdapter);
```

配置：

```yaml
data_sources:
  - id: local
    type: sqlite
    label: 本机 SQLite
  - id: analytics-pg
    type: postgres
    label: 分析库 PostgreSQL
    dsn: ${PG_DSN}          # 由适配器自己解释，配置层原样透传
```

未实现时会优雅降级，而不是 500：

* 配置里写 `type: postgres` 会被接受，启动时提示"已预留但尚未实现"；
* 看板切到该源时 `dataState=unavailable`、`dataSource.code=adapter_missing`，页面显示原因与"重试"；
* `registerSourceAdapter` 之后无需重启配置逻辑，同一份 `config` 即可生效。

远端数据库的另一种接法已经可用：`type: remote` 指向任何按 `/admin/api/*` 契约返回同构 JSON 的查询服务（对端网关自带这套接口），请求会带 `source=local` 防止多个网关互相转发成环。

## 5. 页面行为

* **筛选条**：分组维度 + 用户 / 业务 / 模型 / 服务 / 服务器 + 时间粒度 + 数据源，与体验分析共用同一套筛选组件与粒度弹窗；
* **KPI**：窗口请求、总 Token、成功率、TTFT P95、Token 吞吐（均来自整窗口精确聚合）；
* **趋势**：输入/输出 Token 双线，横轴标签跟随真实粒度（`5m` 显示时:分，`1d` 显示月-日）；
* **排名**：可在"按 Token / 按请求数"之间切换，切换不重新取数；
* **明细表**：请求 / 失败 / 输入 / 输出 / 合计 / 缓存 / Token 占比 / 平均每次 / 平均 TTFT / 成功率；
* **三态**：数据源不可用（原因 + 重试）、窗口内确实没调用（引导放宽筛选）、部分指标无样本（`notes` 说明，不显示 0）；
* 每张图仍可**下载 PNG / 导出 CSV**，服务端导出 CSV 走同一套 `usageBreakdown` 口径。

## 6. 验收

| 项目 | 结果 |
|---|---|
| 自动化测试 | **200 / 200 通过**（新增 `tests/usage.test.mjs` 12 项） |
| 数字对账 | 24h：API 合计 1,725 请求 / 2,769,589 Token / TTFT P95 2,295ms，与 SQL 直算完全一致 |
| 维度 | 8 个维度逐一切换，行数与合计自洽 |
| 粒度 | `15m` 桶按步长对齐；`14d × 1m` 自动合并为 `14m`（≤1500 点）并给出说明 |
| 异常 | 非法维度/粒度 400；聚合表为空时聚合路径显示空态；远端不可达降级并给出原因 |
| 未来数据源 | `type: postgres` 未注册适配器 → `adapter_missing` + 可操作提示 |
| 性能 | 24h（约 1,700 行）≈ 3ms；14d（2 万行）≈ 200ms；14d（12 万行）≈ 540ms |

## 7. 已知边界

* 分位是**窗口级**的；每一行的时延给平均值。需要"某维度 × 某指标的 P95 下钻"请用体验分析。
* 曲线点数上限 1500，超出自动合并粒度（页面会说明），不会悄悄丢点。
* 用户筛选目前是下拉框（实体清单几十到几百条最合适）。上万用户应改用体验页的关键词联想，或等后续的服务端搜索接口。
* `path=aggregate` 有整点对齐误差，且没有分位——它的定位是"大库快速看总量"的应急通道，不是与流水对账的依据。
