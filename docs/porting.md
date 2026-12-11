# 二次开发指南：接入你自己的主库

> 网关的产品定位是**框架**：它自带一份零依赖的本地 SQLite（开箱即用），
> 而"把数据接到客户自己的主库"属于二次开发。这份文档定义两端之间的契约。

## 0. 两条链路，两个端口

```
          ┌──────────────── 请求热路径 ────────────────┐
浏览器/SDK → 网关 → 认证/路由（读配置与身份）
          └───────────────────────────────────────────┘
                          │ 同步写本地 SQLite（唯一副本，必须可靠）
                          ▼
                   本地 SQLite  ──── 异步批量 ────→  SinkPort  ────→  客户主库
                   （缓冲 + 投影）                  （你来实现）
```

| 端口 | 方向 | 默认实现 | 谁来二次开发 | 失败时 |
|---|---|---|---|---|
| `StorePort` | 配置/身份/流水的本地存储 | SQLite（随包） | 想把配置也放主库的客户 | 拒绝服务（配置读不到就没法鉴权） |
| `SinkPort` | 流水出站 | `none`（不推） | **绝大多数客户**：把流水推进自己的库 | 积压 + 按策略重试/丢弃，网关照常服务 |

**关键判断**：认证与路由每个请求都要读配置与密钥，如果主库是远程的，那就是每请求一次网络往返。
所以本地必须常驻一份投影——本地 SQLite 不是"临时文件"，是架构里的缓存层；
而 SinkPort 才是"把数据送到主库"的正解。

---

## 1. SinkPort（推荐先做这一端）

### 1.1 契约

实现一个类，默认导出一个实例即可。只有 `describe()` 和 `write()` 是必需的。

```js
// sinks/my-pg.mjs
import { Sink } from '../../src/sink/port.mjs';

export default class MyPgSink extends Sink {
  describe() {
    return {
      id: 'my-pg',
      type: 'postgres',
      capabilities: { idempotentKeys: true, batch: true },
    };
  }

  async ensure() {
    // 建连、检查表结构；失败直接抛，框架会把状态标成 down 并按策略重试
    this.pool = await connect(process.env.PG_URL);
    await this.pool.query(`
      create table if not exists gateway_requests (
        request_id text primary key,
        tenant_id text, business_id text, model_id text,
        status text, input_tokens int, output_tokens int,
        latency_ms real, created_at timestamptz
      )`);
  }

  async write(batch, { signal }) {
    // 至少一次语义：同一 request_id 可能来两次，靠主键/on conflict 去重
    const values = batch.map((e) => [e.requestId, e.tenantId, e.businessId, e.modelId,
      e.status, e.inputTokens, e.outputTokens, e.latencyMs, e.createdAt]);
    await this.pool.query(`
      insert into gateway_requests
      select * from unnest($1::gateway_requests[]) 
      on conflict (request_id) do nothing`, [values]);
  }

  async close() {
    await this.pool?.end();
  }
}
```

### 1.2 五条硬语义

| 约定 | 含义 |
|---|---|
| **至少一次** | `write` 成功前，框架不会推进游标、不会丢批次。可能重复投递。 |
| **按 `requestId` 去重** | 每条流水都带本地唯一的 `requestId`（`request_logs.request_id`）。 |
| **整批或整批不投** | 抛错 = 整批未接受，框架整批重投。部分接受时返回 `{ rejected: [{requestId, retryable}] }`：只要有一条 `retryable !== false`，仍按整批失败处理；全部 `retryable === false` 才记为已投递。 |
| **必须尊重 signal** | 框架会按 `timeout_ms` 中止；不遵守只会被判失败并重试（可能重复）。 |
| **不要吞异常** | 错误信息会进 `/metrics`、日志和状态，是排障唯一线索。 |

### 1.3 框架替你做的事（不要自己实现）

- 积压与批量（`batch_size` / `interval_ms`）
- 超时（`timeout_ms`）与中止信号
- 退避重试（`retry_base_ms` / `retry_max_ms`）
- 溢出与失败策略（见下表）
- 游标持久化（本地 `sink_cursors` 表）+ 重启后续投
- 演示数据（`data_source='seed'`）永远不会被补投：入队与补齐两条路径都会过滤，计入 `ignored`
- 背压隔离：`write` 永远在独立任务里跑，**绝不会阻塞请求**
- 可观测：`/metrics` 暴露 `smart_gate_sink_*`

### 1.4 策略（客户配置，框架执行）

```yaml
backfill:
  enabled: true                    # 默认 false：仅本地
  sink: ./sinks/my-pg.mjs          # none | 相对 rootDir 的路径
  batch_size: 500
  interval_ms: 1000
  timeout_ms: 5000
  max_backlog: 200000              # 积压上限（条）
  on_overflow: drop_oldest         # drop_oldest | drop_newest | stop_accepting
  on_failure: retry                # retry | drop | dead_letter | stop
  retry_base_ms: 500
  retry_max_ms: 30000
  catch_up: true                   # 重启后从本地库补齐游标之后的流水
  dead_letter_path: ./data/dead-letter.ndjson
```

| `on_failure` | 行为 | 适用 |
|---|---|---|
| `retry`（默认） | 指数退避，批次保留 | 主库短暂抖动 |
| `drop` | 丢弃该批并推进游标 | 可用性优先，宁丢不堵 |
| `dead_letter` | 写 NDJSON 死信后推进游标 | 事后对账 |
| `stop` | 标记 down，保留积压 | 数据完整性优先，等人工介入 |

| `on_overflow` | 行为 |
|---|---|
| `drop_oldest`（默认） | 丢最老、保最新，游标随之前进（重启不再补投这批） |
| `drop_newest` | 拒收新数据，积压保留 |
| `stop_accepting` | 整条出站链路停摆，只保留已有积压 |

