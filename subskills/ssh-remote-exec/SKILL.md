---
title: "SSH远程安全执行"
summary: "通过SSH登录昇腾910B服务器并操作Docker容器。主Skill管理SSH连接和容器注册表，每个容器独立文件夹+SKILL.md+.env"
agent_created: true
version: "2.0.0"
---

# SSH远程安全执行 — 主入口

## 架构

```
ssh-remote-exec/
├── SKILL.md              ← 你正在读这个：SSH连接 + 容器注册表 + 安全规则
├── .env                  ← SSH通用凭据（Host/Port/User/Password）
└── containers/           ← 每个容器/服务一个子文件夹
    ├── mindspeed-llm/
    │   ├── SKILL.md       ← 容器专属文档（目录/环境变量/常用命令）
    │   └── .env           ← 容器专属变量（CONTAINER_NAME, WORKDIR...）
    ├── ascend-data-juicer/
    │   ├── SKILL.md       ← 数据清洗套件文档（✅arm64镜像/宿主机兼容）
    │   └── .env
    ├── benchmark/
    │   ├── SKILL.md       ← AISBench 评测工具环境记录
    │   └── .env           ← Benchmark 路径与容器变量 + 蒸馏 Pipeline 路径
    ├── varified_pipeline/
    │   ├── .env           ← 蒸馏 Pipeline SSH 连接 & 路径（可迁移）
    ├── llamafactory/
    │   ├── SKILL.md       ← LLaMA-Factory 微调框架（v1 架构 / Gradio 5.x 注意兼容）
    │   └── .env
    ├── <container-name>/  ← 新容器按同样结构添加
    │   ├── SKILL.md
    │   └── .env
    └── ...
```

## 容器注册表

每个子文件夹 = 一个容器。加载时扫描 `containers/` 下所有文件夹：

