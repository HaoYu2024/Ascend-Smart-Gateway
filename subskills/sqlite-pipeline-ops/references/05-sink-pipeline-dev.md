# 05 · 对接管道开发与运维（SinkPort / backfill）

> 适用：客户要把网关流水推到自己的主库 / 数仓 / HTTP 接口；或排查"推没推上去、积压为什么不降"。
> 代码入口：`src/sink/port.mjs`（契约）、`src/sink/manager.mjs`（队列/重试/游标）、`src/sink/example.mjs`（模板）。

## 1. 数据怎么走

```
请求落库  request_logs(id 自增)
              │
              │  ① 出队：id > sink_cursors.cursor 且 data_source <> 'seed'
              ▼
        backfill 队列（内存，max_backlog 上限）
              │  ② 每 interval_ms 取一批（batch_size），带 timeout_ms 硬超时
              ▼
        SinkPort.write(batch) —— 你自己实现
              │  ③ 成功（或全部 rejected.retryable=false）→ 游标前进 + 落库
              └─ 失败 → 按 on_failure 处理（retry / drop / dead_letter / stop）
```

**关键语义**：游标只前进、且只在"整批被接受"后前进。但 `on_failure=drop|dead_letter`
**也会推进游标**——数据被丢弃但队列照样排空。所以：

> **积压 = 0 不代表数据到了对端**，只代表队列空了。
> 要证明数据到了，必须 `pipe.mjs verify --remote-db <对端快照>`。

## 2. 契约五条（`src/sink/port.mjs`）

1. **至少一次**：`write` 返回成功前，框架不丢批次、不推进游标 → 同一条可能来两次。
2. **幂等靠 `requestId`**：batch 里每条都带 `requestId`（本地唯一），对端按它去重
   （`insert ... on conflict(request_id) do nothing`）。
3. **不阻塞**：`write` 在独立任务里跑，可以慢 IO；但**必须尊重 `signal`**，否则只会撞框架超时。
4. **整批或整批不投**：抛错 = 整批未接受，框架重投。要表达部分接受就返回
   `{ accepted, rejected: [{ requestId, retryable }] }`；只要还有 `retryable !== false` 的条目，
   框架仍按整批失败重投。
5. **不吞异常**：错误信息放 `Error.message`，它会进日志与 `/metrics`。

另：`ensure()` 失败 → 状态 `down`，需要修好并**重启**才会重新建连。

## 3. 生成骨架（别从零写）

```bash
NODE=dist/node-runtime/node.exe
P=subskills/sqlite-pipeline-ops/scripts/pipe.mjs

# 三种模板：http（POST 批量 JSON）/ sqlite（写另一个库）/ ndjson（先落文件）
$NODE $P scaffold --id my-http-sink --type http --out sinks/my-http-sink.mjs
```

实测输出（注意 `sink` 配置要填**模块路径**，不是 id）：

```
已生成 E:\smart-gate\sinks\my-http-sink.mjs（type=http, id=my-http-sink）
import 写法：../src/sink/port.mjs

接下来：
  1) 实现 ensure()/write()/close()，把对端地址与凭据放 .env（不要写进代码）
  2) 契约自检（不需要网关在跑）：
     node scripts/conformance.mjs --sink "E:\smart-gate\sinks\my-http-sink.mjs" --profile blank
  3) 在 config/gateway.<profile>.yaml 打开管道（sink 填模块路径，不是 id）：
     backfill: { enabled: true, sink: "sinks/my-http-sink.mjs" }
```

生成器会自动选 import 写法：同一盘符用相对的 `../src/sink/port.mjs`，跨盘符用
`file:///E:/smart-gate/src/sink/port.mjs`（ESM 不接受 `E:\...` 裸路径）。

## 4. 契约自检（上线前必须 6/6）

```bash
# sqlite 模板实测（真实跑过：含幂等重投与游标推进）
$env:SG_SINK_DB = "$env:TEMP\sink-target.db"
node scripts/conformance.mjs --sink E:\smart-gate\sinks\my-http-sink.mjs --profile blank
```

实测通过时的样子：

```
出站 sink 一致性验收 · 端口 v1
✓ 模块可加载且满足端口契约
✓ ensure() 建连成功
✓ write() 接受单条流水
✓ 重复投递不破坏连接（至少一次语义）
✓ 经框架引擎投递：批量 + 游标推进
✓ close() 正常释放
6/6 通过
```

它跑的是**真 `SinkManager`**（不只调你的方法），所以能发现"游标不推进""重复投递把连接搞坏"这类问题。

## 5. 打开管道（配置）

`config/gateway.<profile>.yaml`：

