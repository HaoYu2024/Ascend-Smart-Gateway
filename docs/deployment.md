# 部署手册（V0.1）

## 1. 环境要求

| 项目 | 最低 | 推荐 | 说明 |
|---|---|---|---|
| CPU | 2 vCPU | 4 vCPU | 只做转发、计量与看板，不做推理 |
| 内存 | 1 GB | 2 GB | 主要取决于并发连接数与 Node 堆 |
| 磁盘 | 250 MB + 流水 | 50–100 GB | 见 §7 容量估算 |
| Node.js | 22.5（22.13+ 无需 `--experimental-sqlite`） | **24.x** | `node:sqlite` 为内置模块，无 npm 依赖 |
| 操作系统 | Linux x86_64 / aarch64、Windows 10+ | — | 容器镜像基于 `node:24-alpine` |
| 网络 | 能访问推理服务 | — | 不需要访问公网（除非上游在公网） |
| NPU | **不需要** | — | 网关部署在 CPU 侧 |
| Kubernetes | **不需要** | — | 单容器即可 |

验证 Node 是否可用：

```bash
node --version
node -e "const {DatabaseSync}=require('node:sqlite'); console.log('sqlite ok', sqliteVersion())"
```

---

## 2. 离线安装

网关没有任何 npm 依赖，交付物是**源码目录 + Node 运行时**。

仓库不包含 Node.js 运行时。联网构建机可以安装 Node.js 22.5+ 后打包；离线交付包制作方法见 [Node.js 便携运行时与离线包制作](node-runtime.md)。该方法会将目标平台运行时嵌入交付包，目标机无需安装 Node 或联网下载 npm 依赖。

```bash
# 1) 解压交付包
unzip ascend-smart-gateway-blank-0.11.0.zip -d /opt
cd /opt/ascend-smart-gateway-blank-0.11.0

# 2) 使用已嵌入运行时的离线包，或准备 Node.js 24.x 并加入 PATH
#    可在联网构建机解压官方 Linux 发行包后，通过 SMART_GATE_NODE_RUNTIME 打包进 runtime/
export PATH=/opt/node-v24.21.0-linux-x64/bin:$PATH

# 3) 启动空白版
./start-blank.sh
# 或
node src/main.mjs --profile blank --host 0.0.0.0 --port 3334
```

启动日志示例：

```
数据库迁移完成 {"version":1}
深度监控未启用（L1/L2 指标按需开启）

  监听地址   : http://0.0.0.0:3334
  管理看板   : http://0.0.0.0:3334/admin/
  管理员令牌 : <24 字节随机串>  (新生成)
  令牌文件   : /opt/.../data/blank/admin-token.txt
  数据库     : /opt/.../data/blank/gateway.db   (schema v1)
  逻辑模型   : 0 个 / 端点 0 个 / 租户 0 个 / 业务 0 个
```

---

## 3. 空白版初始化（客户局点）

1. 浏览器打开 `http://<host>:3334/admin/`，粘贴 `data/blank/admin-token.txt` 内容登录；
2. 按「初始化向导」顺序操作：

| 步骤 | 操作 | 说明 |
|---|---|---|
| 1 | 新建租户 | 组织/部门，如 `t001 智慧园区` |
| 2 | 新建用户 | 个人或服务账号，如 `u003 智能体平台服务账号` |
| 3 | 新建业务 | 算力归属的最小单元，如 `b007 园区智能体助手` |
| 4 | 签发 API Key | 选择租户/用户/业务，**明文只显示一次** |
| 5 | 注册逻辑模型 | 业务系统调用的名字，如 `qwen-general` |
| 6 | 绑定端点 | 真实推理地址，如 `http://10.0.0.11:8000/v1` |
| 7 | 设置 SLA | 成功率 / P95 TTFT 目标 |

3. 用签发的 Key 验证：

```bash
curl http://127.0.0.1:3334/v1/chat/completions \
  -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen-general","messages":[{"role":"user","content":"你好"}]}'
```

---

## 4. 配置参考

配置文件：`config/gateway.local.yaml` / `config/gateway.blank.yaml`（也用 `--config` 指定任意路径）。

### 4.1 server

