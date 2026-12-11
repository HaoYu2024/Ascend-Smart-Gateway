# 设计：纳管契约层（Host Contract）

> 状态：草案（v0.20.2 实现）
> 作用：**用一份可签名、可校验、可过期的文档，规定"这台机器上允许做什么"**。
> 契约是安全边界，不是建议；越界必须在执行前被拒绝，且留痕。

---

## 1. 为什么要契约，而不是配置项

普通配置（如 `discovery.ports`）解决"扫哪些端口"，解决不了四个问题：

| 问题 | 契约的回答 |
|---|---|
| 这台机器允许用什么方式发现？（零登录 / 代理 / SSH / root） | `spec.securityLevel` + `spec.discovery.methods` |
| 允许访问哪些网段、哪些端口、最多几台？ | `spec.discovery.allowCidrs/ports/maxHosts` |
| 允许执行哪些命令？参数能不能变？ | `spec.commands[]`（固定 argv 模板，禁止 shell 拼接） |
| 什么时候失效？谁批的？被改过没有？ | `expiresAt` + `signature` + 审批记录 |

一份契约对应一个 `host`（或全局默认），任何一次发现运行都必须引用一个有效契约。

---

## 2. 文档结构

```yaml
apiVersion: gateway.smart/v1
kind: HostContract
metadata:
  id: hc-2027-0007
  hostId: h-0007                # 全局默认契约时为 null
  version: 3                    # 单调递增，改一次 +1
  issuedAt: "2027-02-01T00:00:00Z"
  expiresAt: "2027-05-01T00:00:00Z"
  issuedBy: admin@local
spec:
  host:
    address: 10.0.3.21
    kind: baremetal             # baremetal | docker | k8s | nerdctl
    labels: { site: bj-a, rack: r12 }
  securityLevel: L0             # L0 | L1 | L2 | L3
  credentials:
    present: []                 # L0 必须为空
    refs: {}                    # L1+：凭证引用（不落明文），如 { sshKey: "vault://kv/sg/h7" }
  discovery:
    allowCidrs: [10.0.3.0/24]
    ports: [8000, 8001, 30000, 30001]
    maxHosts: 32
    rateLimit: { connPerSec: 20, timeoutMs: 800, retries: 1 }
    methods: [tcp, http-get]
    protocolHints: [openai, anthropic, generic]
    tls: { verify: true, allowSelfSigned: false }
  mutation:
    targets: [gateway-sqlite]   # 只允许改本地网关库
    autoApply: false            # 默认人工审批
    maxPerRun: 50
  commands: []                  # L0 为空；L1/L2 见下
  evidence:
    redact: [authorization, x-api-key, cookie, set-cookie]
    maxBytes: 2097152
signature:
  alg: ed25519
  keyId: sg-contract-2027-01
  value: base64...
```

### 2.1 `securityLevel` 与 `commands` 的对应

| 等级 | `discovery.methods` 可用 | `commands` | `credentials.present` |
|---|---|---|---|
| L0 | `tcp`、`http-get`（可选 `docker-socket-read`、`k8s-api-read`） | 必须为空 | 只允许 `serviceAccount`（集群内只读；其余一律为空） |
| L1 | 上述 + `local-agent` | 固定 argv 模板，如 `["docker","ps","--format","json"]` | 本地 socket 或代理 token |
| L2 | 上述 + `ssh-readonly` | 同 L1，但经 forced command 执行 | SSH 私钥引用 |
| L3 | 上述 + `ssh-root` | 受控运维命令（安装、重启、改配置），必须带 `approval` 段 | SSH/特权凭证引用 |

**硬规则（校验器强制）**：

1. `securityLevel=L0` 时 `commands` 必须为空；`credentials.present` 只允许 `serviceAccount`，
   且必须同时声明 `methods: [k8s-api-read]`——这是集群自动挂载的只读身份，不是"登录服务器"；
2. `commands` 只接受 **argv 数组**，不接受字符串；任何含 `; | & $ \` > <` 的元素判非法；
3. 每条命令必须声明 `readOnly: true`（L0–L2）；L3 的写命令必须带 `approval: { ticketId, approvers: 2, maxDurationMs }`；
4. `allowCidrs` 不得包含 `0.0.0.0/0`、`::/0`，不得包含公网段（校验器内置私网判定）；
5. `expiresAt` 必填，L3 契约 ≤ 2 小时；
6. `mutation.targets` 只允许 `gateway-sqlite`（不允许多值之外的任何目标）。

---

## 3. 签名与校验

### 3.1 签名