```yaml
backfill:
  enabled: true
  sink: sinks/my-http-sink.mjs   # 相对项目根；也可绝对路径
  batch_size: 500                # 1..5000
  interval_ms: 1000              # 50..600000
  timeout_ms: 5000               # 100..300000，硬超时，超时算失败
  max_backlog: 200000            # 内存积压上限，超了按 on_overflow 处理
  on_overflow: drop_oldest       # drop_oldest|drop_newest|stop_accepting
  on_failure: retry              # retry|drop|dead_letter|stop
  retry_base_ms: 500
  retry_max_ms: 30000
  catch_up: true                 # 重启后把游标之后的旧流水补投（本地库即缓冲）
  dead_letter_path: data/<profile>/dead-letter.ndjson
```

配套注意：

- `catch_up` 依赖本地保留期，`storage.log_retention_days` 建议 ≥ 3，否则重启后补不回来。
- 对端地址/密码/token 只进 `.env`，配置里写变量名。
- 生产建议 `on_failure: retry`（能追平），配合下面 §6 的监控；`stop` 只适合"宁可停也不能串数据"。

## 6. 上线顺序（照这个来，别跳）

```bash
NODE=dist/node-runtime/node.exe

# ① 自检
node scripts/conformance.mjs --sink <模块> --profile blank          # 必须 6/6

# ② 配置打开 + 重启网关
node src/main.mjs --profile blank                                    # Ctrl+C 后重启
#   启动日志里应出现 sink 的 id 与 cursor

# ③ 看现状（配置/游标/积压/死信/运行中指标）
$NODE subskills/sqlite-pipeline-ops/scripts/pipe.mjs status --profile blank --base http://127.0.0.1:3334

# ④ 看队首长什么样
$NODE subskills/sqlite-pipeline-ops/scripts/pipe.mjs tail --profile blank --limit 5

# ⑤ 对账（等积压归零后再做）
$NODE subskills/sqlite-pipeline-ops/scripts/pipe.mjs verify --profile blank --remote-db <对端快照.db>
```

`status` 的判读规则（脚本已经帮你写好）：

| 现象 | 含义 |
|---|---|
| 游标停在原地 + 积压涨 | 对端不可用 / `write` 一直抛错（看网关日志里的 `lastError`） |
| 积压 = 0 但游标没动 | 一直没有新流水（看 `max id` 是否也没变） |
| 死信文件在长 | `on_failure=dead_letter` 生效：这批数据被永久放弃，要人工重放 |
| `pending>0` 且 `backoff` | 退避中，属正常；持续 >10 分钟要查对端 |
| 多条游标 | 一个本地库接了多个 sink，各自独立推进 |

`/metrics` 里的对应指标：`smart_gate_sink_pending`、`smart_gate_sink_cursor`、
`smart_gate_sink_delivered_total`、`smart_gate_sink_failed_batches_total`、
`smart_gate_sink_dropped_total`、`smart_gate_sink_enabled`。

## 7. 故障注入（验证你的实现够不够硬）

```bash
# A. 对端 500：把实现里的 URL 指到一个会返回 500 的服务
#    预期：failed_batches 涨、游标不动、积压不降、日志有 lastError、status 显示 backoff/down

# B. 对端很慢：sleep 超过 timeout_ms
#    预期：框架 abort 掉 → 算失败 → 重投。你的 write 必须尊重 signal，否则会留下孤儿请求

# C. 部分接受：返回 { accepted: n-1, rejected: [{ requestId, retryable: false }] }
#    预期：整批算 delivered，rejected 计入指标，游标前进

# D. 断网重启：停掉对端 → 重启网关 → 恢复对端
#    预期：catch_up 把游标之后的流水补投回来；游标单调不回退
```

## 8. 常见错误清单

| 错误 | 后果 | 正确做法 |
|---|---|---|
| `write` 里吞异常 `catch {}` | 框架以为成功，游标前进，数据丢了 | 抛出去，让框架重投 |
| 没给 `fetch` 传 `signal` | 超时后请求还在跑，重复写 | `fetch(url, { signal })` |
| 用 `created_at` 当幂等键 | 同一秒多条会互相覆盖 | 用 `requestId` |
| 在 `write` 里做"先查再插" | 并发下会重复 | 用唯一约束 + `on conflict do nothing` |
| `ensure()` 里静默降级（连不上就跳过） | 状态看着正常，实际没写 | 连不上就抛，让状态变 `down` |
| 配置里 `sink` 填 id 而不是路径 | 加载失败/走错模块 | 填模块路径（相对项目根或绝对路径） |
| 把 seed 数据推给客户 | 对账永远对不上 | 框架已排除 `data_source='seed'`，别自己改成推 |

## 9. 换后端时不要动的地方

`src/sink/manager.mjs` 里的队列、批量、超时、退避、游标、死信、背压隔离都是框架责任；
换 PG / Kafka / HTTP 只写 `SinkPort` 一个模块。**不要把重试逻辑写进 write()**，
两层重试会放大流量。契约测试 `tests/sink-contract.test.mjs` 与 `scripts/conformance.mjs` 都是对着端口写的。