| 键 | 默认 | 说明 |
|---|---|---|
| `host` | `127.0.0.1`（local）/ `0.0.0.0`（blank） | 监听地址，可用 `SMART_GATE_HOST` 覆盖 |
| `port` | `3333`（local）/ `3334`（blank） | 监听端口，可用 `SMART_GATE_PORT` 覆盖 |
| `public_url` | — | 对外访问地址（用于展示） |
| `admin_path` | `/admin` | 管理看板与 API 前缀 |
| `body_limit_bytes` | `8388608` | 请求体上限 |
| `cors_origins` | `[]` | 允许的跨域源，`["*"]` 表示全部 |
| `trust_proxy` | `true` | 是否信任 `X-Forwarded-For` |
| `test_endpoints` | `false` | 是否开启 `/__test/*`（压测专用，生产必须关闭） |
| `shutdown_grace_ms` | `15000` | 停机排空等待时间；期间 `/readyz` 返回 503，不再接新请求 |

### 4.2 storage

| 键 | 默认 | 说明 |
|---|---|---|
| `driver` | `sqlite` | V0.1 仅 SQLite |
| `path` | `./data/<profile>/gateway.db` | 数据库文件 |
| `journal_mode` | `WAL` | 建议保持 WAL |
| `busy_timeout_ms` | `5000` | 锁等待 |
| `store_content` | `false` | **是否保存 Prompt/回答正文**，默认关闭 |
| `log_retention_days` | `90` | 流水保留天数，定时清理 |
| `flush_interval_ms` | `200` | 批量写盘间隔 |

### 4.3 security

| 键 | 默认 | 说明 |
|---|---|---|
| `admin_token` | 空 | 为空则读取/生成 `admin_token_file` |
| `admin_token_file` | `data/<profile>/admin-token.txt` | 权限 0600 |
| `rate_limit_per_minute` | `0` | 0 表示不限流；生产建议按业务配置（如 120） |
| `max_inflight_per_key` | `0` | 单 Key 并发上限，0 表示不限制；超出返回 429 |
| `strict_key_format` | `true` | 校验三段身份格式 |

### 4.4 metering / aggregation / upstream

| 键 | 默认 | 说明 |
|---|---|---|
| `metering.inject_stream_usage` | `true` | 向 OpenAI 端点注入 `include_usage` 以获取权威 usage |
| `metering.estimate_tokens` | `true` | 缺失 usage 时估算 |
| `metering.slow_request_ms` | `30000` | 慢请求阈值（日志） |
| `aggregation.incremental` | `true` | 请求级增量聚合 |
| `aggregation.retention_days` | `400` | 聚合保留天数 |
| `upstream.timeout_ms` | `600000` | 上游整体超时预算 |
| `upstream.max_retries` | `1` | 连接类错误（`upstream_unreachable`）自动重试次数；超时与流中断不重试 |
| `upstream.user_agent` | `ascend-smart-gateway/0.1.0` | 上游 UA |
| `upstream.session_header` | `x-opencode-session` | 会话标识头（前缀缓存友好） |

### 4.5 observability（可选）

```yaml
observability:
  engine_metrics:
    enabled: true          # 抓取 vLLM / MindIE /metrics
    interval_seconds: 30
  npu_exporter:
    enabled: true
    endpoint: http://10.0.0.11:9100/metrics
    interval_seconds: 30
```

未启用时，看板明确显示「未接入」。

### 4.5.1 debug（调测沙盒，V0.14）

```yaml
debug:
  enabled: true                # false 时 /admin/api/debug/* 全部 503
  allow_tenant_admin: true     # 租户管理者令牌能否进沙盒（仍限本租户）
  allow_authorized_keys: true  # 被授权的 API Key 能否进沙盒
  timeout_ms: 120000           # 单次调测总预算（含首字等待）
  max_batch_size: 8            # Batch 预演一次最多几条
  max_concurrency: 4           # 每批并发
  history_limit: 500           # 历史列表上限
  retention_days: 30           # debug_runs 保留天数
  store_content: true          # 历史是否保存 Prompt / 回答正文
  affect_endpoint_health: true # 调测结果是否计入端点健康度
  record_metering: false       # 是否把调测流量写进业务流水（默认关闭，避免污染统计）
```