- 算法：Ed25519（`node:crypto` 的 `generateKeyPairSync('ed25519')` / `sign` / `verify`），零依赖；
- 规范化：JSON Canonicalization（键排序、去空白、UTF-8）；签名对象是 `{apiVersion, kind, metadata, spec}` 的规范化字节；
- 私钥存放：管理员本地密钥文件（0600），或客户 KMS；**不进数据库、不进交付包**；
- 公钥：随网关配置分发（`discovery.contractPublicKeys`），支持多把（轮换期并存）；
- 校验失败 → 拒绝运行，错误码 `contract_signature_invalid`。

### 3.2 双层校验（纵深防御）

```
网关侧 ContractGuard              探针侧 CapabilityGuard
  ├─ 签名/版本/过期                 ├─ 能力令牌签名/时效
  ├─ 等级与凭证一致性               ├─ 目标 IP 是否在 allowCidrs
  ├─ 网段/端口/maxHosts 预算        ├─ 端口是否在清单
  └─ 本次运行的 scope 是否被契约覆盖  └─ 命令是否逐字匹配 argv 模板
```

**为什么两层**：网关侧防"配错/被改"，探针侧防"网关被骗着下发越界指令"。
两层都拒才叫拒绝；任何一层拒绝都不得降级重试。

### 3.3 能力令牌（Capability Token）

每次运行由网关签发一个短期令牌（HMAC-SHA256，密钥 `discovery.capabilitySecret`）：

```json
{
  "jti": "run-8f2c",
  "hostId": "h-0007",
  "level": "L1",
  "scope": { "cidrs": ["10.0.3.0/24"], "ports": [8000, 30000], "maxHosts": 32 },
  "commands": ["docker ps --format json"],
  "iat": 1765500000,
  "exp": 1765500120
}
```

- TTL 120 s，运行结束立即作废（`jti` 进短期黑名单）；
- 探针必须校验 `hostId` 与本机一致（防止令牌被搬到别的机器）；
- 令牌只授权"这一次、这台、这些范围"。

---

## 4. 执行流程（伪代码）

```js
// 网关侧
function startRun({ contract, trigger, actor }) {
  assertContractValid(contract);              // 签名/过期/等级/规则
  const scope = intersect(requestedScope, contract.spec.discovery);
  if (!scope) throw new GatewayError('contract_violation', '请求范围超出契约', 403);
  const token = signCapability({ runId, hostId: contract.metadata.hostId, level, scope, ttl: 120 });
  return { runId, token, scope };
}

// 探针侧
function guard(token, target) {
  const claims = verifyCapability(token);     // 签名 + exp + jti 未作废
  if (claims.hostId !== localHostId()) deny('host_mismatch');
  if (!inCidrs(target.ip, claims.scope.cidrs)) deny('cidr_not_allowed');
  if (!claims.scope.ports.includes(target.port)) deny('port_not_allowed');
  return true;
}

function deny(code) {
  audit({ event: 'contract_violation', code, at: isoNow() });
  process.exit(2);                            // 退出码 2 = 契约拒绝
}
```

**拒绝语义**：拒绝是一次**正常但失败**的运行，写 `discovery_runs.status='denied'`，
触发 P3 告警（连续 3 次拒绝升级为 P2），不自动重试、不换更宽的契约。

---

## 5. 四类主机的契约示例

### 5.1 裸金属 · L0（默认）

```yaml
spec:
  host: { address: 10.0.3.21, kind: baremetal }
  securityLevel: L0
  credentials: { present: [], refs: {} }
  discovery:
    allowCidrs: [10.0.3.0/24]
    ports: [8000, 8001, 30000]
    maxHosts: 16
    rateLimit: { connPerSec: 20, timeoutMs: 800, retries: 1 }
    methods: [tcp, http-get]
  mutation: { targets: [gateway-sqlite], autoApply: false, maxPerRun: 50 }
  commands: []
```

### 5.2 docker · L1（本机代理）

```yaml
spec:
  host: { address: 127.0.0.1, kind: docker }
  securityLevel: L1
  credentials: { present: [localAgentToken], refs: { localAgentToken: "file:///etc/sg/agent.token" } }
  discovery:
    methods: [tcp, http-get, local-agent]
    docker: { socket: /var/run/docker.sock, includeStopped: false }
  commands:
    - { argv: ["docker", "ps", "--format", "json"], readOnly: true }
    - { argv: ["docker", "inspect", "--format", "{{json .Config.Labels}}"], readOnly: true, argTemplate: "containerId" }
```

### 5.3 k8s · L0（集群内只读 RBAC）

