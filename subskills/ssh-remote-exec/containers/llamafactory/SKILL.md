---
disable-model-invocation: true
---

# llamafactory — LLaMA-Factory 微调框架容器

## 基本信息

| 项目 | 值 |
|------|-----|
| 容器名 | llamafactory-distill |
| 镜像 | quay.io/ascend/llamafactory:latest-910b-ubuntu-offline |
| LLaMA-Factory | 0.9.6.dev0 (v1 架构) |
| Python | 3.12.13 |
| CANN | 9.1.0 |
| PyTorch | 2.10.0 + torch-npu 2.10.0.post2 |
| Gradio | 5.50.0 |

## 网络模式

**host 模式** — 容器端口 = 宿主机端口，无需 `-p` 映射。

## 启动容器

### 使用 quick_start.py 脚本（推荐）

```bash
# 启动容器（默认使用 NPU 卡 5,6）
python quick_start.py start

# 启动容器并指定 NPU 卡
python quick_start.py start --npus 5,6

# 查看状态
python quick_start.py status

# 设置可用 NPU 卡（修改环境变量）
python quick_start.py set-npu 5,6

# 在容器中执行命令
python quick_start.py exec "npu-smi info"

# 启动 Web UI
python quick_start.py webui
```

### 手动 docker 命令

```bash
# 检查容器是否存在
docker ps -a | grep llamafactory-distill

# 启动已有容器
docker start llamafactory-distill

# 如果容器不存在，从镜像创建
# ⚠️ --privileged 必须（NPU 容器标准配置）：非特权 + 设备白名单会导致容器内 CANN 设备枚举失败
# （device_count=0），下游 vLLM 报 Error in inspecting model architecture / get_arch returned NULL（假"不认架构"）
# 卡选择在容器内用 ASCEND_RT_VISIBLE_DEVICES 指定（set-npu 命令）
docker run -d \
  --name llamafactory-distill \
  --network host \
  --privileged \
  -e ASCEND_RT_VISIBLE_DEVICES=5,6 \
  -v /usr/local/Ascend/driver/version.info:/usr/local/Ascend/driver/version.info \
  -v /usr/local/Ascend/driver/tools/hccn_tool:/usr/local/Ascend/driver/tools/hccn_tool \
  -v /usr/local/bin/npu-smi:/usr/local/bin/npu-smi \
  -v ${DATA_ROOT}:/data/dataset_sample \
  -v /usr/local/Ascend/driver/lib64:/usr/local/Ascend/driver/lib64 \
  -v /etc/ascend_install.info:/etc/ascend_install.info \
  -v /usr/local/dcmi:/usr/local/dcmi \
  -v /workspace:/workspace \
  -v /data/ckpt:/data/ckpt \
  -v /etc/hccn.conf:/etc/hccn.conf \
  quay.io/ascend/llamafactory:latest-910b-ubuntu-offline \
  /bin/bash -c "source /usr/local/Ascend/ascend-toolkit/set_env.sh && source /usr/local/Ascend/cann-9.1.0/share/info/ascendnpu-ir/bin/set_env.sh && source /usr/local/Ascend/nnal/atb/set_env.sh --cxx_abi=\${ATB_CXX_ABI:-1} && exec \"\$@\"" -- sleep infinity
```

## 启动 Web UI

```bash
# 方式 1：前台启动（调试用）
docker exec llamafactory-distill bash -l -c "cd /app && python src/webui.py"

# 方式 2：后台启动（推荐）
docker exec llamafactory-distill bash -l -c "nohup python /app/src/webui.py > /tmp/webui.log 2>&1 & echo \$!"

# 访问地址（host 网络模式）
# http://<服务器IP>:7860
```

## 目录结构

### /workspace/ — 项目代码
```
/workspace/
├── MindSpeed-LLM/          # 昇腾LLM训练套件
├── eval*.py                # 评测脚本
├── minicpm5_2b_distill/    # 蒸馏实验
└── qwen35_2b_distill/      # 蒸馏实验
```

### /data/ckpt/ — Checkpoint 专用盘（⭐ 重要）

**裸金属专用盘，约 1TB 空间。**

```
/data/ckpt/
├── <模型名>/
│   ├── original/
│   ├── checkpoints/
│   ├── final_lora/
│   └── eval_results.json
```

**所有训练 output_dir 必须指向 `/data/ckpt/<模型名>/`**

### /data/dataset_sample/ — 数据集

挂载自 `${DATA_ROOT}/`（引用自 varified_pipeline/.env）

## 环境变量

```bash
# 容器内使用 bash -l -c 自动加载，或手动 source：
source /usr/local/Ascend/ascend-toolkit/set_env.sh
source /usr/local/Ascend/cann-9.1.0/share/info/ascendnpu-ir/bin/set_env.sh
source /usr/local/Ascend/nnal/atb/set_env.sh --cxx_abi=1

# NPU 卡配置（通过 set-npu 命令或手动设置）
export ASCEND_VISIBLE_DEVICES=5,6
export NPU_VISIBLE_DEVICES=5,6
export ASCEND_RT_VISIBLE_DEVICES=5,6
```

