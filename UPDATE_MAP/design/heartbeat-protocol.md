# 设计：集群心跳与成员协议（Cluster Heartbeat v1）

> 状态：**草案**（v0.26 实现前评审）
> 目标：让 3–16 个网关实例互相知道"谁活着、谁在排空、谁是旧版本"，并在 5 s 内安全摘除故障节点。
> 非目标：不做数据复制、不做共识、不做请求路由决策（路由由 LB 与会话哈希决定）。

---

## 1. 设计约束

| 约束 | 说明 |
|---|---|
| 零依赖 | 只用 `node:http` / `node:crypto` / `node:timers`，不引第三方库 |
| 裸机可用 | 不依赖 K8s API；K8s 下作为补充，不作为唯一机制 |
| 单向依赖 | 心跳失败**只能**影响"成员视图"与"告警"，不得直接中断已有连接 |
| 疑罪从无 | 不确定时不摘除；误摘除比晚摘 5 s 更糟 |
| 可观测 | 每个状态迁移都有日志与指标 |
| 可关闭 | `cluster.enabled=false` 时行为与单机完全一致 |

---

## 2. 拓扑与传输

```
        ┌──────────┐   1s 心跳（HTTP/1.1 keep-alive）   ┌──────────┐
        │ node A   │◀──────────────────────────────────▶│ node B   │
        │ :8080 业务│                                    │ :8080    │
        │ :8090 集群│◀────────┐                 ┌────────▶│ :8090    │
        └──────────┘         │                 │         └──────────┘
                             ▼                 ▼
                          ┌──────────────────────┐
                          │ node C :8090          │
                          └──────────────────────┘
```

- **独立端口**：`cluster.listen_port` 默认 `8090`，只绑定集群网络（`cluster.bind`，默认 `0.0.0.0` 但需防火墙限制）。
  业务端口不暴露内部接口，避免公网可达。
- **传输**：HTTP/1.1 + JSON，keep-alive 复用连接（每对节点一条长连接，16 节点 = 120 条连接，可忽略）。
- **TLS**：默认关闭（内网 + token）；`cluster.tls.enabled=true` 时用 mTLS（客户有 PKI 时启用）。
- **鉴权**：`cluster.token`（≥32 字节随机），放在 `x-sg-cluster-token`；常数时间比较。
  防重放：报文带 `ts`（毫秒）与 `nonce`，接收方拒绝 `|now-ts| > 30 s` 或重复 nonce（LRU 10k）。

---

## 3. 节点标识

| 字段 | 生成 | 说明 |
|---|---|---|
| `nodeId` | 首次启动生成 UUID，持久化到 `data/cluster-node.json` | 重建容器若挂载同一 data 目录则不变；否则视为新节点 |
| `incarnation` | 每次进程启动 +1（持久化） | 用于"复活反驳"：收到比自己大的 incarnation 说明对方更新，接受其视图 |
| `startedAt` | 启动时间（ISO） | 展示用 |
| `version` | 应用版本（`0.26.0`） | 灰度期间识别新旧版本 |
| `configVersion` | 配置快照版本号 | 传播配置变更（DIST-07） |

**为什么需要 incarnation**：SWIM 中一个被误判为 DEAD 的节点可以通过更大的 incarnation 立即"反驳"并恢复 ALIVE，
而不必等超时。这对"GC 卡顿 6 s 后被判死"的场景很重要。

---

## 4. 报文

### 4.1 心跳请求

```http
POST /internal/cluster/heartbeat HTTP/1.1
content-type: application/json
x-sg-cluster-token: <token>

{
  "protocol": 1,
  "from": {
    "nodeId": "b1e4...",
    "incarnation": 7,
    "version": "0.26.0",
    "startedAt": "2026-12-11T02:00:00.000Z",
    "listenUrl": "http://10.0.0.12:8090"
  },
  "state": "ALIVE",                 // STARTING | ALIVE | DRAINING | LEFT
  "ts": 1765500000123,
  "nonce": "9f2c...",
  "load": {
    "inflight": 812,
    "rps1m": 64.3,
    "eventLoopP99Ms": 12.4,
    "rssBytes": 402653184,
    "cpuPercent": 61.2
  },
  "endpoints": [                    // 本实例视角的端点健康（建议，不强制）
    { "id": "ep-qwen-1", "state": "healthy", "consecutiveFailures": 0 },
    { "id": "ep-qwen-2", "state": "degraded", "consecutiveFailures": 2 }
  ],
  "members": [                      // 本地成员表摘要（gossip 传播）
    { "nodeId": "a1...", "incarnation": 3, "state": "ALIVE", "viewVersion": 12 },
    { "nodeId": "c9...", "incarnation": 5, "state": "SUSPECT", "viewVersion": 12 }
  ],
  "viewVersion": 13,                // 本地成员视图版本，单调递增
  "leaders": { "aggregator": "a1...", "prober": null }
}
```