```yaml
spec:
  host: { address: https://kubernetes.default.svc, kind: k8s }
  securityLevel: L0
  credentials: { present: [serviceAccount], refs: { serviceAccount: "auto" } }
  discovery:
    methods: [k8s-api-read]
    k8s:
      namespaces: [ai-inference]
      resources: [services, endpoints, deployments.apps]
      labelSelector: "app.kubernetes.io/part-of=inference"
  commands: []
```

> k8s 的只读 token 是平台自动挂载的，不属于"登录服务器"，因此 L0 允许；
> 契约里写 `credentials.present: [serviceAccount]` 是**声明**而非提供凭据，
> 校验器要求它与 `methods: [k8s-api-read]` 同时出现；L0 仍禁止任何 SSH/密码/私钥。
> RBAC 必须是 `get/list/watch` 三类资源的最小集合，且不能跨 namespace。

### 5.4 裸金属 · L3（Break-glass，限时）

```yaml
spec:
  securityLevel: L3
  credentials: { present: [sshKey, sudo], refs: { sshKey: "vault://kv/sg/h7-root" } }
  discovery:
    methods: [ssh-root]
    commands:
      - { argv: ["systemctl", "restart", "vllm"], readOnly: false,
          approval: { ticketId: "OPS-2027-0311", approvers: 2, maxDurationMs: 1800000 } }
  expiresAt: "2027-02-01T10:30:00Z"   # ≤ 2 小时
```

**L3 不是"发现"能力**，而是"受控修复"能力（例如 agent 发现容器崩溃后，经批准重启）。
它的每一次执行都要单独的 `agent_sessions` 记录、命令日志、执行前后快照。

---

## 6. 校验器规则清单

| # | 规则 | 错误码 |
|---|---|---|
| C1 | 签名有效、`keyId` 在信任列表 | `contract_signature_invalid` |
| C2 | `metadata.version` 大于库中同 host 的上一个版本（防回滚） | `contract_version_regression` |
| C3 | 未过期；L3 剩余时长 ≤2 h | `contract_expired` |
| C4 | 等级与凭证/命令一致（L0 必须为空） | `contract_level_mismatch` |
| C5 | CIDR 为私网、非 `0.0.0.0/0` | `contract_cidr_denied` |
| C6 | 端口在 1–65535 且不在 `discovery.denyPorts`（如 22、2375、6443） | `contract_port_denied` |
| C7 | 命令为 argv 数组、无 shell 元字符、L0–L2 必须 `readOnly` | `contract_command_invalid` |
| C8 | `maxHosts` ≤ 全局上限（默认 256） | `contract_scope_too_large` |
| C9 | `mutation.targets` 只含 `gateway-sqlite` | `contract_mutation_denied` |
| C10 | `expiresAt` 必填且 ≤ 全局上限（默认 1 年，L3 2 小时） | `contract_ttl_invalid` |

> **denyPorts 默认包含**：`22`（SSH）、`2375/2376`（docker daemon 明文/TLS）、`6443`（k8s API）、
> `10250`（kubelet）。即使业务端口恰好冲突，也要管理员显式放行并说明理由。

---

## 7. 生命周期

```
创建（HTML 表单/CLI） → 校验器 dry-run → 管理员签名 → 下发到网关 → 生效
      │                                                        │
      └── 过期前 7 天告警 ──→ 续签（version+1） ←──────────────┘
                                   │
                          主机退役/降级 → 契约置为 expired/revoked
```

- **轮换**：公钥列表支持新旧并存 30 天；契约 `keyId` 指向新钥时旧钥仅验历史；
- **撤销**：`POST /admin/api/contracts/{id}/revoke`，立即拒绝该 host 的所有运行；
- **审计**：契约的创建、签名、修改、撤销全部进 `audit_logs`，含文档哈希。

---

## 8. 测试矩阵

| 用例 | 期望 |
|---|---|
| 正确签名 + L0 + 空命令 | 通过 |
| 篡改 `allowCidrs` 一字节 | `contract_signature_invalid` |
| 版本回退（v3 → v2） | `contract_version_regression` |
| L0 契约带 `commands` | `contract_level_mismatch` |
| CIDR 写 `0.0.0.0/0` | `contract_cidr_denied` |
| 命令写 `"docker ps; rm -rf /"` | `contract_command_invalid` |
| 过期 1 秒 | `contract_expired` |
| 令牌搬到另一台主机 | `host_mismatch`（探针拒绝） |
| 令牌重放（同 jti） | 拒绝 |
| 扫描 10.0.4.0/24（越界） | `cidr_not_allowed` + 审计 |
| 扫描 10.0.3.0/24 的 22 端口 | `port_not_allowed` |
| L3 契约 3 小时 | `contract_ttl_invalid` |