| 容器文件夹 | 状态 | 描述 |
|-----------|------|------|
| `mindspeed-llm/` | ✅ 运行中 | 昇腾LLM训练套件 (8×910B3) |
| `ascend-data-juicer/` | ✅ 已就绪 | Data-Juicer 数据清洗套件（arm64，两个镜像均兼容） |
| `benchmark/` | ✅ 已就绪 | AISBench 评测工具 — 精度/性能测试 (Python 3.10/3.11) |
| `varified_pipeline/` | ✅ 已就绪 | 蒸馏 Pipeline v0.2 (distill-pipeline) — SSH 连接能力已注入 SKILL.md §10 |
| `llamafactory/` | ✅ 已就绪 | LLaMA-Factory 微调框架 (0.9.6.dev0 / v1 架构 / Gradio Web UI) |
| `vllm-ascend/` | ✅ 已就绪 | vLLM 推理部署 / 性能压测 / DIY 精度测试 |
| **msmodelslim/** | ✅ 已就绪 | **华为昇腾模型量化工具 (v26.0.0) — INT4/INT8/INT16 量化** |

**添加新容器**: 在 `containers/` 下创建文件夹，放入 `SKILL.md` + `.env`。

## ⚡ 服务器连接纪律（上机即生效，强制执行）

SSH 连接成功后、执行任何任务前，必须按以下顺序完成初始化：

### 纪律 1：加载 Ascend 环境

```bash
# 上机后第一时间加载昇腾环境
source /usr/local/Ascend/cann/tools/set_env.sh 2>/dev/null || true
source /usr/local/Ascend/driver/tools/set_env.sh 2>/dev/null || true

# 验证环境是否就绪
which npu-smi && npu-smi info
```

**目的：** 确保 CANN 工具链、NPU 驱动、hccn_tool 等环境变量已注入当前 shell。

### 纪律 2：查看当前容器与资源状态

```bash
# 查看运行中的容器
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"

# 查看 NPU 占用
npu-smi info

# 查看磁盘空间
df -h /data
```

### 纪律 3：脚本存放纪律（继承自 script-mount-discipline）

- ✅ 脚本必须放在裸金属 `/data/<项目名>/` 下
- ✅ 通过 `-v /data/<项目名>:/workspace/<挂载点>` 挂载进容器
- ❌ 严禁将脚本写入容器内部路径
- ❌ 严禁使用 `docker exec` 在容器内 `cat > /tmp/script.sh`

### 纪律 4：绝不关闭/kill 其他容器

**无论任何原因（资源不足、OOM、磁盘满、NPU 卡被占用），都不得自行关闭、停止、kill 其他服务或容器。**

遇到资源不足时：
1. `docker ps` 列出正在运行的容器
2. `npu-smi info` 列出 NPU 占用情况
3. 向用户报告当前资源状态
4. **由用户决定如何处理**

### 纪律 5：遇到报错，优先派子智能体调查

**任何命令失败、报错或异常，第一步不是自行修复——而是派子智能体调查现有 skills 和案例。**

```
报错/异常发生
    ↓
派子智能体（只读权限）：
  1. 搜索 ~/.workbuddy/skills/ 下所有相关 SKILL.md
  2. 搜索 containers/ 下的 .env 和 SKILL.md
  3. 查找 distill-pipeline/ 下的案例记录
  4. 搜索 distill-pipeline/future_skills/ 下的未来技能
    ↓
子智能体返回调查报告
    ↓
主智能体基于调查报告决定下一步
    ↓
如仍无解 → 向用户报告
```

**子智能体权限限制（只读）：** Read、Grep、Glob、Bash（仅 `cat`/`ls`/`grep`）
**禁止写、删除、执行任何修改操作。**

---

## SSH 凭据加载

```python
import os

def load_env(env_path):
    """加载 .env 文件到 os.environ"""
    with open(env_path) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                k, v = line.split('=', 1)
                os.environ[k] = v

# 1. 加载SSH通用凭据
load_env(os.path.join(SKILL_DIR, '.env'))

# 2. 加载容器专属凭据（包含 MODEL_WEIGHTS_PATH 等）
load_env(os.path.join(SKILL_DIR, 'containers', 'mindspeed-llm', '.env'))
```

## ⭐ 模型权重路径规范

**所有脚本必须优先从 `.env` 文件加载 `MODEL_WEIGHTS_PATH`，严禁硬编码路径。**

```python
# 正确方式：从 .env 加载
MODEL_PATH = os.environ.get('MODEL_WEIGHTS_PATH', '/data/distill_env_20261112/potential_student/model/')

# 错误方式：硬编码路径
MODEL_PATH = '/data/distill_env_20261112/potential_student/model/'  # 禁止！
```

**配置位置：**
- 全局路径：`ssh-remote-exec/.env` 中的 `MODEL_WEIGHTS_PATH`
- 容器路径：`ssh-remote-exec/containers/mindspeed-llm/.env` 中的 `MODEL_WEIGHTS_PATH`
- 容器路径优先级高于全局配置

## ⚡ 快速执行（推荐）

**一行命令直接在服务器上执行**，无需写 Python 脚本：

```bash
# 在 Bash/Git Bash 中（WorkBuddy AI 使用此方式）
python remote_exec.py "npu-smi info"                          # 宿主机执行
python remote_exec.py "docker ps" -n mindspeed-llm             # 容器内执行
python remote_exec.py "long_task.sh" -t 1800                   # 长任务超时
python remote_exec.py "top" -i                                 # 交互式模式

# 在 PowerShell/CMD 中（用户在本地终端使用）
.\ssh-exec.ps1 "npu-smi info"
.\ssh-exec.ps1 "docker ps" -Container mindspeed-llm
.\ssh-exec.bat "npu-smi info"                                  # CMD 入口
```

**关键参数：**
| 参数 | 说明 | 示例 |
|------|------|------|
| `command` | 要执行的命令（必填） | `"npu-smi info"` |
| `-n` / `--container` | 在指定容器内执行 | `-n mindspeed-llm` |
| `-i` / `--interactive` | 交互式模式（分配PTY） | 用于 top/htop |
| `-t` / `--timeout` | 超时秒数，默认600 | `-t 1800` |

**注意事项：**
- 宿主机命令会自动 `source` 昇腾 CANN 环境
- 容器命令直接用 `docker exec bash -c` 执行，不额外包装
- 底层使用 paramiko 3.5.1 + SSH 密码认证
- 脚本位置：`ssh-remote-exec/remote_exec.py`

## SSH 连接（底层 API）

```python
import paramiko

client = paramiko.SSHClient()
client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
client.connect(
    hostname=os.environ['SSH_HOST'],
    port=int(os.environ['SSH_PORT']),
    username=os.environ['SSH_USER'],
    password=os.environ['SSH_PASSWORD'],
    timeout=15,
    allow_agent=False,
    look_for_keys=False,
)
```

## 在容器中执行命令（底层 API）

```python
CONTAINER = os.environ['CONTAINER_NAME']  # 从容器 .env 加载

def exec_in_container(client, cmd, timeout=30):
    stdin, stdout, stderr = client.exec_command(
        f"docker exec {CONTAINER} {cmd}", timeout=timeout)
    return stdout.read().decode('utf-8'), stderr.read().decode('utf-8')

# 先动态获取容器ID
def get_container_id(client, name):
    stdin, stdout, stderr = client.exec_command(
        f"docker ps -q --filter name={name} | head -1")
    return stdout.read().decode().strip()

cid = get_container_id(client, CONTAINER)
out, err = exec_in_container(client, "ls -la /workspace/")
```

## 🔀 容器选择决策树

当用户提出任务时，先判断该用哪个容器：

| 用户意图 | 对应容器/Skill |
|----------|---------------|
| **模型量化、INT4/INT8/INT16 压缩** | `msmodelslim` ✅ |
| **模型训练、LoRA、SFT、FSDP、Megatron** | `mindspeed-llm` ✅ |
| **LLaMA-Factory Web UI、快速 LoRA/DPO/SFT 实验** | `llamafactory` ✅ |
| **数据清洗、分析、去重、质量过滤** | `ascend-data-juicer` (⚠️ amd64，ARM64 服务器无法运行) |
| **模型评测、精度测试、性能测试（标准评测集）** | `benchmark` |
| **vLLM 推理部署、性能压测、DIY 数据集精度测试** | `vllm-ascend`（用户级独立 Skill） |
| **蒸馏 Pipeline（完整流程）** | `varified_pipeline` + distill-pipeline Skill |
| **查看 NPU 状态、宿主机操作** | 直接 SSH 到宿主机 |
| **容器重建、新建容器** | SSH 到宿主机 + docker |

**判断优先级：**
1. 如果涉及数据清洗 → 先走 `ascend-data-juicer`，清洗完再训练
2. 如果涉及评测 → 先走 `benchmark`，评测完再训练
3. 如果涉及蒸馏 → 走 `varified_pipeline`，它会自动调度 mindspeed-llm 容器
4. 如果只是训练 → 直接用 `mindspeed-llm`

## 安全边界（强制执行）

### 🔴 严禁
`rm -rf` · `chmod 777` · `dd` · `mkfs` · fork bomb · `/etc/passwd` · `iptables -F` · `systemctl stop` 系统关键服务

### 🟡 需确认
安装软件包 · 修改网络 · 重启服务 · 创建/删除用户 · 写入 `/etc/`

### 🟢 安全
`ls` · `cat` · `grep` · `find` · `ps` · `top` · `df` · `free` · `npu-smi info` · SFTP

## 依赖
- **Python**: `C:\Users\admin\AppData\Local\Programs\Python\Python313\python.exe`
- **paramiko**: 3.5.1（系统Python已预装）

### SSH 端口

- **SSH 端口为 22**，不是 222
- `ssh.connect(hostname, port=22, ...)` — 之前用了 222 导致 `NoValidConnectionsError`

## 📋 全局日志保存规范（⭐ 强制执行）

**所有容器内/服务器上的长时间运行命令（服务启动、训练、评测、推理）必须使用 `nohup` 并将输出保存到带时间戳的日志文件。**

### 规范详情

```bash
# 标准模板
export TIMESTAMP=$(date +%Y%m%d_%H%M%S)
export LOG_DIR="/data/<项目>-logs"
mkdir -p "$LOG_DIR"

nohup <命令> > "${LOG_DIR}/<任务名>-${TIMESTAMP}.log" 2>&1 &
echo "PID: $!"
echo "日志: ${LOG_DIR}/<任务名>-${TIMESTAMP}.log"
```

### 日志文件命名规范

| 任务类型 | 日志路径 | 示例 |
|---------|---------|------|
| vLLM 服务 | `/data/vllm-logs/vllm-serve-<时间戳>.log` | `vllm-serve-20261112_183000.log` |
| 训练任务 | `/data/training-logs/<模型>-train-<时间戳>.log` | `qwen3-22b-train-20261112_190000.log` |
| 性能测试 | `/data/vllm-logs/benchmark-<时间戳>.log` | `benchmark-20261112_193000.log` |
| 精度测试 | `/data/eval-logs/eval-<时间戳>.log` | `eval-20261112_200000.log` |
| Docker 容器 | `/data/docker-logs/<容器名>.log` | `docker-qwen3.log` |
| 量化任务 | `/data/quant-logs/<任务>-<时间戳>.log` | `quant-int8-20261112_203000.log` |

### 日志查看方法

```bash
# 查看最新日志
LATEST_LOG=$(ls -t /data/vllm-logs/*.log 2>/dev/null | head -1)
tail -f "$LATEST_LOG"

# 搜索报错
grep -ri "error\|traceback\|exception\|fail" /data/*/logs/