### 4.2 心跳响应

```json
{
  "protocol": 1,
  "from": { "nodeId": "a1...", "incarnation": 3, "version": "0.26.0" },
  "state": "ALIVE",
  "viewVersion": 14,
  "members": [ ... ],               // 对方视图（用于合并）
  "configVersion": 42,
  "serverTime": 1765500000200
}
```

### 4.3 其他接口

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/internal/cluster/join` | 新节点加入，返回完整成员表 + 配置版本 |
| `POST` | `/internal/cluster/leave` | 计划内退出，广播 `LEFT` |
| `GET` | `/internal/cluster/state` | 运维排障：本节点视图、各成员 RTT、最近迁移 |
| `GET` | `/internal/cluster/health` | 集群整体：成员数、健康数、是否达到最小法定数 |

**大小限制**：报文 ≤64 KB（成员表 16 节点 × ~200 B ≈ 3 KB，端点表另计）；超出直接 413。

---

## 5. 成员状态机

```
                 join / 收到 2 次成功心跳
   STARTING ───────────────────────────────▶ ALIVE
      │                                       │  ▲
      │ 超时/启动失败                          │  │ 连续 2 次成功 + incarnation 更大
      ▼                                       │  │
   DEAD ◀───── 连续 5 次未响应 / φ ≥ 8 ─── SUSPECT
      ▲                                       │
      │                                       │ 收到 LEFT / SIGTERM
      │                                       ▼
      └──────────── 心跳恢复（需更大 incarnation）── DRAINING ──▶ LEFT
```

| 状态 | 参与路由（LB） | 计入可用性 | 心跳发送 | 说明 |
|---|---|---|---|---|
| `STARTING` | 否 | 否 | 是 | 尚未就绪 |
| `ALIVE` | 是 | 是 | 是 | 正常 |
| `SUSPECT` | 是（降权可选） | 是 | 是 | 怀疑，给 2 次机会 |
| `DEAD` | 否 | 否 | 否（由其他节点判定） | 故障，告警 |
| `DRAINING` | 否（`/readyz` 503） | 否 | 是（声明状态） | 计划内退出 |
| `LEFT` | 否 | 否 | 否 | 已退出，保留 5 min 后从表中删除 |

---

## 6. 检测算法

### 6.1 默认：固定阈值（简单、可预测）

```
每 interval（1s ±10% 抖动）：
  对每个成员 m：
    若 m.lastSeen > now - timeout(1.5s)：missed = 0；若 m.state == SUSPECT → 恢复 ALIVE
    否则 missed++
    若 missed >= 3 且 state == ALIVE → SUSPECT（记录 since）
    若 missed >= 5 且 state in (ALIVE, SUSPECT) → DEAD（告警、从 LB 摘除）
```

参数与依据：

| 参数 | 默认 | 依据 |
|---|---|---|
| `interval` | 1 s（≤8 成员）/ 2 s（>8） | 检测速度与流量折中；etcd 为 100 ms/1 s，我们的规模与要求更低 |
| `timeout` | 1.5 s = 1.5 × interval | 容忍一次丢包 + 抖动；只累计"错过"，不直接判死 |
| `SUSPECT_AFTER` | 3 次错过（≈3 s 静默） | 先怀疑，给 2 次机会 |
| `DEAD_AFTER` | 5 次错过（≈5 s 静默） | 与"5 s 内摘除"的验收目标对齐 |
| `RECOVER_AFTER` | 连续 2 次成功 | 防止抖动即回归 |

**参数联动**：`interval` 改为 2 s 时，上述阈值按倍数放大；配置校验必须拒绝 `timeout < interval`，
否则每次采样都判超时，成员会持续抖动。

### 6.2 可选：φ-accrual（自适应抖动）

维护每个成员的心跳间隔样本（滑动窗口 1000 个，或 Welford 在线均值/方差），
用正态近似计算"这次沉默有多反常"：

```
phi = (now - lastSeen - mean) / std
若 phi >= 8 → DEAD（约等于 10^-8 的误判概率）
若 phi >= 3 → SUSPECT
```

Cassandra 默认 φ=8；网络抖动大的局点开启，稳定内网用固定阈值即可。
**不要同时用两套判定互相覆盖**：φ 开启时，固定阈值只作为兜底上限（如 15 s 必判 DEAD）。

### 6.3 参考实现骨架（ESM，零依赖）

```js
// src/cluster/membership.mjs（草案）
import { setTimeout as delay } from 'node:timers/promises';