要点：
* 调测**不写** `request_logs` 与聚合表；历史在 `debug_runs`，按保留期清理；
* 跨租户模拟只有平台管理员令牌可以；被授权 Key 只能模拟本租户；
* 只在管理端开放，不新增对外端口；如需完全关闭，把 `enabled` 置 false 即可（无需删表）。


### 4.6 环境变量

| 变量 | 说明 |
|---|---|
| `SMART_GATE_PROFILE` | `local` / `blank` |
| `SMART_GATE_HOST` / `SMART_GATE_PORT` | 覆盖监听地址（容器内必须 `0.0.0.0`） |
| `SMART_GATE_ADMIN_TOKEN` | 固定管理令牌 |
| `SMART_GATE_LOG_LEVEL` | `debug` / `info` / `warn` / `error` |
| `SMART_GATE_LOG_FORMAT` | `json`（默认）/ `pretty` |
| `OPENCODE_ZEN_API_KEY` | 本地环境版的上游密钥 |

`.env` 文件会被自动加载（不覆盖已有环境变量）。

---

## 5. 容器化部署

```bash
cd docker
cp .env.example .env          # 填写 OPENCODE_ZEN_API_KEY（本地版）
docker compose -f docker-compose.local.yml up -d --build
docker compose -f docker-compose.blank.yml up -d --build
```

* 镜像：`ascend-smart-gateway:0.1.0`，基于 `node:24-alpine`，非 root 运行；
* 数据卷：`../data/<profile>:/app/data/<profile>`，删容器不丢数据；
* 健康检查：`GET /healthz`。

查看令牌：

```bash
docker exec smart-gate-blank cat /app/data/blank/admin-token.txt
```

### 5.1 压测环境（模拟上游，不调用真实模型）

```bash
# 终端 1：模拟上游（OpenAI / Anthropic 协议 + 故障注入）
node scripts/mock-upstream.mjs --port 18090 --ttft 8 --tokens 48 --interval 4

# 终端 2：初始化压测身份并启动 perf 网关
node scripts/seed.mjs --profile perf --reset
node src/main.mjs --profile perf

# 终端 3：压测与安全测试
node scripts/load-test.mjs --profile perf --mode mixed --concurrency 150 --duration 60
node scripts/security-test.mjs --base http://127.0.0.1:18080 --profile perf
```

`perf` profile 会开启 `/__test/echo`（不经过模型的数据交换与计量验证）。
**该端点仅用于压测，生产 profile 必须保持 `server.test_endpoints: false`。**

---

## 6. 生产化建议

### 6.1 systemd

```ini
# /etc/systemd/system/smart-gate.service
[Unit]
Description=Ascend Smart Gateway
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/ascend-smart-gateway-blank-0.11.0
Environment=SMART_GATE_PROFILE=blank
Environment=SMART_GATE_HOST=0.0.0.0
ExecStart=/opt/node-v24.21.0-linux-x64/bin/node src/main.mjs --profile blank
Restart=always
RestartSec=3
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload && systemctl enable --now smart-gate
journalctl -u smart-gate -f
```

### 6.2 反向代理与 TLS

```nginx
server {
    listen 443 ssl http2;
    server_name gateway.example.com;

    location / {
        proxy_pass http://127.0.0.1:3334;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        # SSE 关键：关闭缓冲
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

### 6.3 数据备份

```bash
# 在线备份（VACUUM INTO 一致性快照，不阻塞读写，无需 sqlite3 命令行工具）
node scripts/backup.mjs --profile blank --out /backup/gateway-$(date +%F).db
```

Windows PowerShell：

```powershell
& .\dist\node-runtime\node.exe scripts\backup.mjs --profile blank --out D:\backup\gateway-20261211.db
```

脚本会输出备份大小并做 `integrity_check`。直接复制 `.db` 文件时，必须先停服务或执行
`PRAGMA wal_checkpoint(TRUNCATE)`，否则可能拿到缺少 WAL 内容的不完整快照。

备份文件包含上游服务密钥，需加密存储。

### 6.4 用 OpenCode / Claude Code 作为业务客户端

网关兼容 OpenAI 与 Anthropic 两种客户端协议，因此可以直接把现成的编码智能体接到网关后面，
用它们产生**真实业务形态的流量**（多轮对话、工具调用、流式输出），比压测工具更接近实际。

**OpenCode**（`opencode.jsonc`）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "smart-gate": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Ascend Smart Gateway",
      "options": {
        "baseURL": "http://127.0.0.1:3334/v1",
        // 使用某个业务的 API Key，而不是上游密钥
        "apiKey": "t001-u003-b007-<secret>"
      },
      "models": {
        "qwen-general": { "name": "Qwen General（网关）" },
        "qwen-agent": { "name": "Qwen Agent（网关）" }
      }
    }
  },
  "model": "smart-gate/qwen-general"
}
```