### 1.5 验收

```bash
node scripts/conformance.mjs --sink ./sinks/my-pg.mjs --verbose
node --test tests/sink-contract.test.mjs
```

`conformance.mjs` 不需要网关在运行，它会真的调用你的 `ensure/write/close`，
并用框架引擎跑一遍"批量 + 游标推进"。**没跑通不要接进生产。**

### 1.6 参考实现

`src/sink/example.mjs`：把流水写成 NDJSON 的完整例子（含 `ensure/write/close`）。
`src/sink/none.mjs`：默认空实现，说明"什么都没做"也是合法实现。

---

## 2. StorePort（把配置也放进主库时才需要）

### 2.1 现状

内置驱动只有 `sqlite`。要接其它存储，需要实现一个与 `src/repo.mjs` 中 `Store`
同形态的类，然后：

```js
import { registerStoreDriver } from './src/store/index.mjs';

registerStoreDriver('mydb', ({ config, dialect }) => new MyStore(config, dialect));
```

配置：

```yaml
storage:
  driver: mydb
```

启动时 `createStore({ driver, db, config })` 会解析驱动；未注册会立刻报错并提示本文件。

### 2.2 必须实现的方法

以 `Store` 为参考实现（方法名与签名保持一致）。按重要性分三层：

**A. 请求热路径（缺一不可）**

```
authenticateKey  touchApiKey  getTenant  getUser  getBusiness
getModel  resolveModel  listEndpoints  pickEndpoint  endpointApiKey
canAccessModel  canAccessService  getService  serviceApiKey
insertRequestLog  updateRequestLog  accumulateUsage  recordEndpointResult  appendAudit
countRequestLogs  listRequestLogs  getRequestLog
```

**B. 管理端与看板**

```
listTenants/getTenant/createTenant/updateTenant/upsertTenant
listUsers/getUser/createUser/updateUser/upsertUser
listBusinesses/getBusiness/createBusiness/updateBusiness/upsertBusiness
listApiKeys/getApiKey/createApiKey/pauseApiKey/resumeApiKey/revokeApiKey/deleteApiKey
keyUsage/keyUsageSeries/keyUsageBreakdown  setKeyPolicy  redeemInvitation
listModels/getModel/createModel/updateModel/upsertModel/deleteModel
createEndpoint/updateEndpoint/upsertEndpoint/deleteEndpoint
listServices/getService/createService/updateService/upsertService/deleteService
listServers/getServer/createServer/updateServer/upsertServer/deleteServer
overview/usageSeries/usageBreakdown/percentile/modelStatus
experienceBreakdown/listSlaPolicies/upsertSlaPolicy/deleteSlaPolicy/evaluateSla
listAudit/getSetting/setSetting/allSettings/entityCounts/pruneOldData
```

**C. 出站补投（启用 backfill 时必须）**

```
getSinkCursor  setSinkCursor  listUndeliveredLogs
```

语义要求（与 SQLite 实现一致，`tests/store-contract.test.mjs` 会验）：

- `createX` 冲突返回 `GatewayError('already_exists', 409)`；`updateX` 缺失返回 404
- `transaction(fn)` 内抛错必须整体回滚
- 聚合表 upsert 必须**累加**而不是覆盖
- `listUndeliveredLogs` 必须排除 `data_source='seed'`（演示数据不补投）

### 2.3 方言

`src/store/dialect.mjs` 收敛了两种无法跨库通用的 SQL：JSON 数组匹配、时间分桶。
新增一种存储时，在那里加一个 dialect 对象即可，不要把它们写回 repo。

**已知未收敛项**：`repo.mjs` 里还有 12 处 `insert ... on conflict ... do update`
直接写在 SQL 里。接非 SQLite 存储前需要把它们改成由驱动自己生成（或用该库的方言写法）。
这也是为什么本文档建议**优先做 SinkPort**：那条路不需要动这 12 处。

### 2.4 验收

```bash
node --test tests/store-contract.test.mjs
SMART_GATE_TEST_DRIVER=mydb node --test tests/store-contract.test.mjs
```

---

## 3. 排障：看这几个指标

```
smart_gate_sink_pending              积压条数（持续增长 = 推不出去）
smart_gate_sink_delivered_total      已投递
smart_gate_sink_ignored_total        已忽略（演示数据 seed，永不补投）
smart_gate_sink_dropped_total        已按策略丢弃
smart_gate_sink_rejected_total       被拒收（溢出策略）
smart_gate_sink_failed_batches_total 失败批次数
smart_gate_sink_cursor               已投递到的 request_logs.id 水位
```

配套判断：

| 现象 | 含义 | 处理 |
|---|---|---|
| `pending` 涨、`failed_batches` 涨 | sink 抛错 | 看日志里的 `error`；修好后自动退避重试 |
| `pending` 不涨、`dropped` 涨 | 溢出策略在丢数据 | 提高 `max_backlog` 或排查下游吞吐 |
| 重启后 `pending` 突然变多 | `catch_up` 在工作 | 正常；这些是断网期间攒的流水 |
| `pending` 一直是 0 但主库没数据 | `sink` 配成 `none`，或 `enabled: false` | 启动日志会有一行告警 |

---

## 4. 框架**不**提供（避免误解）

- 不提供具体主库的驱动（PostgreSQL / MySQL / ClickHouse 都算二次开发）
- 不管理主库的表结构与迁移（除了本地 SQLite）
- 不保证投递顺序（批次内保序，跨批不保证）
- 不做跨库事务：本地落库成功即视为"已接收"，出站是独立的最终一致链路
- 不自动重放死信（死信是文件，重放策略由客户决定）
