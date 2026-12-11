# 02 · 本地库常见查询（实测可跑）

> 适用：写分析 SQL、核对口径、给看板/复盘取数。
> 前置：`S=subskills/sqlite-pipeline-ops/scripts/sq.mjs`、`NODE=dist/node-runtime/node.exe`。
> 所有命令都在 `E:\smart-gate` 下执行。默认只读，`--format` 可换 `json/csv/md`。

## 0. 先确认口径：seed 数据不是业务流量

```bash
$NODE $S "select data_source, count(*) n, min(created_at) first_at, max(created_at) last_at
          from request_logs group by 1 order by n desc"
```

实测（local 库）：

```
seed   20811   2026-11-28T16:01:12Z ~ 2026-12-11T08:29:58Z
live      24   2026-12-11T09:28:21Z ~ 2026-12-11T10:23:50Z
```

**做业务分析时 `where data_source <> 'seed'`**，否则统计的是造数脚本。出站补投也一样跳过 seed
（`src/repo.mjs#listUndeliveredLogs`），所以别用"总行数"当积压。

## 1. 总量与状态分布

```bash
$NODE $S "select status, count(*) c, round(avg(latency_ms),1) avg_ms
          from request_logs group by 1 order by c desc"
```

```
success       20617   6157.0
cancelled       128   6034.5
timeout          55  32412.3
error            32   6274.5
unauthorized      3      0.7
```

判读：`timeout` 的平均延迟明显高一个量级（32s）——这是 `upstream.timeout_ms` 打满，
不是模型慢；`cancelled` 是客户端 `499`，看业务侧体验不要算进失败率分母的同一口径。

## 2. 失败原因（比 status 更能定位）

```bash
$NODE $S "select status, coalesce(error_code,'(none)') error_code, http_status, count(*) n
          from request_logs where status <> 'success'
          group by 1,2,3 order by n desc limit 10"
```

实测：`client_cancelled/499` 128、`upstream_timeout/504` 55、`upstream_error/502` 21、
`invalid_request/502` 8、`model_overloaded/502` 3、`missing_credentials/401` 3。

对着主技能 §9 的故障表看：`502` 类先查上游地址，`401` 类先查 Key。

## 3. 延迟分位（不用扩展函数）

```bash
$NODE $S "select
  (select latency_ms from request_logs where latency_ms is not null order by latency_ms
     limit 1 offset (select cast(count(*)*0.5 as integer) from request_logs where latency_ms is not null)) p50_ms,
  (select latency_ms from request_logs where latency_ms is not null order by latency_ms
     limit 1 offset (select cast(count(*)*0.95 as integer) from request_logs where latency_ms is not null)) p95_ms,
  (select count(*) from request_logs where latency_ms is not null) n"
```

实测：`p50=5566 p95=16967 n=20835`（local 是演示流量，别拿来当 SLA 结论）。

换成 `ttft_ms` / `ttfb_ms` / `itl_p95_ms` 就是首字与流式间隔分位。**注意 `n`**：
分位是在非空值上算的，`n=0` 时不要把它当 0ms。

## 4. 按天趋势（成功率）

```bash
$NODE $S "select substr(created_at,1,10) day, count(*) n,
                 sum(case when status='success' then 1 else 0 end) ok,
                 round(100.0*sum(case when status='success' then 1 else 0 end)/count(*),1) ok_pct
          from request_logs where data_source <> 'seed'
          group by 1 order by 1 desc limit 7"
```

`substr(created_at,1,10)` 用得上 `idx_logs_created`；`strftime('%Y-%m-%d', created_at)` 在 SQLite 里
对 TEXT 列也能走索引，但 `strftime('%Y-%m', ...)` 分组就用不上了，别在大表上这么写。

## 5. 模型 / 租户 / 业务维度的用量

```bash
$NODE $S "select model_id, count(*) n, sum(input_tokens) in_tok, sum(output_tokens) out_tok
          from request_logs where model_id is not null
          group by 1 order by n desc limit 10"

$NODE $S "select tenant_id, business_id, count(*) n
          from request_logs where data_source <> 'seed'
          group by 1,2 order by n desc limit 10"
```

## 6. 聚合表核对（怀疑看板与流水不一致时）

```bash
$NODE $S "select (select count(*) from request_logs) logs,
                 (select sum(requests) from usage_hourly) hourly_requests,
                 (select sum(requests) from usage_daily)  daily_requests,
                 (select sum(input_tokens+output_tokens) from request_logs) tok_logs,
                 (select sum(input_tokens+output_tokens) from usage_daily) tok_daily"
```

实测全部相等（`20835` / `20835` / `20835` / `32560146` / `32560146`）。
**不相等就是聚合写漏了**：查 `aggregation.incremental` 与 `metering.flush_interval_ms`，
以及是不是有人直接写了 `request_logs` 而没走 `store.accumulateUsage`。

## 7. 密钥现状（含有效期口径）

```bash
$NODE $S "select status,
                 case when expires_on is null then '永久'
                      when expires_on < date('now') then '已过期'
                      else '有效' end as expiry,
                 count(*) n
          from api_keys group by 1,2"
```

判读用 `expires_on`（日期口径，到期日当天仍可用），不要用 `expires_at`（旧字段，精确时刻）。
过期/暂停的详细语义见主技能 §4.3 / §9。

## 8. 服务器与部署形态（体验分析用的维度）

```bash
$NODE $S "select s.name, s.kind, s.npu_model, s.npu_count,
                 count(l.id) n
          from servers s left join request_logs l on l.server_id = s.id
          group by s.id order by n desc"

$NODE $S "select deployment_mode, status, count(*) n
          from request_logs where deployment_mode is not null
          group by 1,2 order by n desc"
```

## 9. 管道积压（口径与 `pipe.mjs` 一致）

```bash
$NODE $S "select count(*) backlog, min(id) first_id, max(id) last_id
          from request_logs
          where id > coalesce((select max(cursor) from sink_cursors), 0)
            and data_source <> 'seed'"
```

更完整的判读交给 `pipe.mjs status` / `verify`，别在这条 SQL 上另立口径。

## 10. 输出格式与安全

```bash
$NODE $S "..." --format json --limit 0        # 全量 JSON，接 jq/脚本
$NODE $S "..." --format csv --limit 0         # 导出给 Excel
$NODE $S "..." --explain                      # 看是否走索引
$NODE $S "..." --limit 0                       # 0 = 不截断（默认只显示 100 行）
```

- 参数一律 `--arg`：

  ```bash
  $NODE $S "select * from api_keys where tenant_id = ? and status = ?" --arg t001 --arg active
  ```

- 结果里的 `key_hash` / `key_lookup` 是哈希不是明文；**别把明文 Key 打印到日志或贴进报告**。