**Claude Code**：

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:3334
export ANTHROPIC_AUTH_TOKEN=t001-u003-b007-<secret>
claude
```

此时管理看板里出现的是真实业务调用：`tenant/user/business` 归属、TTFT、Token 与工具调用全部可计量。

**内置流量模拟器**（无客户端时使用）：

```bash
node scripts/load-sim.mjs --profile local --duration 20 --concurrency 6
```

它模拟 6 类业务（智能体、风控、知识库、Embedding、热线摘要、短信分类），并注入少量非法密钥与未知模型，
用于同时验证计量、错误归因与看板。

### 6.5 安全加固清单

- [ ] 修改默认管理令牌，令牌文件权限 0600，数据目录 0700
- [ ] 管理面不直接暴露公网，或置于 VPN / 白名单之后
- [ ] 上游推理服务限制来源 IP，仅允许网关访问
- [ ] 开启反向代理的 TLS 与访问日志
- [ ] 定期导出流水并做容量规划
- [ ] 明确 `store_content` 是否启用（默认关闭）

---

## 7. 容量估算

单条流水约 0.5 KB（不含正文）：

| 日均请求 | 90 天记录数 | 原始数据 | 含索引规划 |
|---|---|---|---|
| 1 万 | 90 万 | ~450 MB | 0.7–0.9 GB |
| 10 万 | 900 万 | ~4.5 GB | 7–9 GB |
| 43 万（0.5 QPS） | 3 900 万 | ~19 GB | 30–40 GB |

演示库（约 2 万条 + 聚合）实测约 12 MB。SQLite 在单机、十万级日请求量下足够；多实例或千万级日请求应切换 PostgreSQL。

---

## 8. 升级

1. 备份数据库；
2. 停止服务；
3. 替换代码目录（保留 `data/` 与 `config/`）；
4. 启动 —— 启动时执行 schema 迁移（`PRAGMA user_version` 递增）；
5. 验证 `GET /readyz` 与 `npm run smoke`。

迁移是单向的；回滚需同时回滚数据库备份。

---

## 9. 排障

| 现象 | 排查 |
|---|---|
| 启动报 `Cannot find module 'node:sqlite'` | Node 版本过低；升级到 24.x，或 Node 22 加 `--experimental-sqlite` |
| 端口被占用 `EADDRINUSE` | `--port` 换端口，或停掉旧进程 |
| 所有请求 401 | 检查 Key 是否被吊销/过期；租户/用户/业务是否停用 |
| 502 `upstream_unreachable` | 网关到推理服务的网络；`/admin/api/models` 里「测试连通性」 |
| 504 `upstream_timeout` | 调大 `upstream.timeout_ms`；检查推理队列是否积压 |
| 503 `no_endpoint_available` | 端点是否启用、健康状态是否 `down`（连续 3 次失败会摘除） |
| 流式响应不刷新 | 反向代理关闭 `proxy_buffering`；确认没有中间件缓存 |
| 看板空白 | 浏览器控制台是否 401；确认令牌与 `admin_path` |
| 上游返回 400 `temperature is deprecated` | 该模型不支持该参数，属上游限制，网关原样透传 |
| 计量 `usage_source=estimated` | 上游未返回 usage；确认 `inject_stream_usage` 生效 |

日志：默认 JSON 单行，`SMART_GATE_LOG_FORMAT=pretty` 可切换为人类可读。

```bash
journalctl -u smart-gate -f | jq -r 'select(.level=="error") | .msg'
```