## NPU 卡管理

### NPU 硬件配置（2026-11-12 更新）

- **8× 昇腾 910B3** 计算卡
- 每卡 64GB HBM
- 总显存：512GB
- 状态查看: `npu-smi info`（需先从主机拷贝：`docker cp /usr/local/sbin/npu-smi llamafactory-distill:/usr/local/sbin/npu-smi`）

### OOM 防护配置

**问题根源**：llamafactory 容器跑训练脚本时，`--shm-size` 默认 64g 不够，导致 OOM。

**解决方案**：

1. **共享内存扩容**：`--shm-size=128g`（在 quick_start.py 中自动配置）
2. **PyTorch 显存分配器**：`export PYTORCH_NPU_ALLOC_CONF=expandable_segments:True`（减少显存碎片）
3. **.env 文件引用**：所有配置在 `varified_pipeline/.env` 中集中管理，quick_start.py 自动加载

**配置位置**：
- `.env` 文件：`varified_pipeline/.env` → `CONTAINER_SHM_SIZE=128g` + `PYTORCH_NPU_ALLOC_CONF=expandable_segments:True`
- `quick_start.py` 自动读取 `.env` 并应用到 `docker run` 命令

**手动验证**：
```bash
# 在容器内检查配置
docker exec llamafactory-distill bash -l -c 'echo $PYTORCH_NPU_ALLOC_CONF'

# 检查共享内存
df -h /dev/shm

# 检查 NPU 显存使用
npu-smi info
```

### 通过脚本设置

```bash
# 设置使用 NPU 卡 5 和 6（默认）
python quick_start.py set-npu 5,6

# 设置使用所有卡
python quick_start.py set-npu 0,1,2,3,4,5,6,7

# 设置使用单卡
python quick_start.py set-npu 7
```

### 手动设置

进入容器后手动 export：

```bash
docker exec -it llamafactory-distill bash -l
export ASCEND_VISIBLE_DEVICES=5,6
export NPU_VISIBLE_DEVICES=5,6
export ASCEND_RT_VISIBLE_DEVICES=5,6
```

### 宿主机 NPU 设备映射

| 宿主机设备 | 容器内设备 | 说明 |
|-----------|-----------|------|
| `/dev/davinci0` - `/dev/davinci7` | 同上 | 8 张昇腾 910B3 计算卡 |
| `/dev/davinci_manager` | 同上 | NPU 管理器（必须） |
| `/dev/devmm_svm` | 同上 | 共享内存（必须） |
| `/dev/hisi_hdc` | 同上 | HDC 驱动（必须） |

**当前容器默认挂载 NPU 卡 5,6**，如需修改需重建容器。**重建时改用 `--privileged`**（宿主机卡号直接可用，无需"挂载/映射"卡）；旧的非特权配置 CANN 设备枚举可能失败，详见 `vllm-ascend` / `docker-ascend-container` skill 的故障排查条目。

## LLaMA-Factory CLI 用法

```bash
# v1 架构命令
docker exec llamafactory-distill bash -l -c "llamafactory-cli sft -h"
docker exec llamafactory-distill bash -l -c "llamafactory-cli version"

# 快捷方式
docker exec llamafactory-distill bash -l -c "lmf sft -h"
```

## 常用命令

### 通过脚本

```bash
# 查看状态
python quick_start.py status

# 进入容器
python quick_start.py exec "bash"

# 查看进程
python quick_start.py exec "ps aux | grep python"

# 查看 Web UI 日志
python quick_start.py exec "cat /tmp/webui.log"

# 查看 NPU 状态
python quick_start.py exec "npu-smi info"
```

### 直接 docker 命令

```bash
# 查看容器状态
docker ps -f name=llamafactory-distill

# 进入容器
docker exec -it llamafactory-distill bash -l

# 查看进程
docker exec llamafactory-distill ps aux | grep python

# 查看 Web UI 日志
docker exec llamafactory-distill cat /tmp/webui.log

# 查看安装的包
docker exec llamafactory-distill bash -l -c "pip list"

# 查看 NPU 状态
docker exec llamafactory-distill /usr/local/bin/npu-smi info
```

## ⚠️ 已知问题

### Gradio 5.x 兼容性

**容器自带 Gradio 5.50.0，但 LLaMA-Factory 0.9.6.dev0 是为 Gradio 4.x 设计的。**

症状：Web UI 返回 HTML 但 API 端点全部 404，浏览器白屏。

解决：
- 离线环境无法 pip 降级，需用户提供 Gradio 4.x 离线包
- 或等待 LLaMA-Factory 支持 Gradio 5.x

### 离线环境

服务器无法访问外网 pip（pypi.org 解析失败）。所有包变更需预装在镜像内或离线安装。