# 列出所有日志文件（按时间排序）
ls -lt /data/*/logs/*.log | head -20
```

### 在容器中执行命令时

```bash
# 容器内 nohup 执行（日志保存到挂载的 /data 目录）
docker exec <容器名> bash -c '
  export TIMESTAMP=$(date +%Y%m%d_%H%M%S)
  mkdir -p /data/<项目>-logs
  nohup <命令> > "/data/<项目>-logs/<任务>-${TIMESTAMP}.log" 2>&1 &
  echo $!
'
```

---

## ⚠️ 通用坑（跨容器通用）

### npu-smi 命令

- **宿主机**: `npu-smi info` 可用
- **mindspeed-llm 容器**: 不包含 npu-smi，需 `docker cp /usr/local/sbin/npu-smi mindspeed-llm:/usr/local/sbin/npu-smi`
- **其他容器**: 通常自带 npu-smi

### tail 多文件（ 宿主机）

- 宿主机的 `tail` 对**多文件 glob** 使用 `-N` 短选项会报 `option used in invalid context`（2026-11-23 实测：`tail -5 *.log` 静默失败）
- **必须用 `tail -n N`**，或先 `ls -t | head -1` 锁定单个文件再 tail

### 环境变量加载

**mindspeed-llm 容器必须 `bash -l -c` 或手动 source CANN 环境**：

```bash
# 正确方式 1：login shell
docker exec mindspeed-llm bash -l -c 'python3 script.py'

# 正确方式 2：手动 source
docker exec mindspeed-llm bash -c 'source /usr/local/Ascend/cann/set_env.sh && source /usr/local/Ascend/nnal/atb/set_env.sh && python3 script.py'
```

### 文件上传到容器

**SFTP put 上传到宿主机路径，容器看不到！** 必须用 `docker cp`：

```python
# SFTP put 到宿主机
sftp.put("local.py", "/tmp/local.py")
# docker cp 到容器
run("docker cp /tmp/local.py container:/workspace/local.py")
```

### 离线环境

服务器 **不能访问外网 pip**。所有包需预装在镜像内或离线安装。

### ⭐ Checkpoint 存储（所有容器通用）

**所有训练 ckpt 必须存到 `/data/ckpt/<模型名>/`，严禁存在容器内部！**

| 路径 | 用途 |
|------|------|
| `/data/ckpt/<模型名>/original/` | 原始模型权重（可选） |
| `/data/ckpt/<模型名>/checkpoints/` | 训练过程中的 checkpoint |
| `/data/ckpt/<模型名>/final_lora/` | 最终 LoRA 适配器 |
| `/data/ckpt/<模型名>/eval_results.json` | 评测结果 |

**原因：**
- 容器重建 → 容器内数据丢失
- 裸金属 `/data/ckpt/` 约 1TB，不受容器生命周期影响
- 多容器/多任务可以共享读取