const SUSPECT_AFTER = 3;
const DEAD_AFTER = 5;

export class Membership {
  constructor({ nodeId, incarnation, members, intervalMs = 1000, timeoutMs = 1500, onChange, log }) {
    this.self = { nodeId, incarnation, state: 'ALIVE' };
    this.members = new Map(members.map((m) => [m.nodeId, { ...m, missed: 0, lastSeen: Date.now(), state: 'STARTING' }]));
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.viewVersion = 0;
    this.onChange = onChange;
    this.log = log;
    this.timer = null;
  }

  start() { this.#loop().catch(() => {}); }

  async #loop() {
    for (;;) {
      const jitter = this.intervalMs * (0.9 + Math.random() * 0.2);
      await delay(jitter);
      this.#tick();
    }
  }

  #tick() {
    const now = Date.now();
    for (const [id, m] of this.members) {
      if (id === this.self.nodeId) continue;
      if (now - m.lastSeen <= this.timeoutMs) {
        m.missed = 0;
        if (m.state === 'SUSPECT') this.#transition(m, 'ALIVE', 'heartbeat recovered');
        continue;
      }
      m.missed += 1;
      if (m.missed >= DEAD_AFTER && m.state !== 'DEAD') this.#transition(m, 'DEAD', `missed ${m.missed}`);
      else if (m.missed >= SUSPECT_AFTER && m.state === 'ALIVE') this.#transition(m, 'SUSPECT', `missed ${m.missed}`);
    }
  }

  #transition(member, to, reason) {
    const from = member.state;
    member.state = to;
    this.onChange?.({ nodeId: member.nodeId, from, to, reason, at: new Date().toISOString() });
    this.log?.warn?.('成员状态迁移', { nodeId: member.nodeId, from, to, reason });
  }

  /** 收到心跳：更新 lastSeen；若 incarnation 更大，允许 DEAD → ALIVE 的反驳 */
  onHeartbeat({ from, members, viewVersion }) {
    const m = this.members.get(from.nodeId);
    if (m) {
      // 只有更大的 incarnation 才能"反驳"死亡判定；否则只刷新存活时间
      if (from.incarnation > (m.incarnation || 0)) {
        m.incarnation = from.incarnation;
        if (m.state === 'DEAD' || m.state === 'SUSPECT') {
          this.#transition(m, 'ALIVE', 'refuted by larger incarnation');
        }
      }
      m.lastSeen = Date.now();
      m.missed = 0;
      if (m.state === 'STARTING' && (m.hits = (m.hits || 0) + 1) >= 2) {
        this.#transition(m, 'ALIVE', 'two heartbeats received');
      }
    } else {
      // 未知成员：正常路径必须先走 join（带 token + 白名单校验），
      // 这里只登记为 STARTING，绝不直接当 ALIVE 参与路由。
      this.members.set(from.nodeId, { ...from, hits: 1, missed: 0, lastSeen: Date.now(), state: 'STARTING' });
    }
    // 合并对方视图：以 viewVersion 大者为准；状态优先级 DEAD > SUSPECT > ALIVE
    this.#mergeView(members, viewVersion);
  }

  #mergeView(remote, remoteVersion) {
    if (!Array.isArray(remote) || remoteVersion <= this.viewVersion) return;
    for (const r of remote) {
      const local = this.members.get(r.nodeId);
      if (!local) continue;
      if (r.state === 'DEAD' && local.state !== 'DEAD' && local.missed >= SUSPECT_AFTER) {
        this.#transition(local, 'DEAD', 'remote view');
      }
      local.incarnation = Math.max(local.incarnation || 0, r.incarnation || 0);
    }
    this.viewVersion = remoteVersion;
  }
}
```

**注意**：上面是**草案骨架**，不是最终实现。落地时必须补：join 白名单校验、nonce 去重、成员表上限、
`DRAINING` 节点不再当选 leader、并发迁移的串行化。

---

## 7. 安全

| 面 | 措施 |
|---|---|
| 未授权加入 | 共享 token；`cluster.seeds` 白名单；未知 nodeId 需经 join 流程（带 token）才进入成员表 |
| 重放 | `ts` ±30 s + nonce LRU（10k） |
| 伪造 DEAD | 只信自己的超时判定 + 更大 incarnation；不因远端一条报文直接摘除 |
| 拒绝服务 | 心跳端口限速（每源 100 rps）；报文 ≤64 KB；连接数上限 |
| 信息泄露 | 心跳只含负载摘要，不含 Key、Prompt、Token 明细 |
| 端口暴露 | 交付文档要求：8090 只对集群网段开放；公网必须拒绝 |

---

## 8. 观测

| 指标 | 类型 | 说明 |
|---|---|---|
| `sg_cluster_members{state}` | gauge | 各状态成员数 |
| `sg_cluster_heartbeat_rtt_ms{peer}` | histogram | 心跳往返 |
| `sg_cluster_missed_total{peer}` | counter | 未响应累计 |
| `sg_cluster_transitions_total{from,to}` | counter | 状态迁移 |
| `sg_cluster_view_version` | gauge | 视图版本（排查不一致） |
| `sg_cluster_leader{role}` | gauge | 是否 leader（1/0） |
| `sg_cluster_lease_fence` | gauge | 当前 fence 值 |

日志：每次状态迁移一行（`warn` 级），包含 `from/to/reason/rtt/missed`；加入/退出 `info`。

---

## 9. 与 LB / K8s 的配合

| 场景 | LB / K8s | 心跳 |
|---|---|---|
| 进程崩溃 | liveness 失败 → 重启容器；readiness 失败 → 摘流量 | 5 s 后判 DEAD，告警 |
| 优雅发布 | readiness 503 → 摘流量 | 状态 `DRAINING`，其他节点不再把它当候选 leader |
| 网络分区 | LB 可能仍认为健康（探针也走网络，可能一起失败） | 成员视图分裂；数据面各自服务 |
| 扩容 | 新 Pod readiness 通过后加入 | join → 成员表更新 → 版本传播 |

**经验法则**：LB 决定"流量给不给"，心跳决定"集群信不信"。两者都失败时才人工介入。

---

## 10. 测试计划

| 测试 | 方法 | 期望 |
|---|---|---|
| 单元：状态迁移 | 注入假时钟，模拟 missed 0→5 | ALIVE→SUSPECT→DEAD，恢复需 incarnation 更大 |
| 单元：视图合并 | 两个成员表版本不同 | 取大版本；不因远端单条 DEAD 立即摘除 |
| 集成：3 节点 | 本机 3 端口 | 成员表收敛 <5 s |
| 集成：kill -9 | 杀一个 | 其余节点 5 s 内 DEAD，无抖动 |
| 集成：网络分区 | iptables DROP | 双向 SUSPECT，不集体摘除 |
| 集成：GC 停顿 | 注入 4 s 阻塞 | 不判 DEAD（阈值 5 s）；6 s 阻塞判 DEAD 后能靠 incarnation 恢复 |
| 压力：16 节点 | 循环心跳 1 h | CPU <1%，内存 <20 MB，无成员表震荡 |
| 混沌：随机延迟 | tc netem 50–500 ms 抖动 | 固定阈值下误判率 <1 次/小时；φ 模式更低 |

---

## 11. 未决问题（评审时拍板）

1. **心跳端口是否复用业务端口**（`/internal/*` 路径）？复用的优点是部署简单，缺点是必须靠 token + 网络策略隔离；
   独立端口更安全，但多一个监听。建议：默认独立端口，`cluster.embedded=true` 可复用。
2. **成员表上限**：全互联在 16 节点是 120 条连接，32 节点 496 条。超过 16 是否改 partial mesh/gossip fanout=3？
   建议：≤16 全互联，>16 改 fanout。
3. **φ-accrual 是否默认开启**：内网稳定时固定阈值更可预测；跨机房/云上抖动大时 φ 更好。建议默认固定阈值，配置可切。
4. **DRAINING 节点是否参与 quorum**：建议"参与计数但不参与选举"，避免发布期间反复选主。
5. **fencing 存哪**：PG 行锁还是 Redis 键？建议 PG（与配置同库，事务内校验）。
