# mindspeed-llm — 昇腾LLM训练套件容器

## 基本信息

| 项目 | 值 |
|------|-----|
| 容器名 | mindspeed-llm |
| 镜像 | mindspeed-llm:v26.1.0-cann9.1.0-cann9.1.0-torch_npu2.7.1.post8-910b-ubuntu22.04-py3.12 |
| Python | 3.12.13 |
| CANN | 9.1.0 |

## 目录结构

### /workspace/ — 项目代码
```
/workspace/
├── MindSpeed-LLM/              # 昇腾LLM训练套件 (主项目)
│   ├── mindspeed_llm/          # 核心代码
│   ├── examples/               # 模型示例 (Qwen, DeepSeek, GLM, Mamba3...)
│   ├── docs/                   # 文档
│   └── setup.py                # 包安装 (v26.0.0dev0)
├── MindSpeed/                  # MindSpeed Core 加速库
│   ├── mindspeed/              # core, features_manager, functional, ops...
│   └── docs/
├── Megatron-LM/                # Megatron-LM (昇腾适配版)
├── FSDPTurbo/                  # FSDP 加速训练
│   ├── fsdp_turbo/
│   └── examples/               # deepseekv4, qwen3_5, qwen3_5_moe
└── flash-linear-attention-npu/ # Flash Linear Attention NPU算子
```

### /data/ — 数据挂载
- `/data/Qwen3.6-35B-A3B-w8a8/` — 模型权重
- `/data/workspace/` — 工作目录

### /data/ckpt/ — 模型权重 & 训练 Checkpoint 专用盘（⭐ 重要）

**裸金属专用盘，约 1TB 空间，容器内挂载为 `/data/ckpt/`**

```
/data/ckpt/
├── <模型名>/                    # 每个模型一个目录
│   ├── original/               # 原始模型权重（可选，便于追溯）
│   ├── checkpoints/            # 训练过程中的 checkpoint
│   │   ├── step-100/
│   │   ├── step-200/
│   │   └── ...
│   ├── final_lora/             # 最终 LoRA 适配器
│   └── eval_results.json       # 评测结果
```

**所有训练脚本的 output_dir、save_steps 路径必须指向 `/data/ckpt/<模型名>/`**

- ✅ 容器重建不会丢失 ckpt
- ✅ 多容器/多训练任务可以共享同一盘
- ✅ 便于评测和部署时直接读取
- ❌ **严禁**把 ckpt 存在 `/workspace/` 或容器内部路径

## 关键环境变量

```bash
ASCEND_HOME_PATH=/usr/local/Ascend/cann-9.1.0
ASCEND_TOOLKIT_HOME=/usr/local/Ascend/ascend-toolkit
ASCEND_AICPU_PATH=/usr/local/Ascend/cann-9.1.0
ASCEND_OPP_PATH=/usr/local/Ascend/cann-9.1.0/opp
ATB_HOME_PATH=/usr/local/Ascend/nnal/atb/latest/atb/cxx_abi_1
PYTORCH_NPU_ALLOC_CONF=expandable_segments:True  # 减少 CANN 显存碎片
```

**注意**：`expandable_segments:True` 必须通过 `bash -l -c` 或手动 `source` 加载，不能直接 `docker exec`。见"环境变量加载"坑。

## NPU 硬件

- **8× 昇腾 910B3** 计算卡
- 每卡 64GB HBM
- 总显存：512GB
- 状态查看: `npu-smi info`（需先从主机拷贝：`docker cp /usr/local/sbin/npu-smi mindspeed-llm:/usr/local/sbin/npu-smi`）

## OOM 防护配置（2026-11-12 新增）

**问题根源**：mindspeed-llm 和 llamafactory 容器跑训练脚本时，`--shm-size` 默认 64g 不够，导致 OOM。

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
docker exec mindspeed-llm bash -l -c 'echo $CONTAINER_SHM_SIZE; echo $PYTORCH_NPU_ALLOC_CONF'

# 检查共享内存
df -h /dev/shm

# 检查 NPU 显存使用
npu-smi info
```

## 常用命令

### 快速操作（推荐）

```bash
# 查看状态
python quick_start.py status

# 启动容器（默认 NPU 卡 7）
python quick_start.py start

# 启动并指定 NPU 卡
python quick_start.py start --npus 6,7

# 停止容器
python quick_start.py stop

# 重启容器
python quick_start.py restart

# 设置可用 NPU 卡
python quick_start.py set-npu 6,7

# 在容器中执行命令
python quick_start.py exec "npu-smi info"
python quick_start.py exec "pip list"
```

### ⭐ 进入容器后的标准流程（2026-11-17 新增）

**每次进入容器后，第一步必须配置用户指定的 NPU 卡：**

```bash
# 步骤 1：设置可见卡（使用宿主机卡号，--privileged 模式下卡号不变）
export ASCEND_RT_VISIBLE_DEVICES=6,7

# 步骤 2：写入 ~/.bashrc 持久化（下次进入自动生效）
grep -q "ASCEND_RT_VISIBLE_DEVICES" ~/.bashrc && \
  sed -i 's/ASCEND_RT_VISIBLE_DEVICES=.*/ASCEND_RT_VISIBLE_DEVICES=6,7/' ~/.bashrc || \
  echo 'export ASCEND_RT_VISIBLE_DEVICES=6,7' >> ~/.bashrc

# 步骤 3：验证
echo "当前可见卡: $ASCEND_RT_VISIBLE_DEVICES"
npu-smi info  # 确认卡号正确

# 步骤 4：加载完整环境（login shell）
source ~/.bashrc
```

**关键说明**：
- `--privileged` 模式下，`ASCEND_RT_VISIBLE_DEVICES` **直接使用宿主机卡号**（不需要重编号）
- 必须写入 `.bashrc`，否则每次进入容器都要手动设置
- 修改 `.bashrc` 后需要 `source` 或重新进入容器才能生效

### 手动命令

```bash
# 查看NPU状态（需要先拷贝 npu-smi）
docker exec mindspeed-llm /usr/local/sbin/npu-smi info

# 查看运行进程
docker exec mindspeed-llm ps aux

# 查看workspace
docker exec mindspeed-llm ls -la /workspace/

# 查看某个模型的README
docker exec mindspeed-llm cat /workspace/MindSpeed-LLM/README.md

# 查看已安装的Python包
docker exec mindspeed-llm pip list
```

## 支持模型 (MindSpeed-LLM)

Qwen3/3.5/3-Coder · DeepSeek-V3/R1/4/4-Flash · GLM-4.5/5/5.2 · Mamba3 · MiniMax M27 · Step-3.5-Flash · GPT-OSS · magistral

---

## 🔀 Skill 切换决策树

**什么时候该使用其他 Skill？**

```
用户任务意图
├── 数据清洗/分析/去重/质量过滤
│   └── → 切换到 ssh-remote-exec:containers:ascend-data-juicer
│       (文本长度过滤、语言检测、去重、LLM质量评分)
│
├── 模型评测/精度测试/性能测试
│   └── → 切换到 benchmark 容器
│       (AISBench: C-Eval, MMLU, GSM8K, HUMANEVAL 等评测集)
│
├── 完整蒸馏 Pipeline（目标制定→数据清洗→评测→SFT迭代）
│   └── → 切换到 distill-pipeline Skill
│       (varified_pipeline/.env 提供 SSH 连接和路径)
│
├── 模型训练 / LoRA 微调 / SFT / FSDP / Megatron
│   └── → 留在本容器 mindspeed-llm ✅
│
├── 容器重建 / 新建容器 / 镜像加载
│   └── → 留在本容器，docker run / docker load
│
└── 服务器级别操作（npu-smi, 进程管理, 磁盘）
    └── → 直接在宿主机执行
```

### 快速判断规则

| 用户说... | 应该用... |
|-----------|----------|
| "清洗数据"、"去重"、"质量过滤" | ascend-data-juicer |
| "评测"、"benchmark"、"精度测试" | benchmark |
| "蒸馏"、"教师→学生"、"蒸馏 Pipeline" | distill-pipeline |
| "训练"、"LoRA"、"微调"、"SFT" | **mindspeed-llm ✅** |
| "npu-smi"、"看卡" | 宿主机直接执行 |
| "docker"、"容器重建" | mindspeed-llm + 宿主机 |

---

## 📐 超参数选择经验法则

**Epoch 数与数据量的关系**（以 500 输入 + 100 输出 ≈ 600 tokens 为基准）：

| 数据量 | Epoch 范围 | 适用场景 |
|--------|-----------|---------|
| 100 条 | 5-10 | 极小数据集，充分学习 |
| 300-500 条 | 4-8 | 小数据集 |
| 500-1000 条 | 3-6 | 中小数据集 |
| 1000-3000 条 | 2-5 | 中等数据集 |
| 3000-10000 条 | 2-3 | 较大数据集 |
| 10000-30000 条 | 1-2 | 大数据集 |
| 30000-100000 条 | 1-2 | 超大数据集 |
| 100000+ 条 | 0.5-1.5 | 海量数据集 |

**长度修正**：基准 600 tokens。若序列为 ×10、×20、×30，epoch 减 1。

**核心原则**：数据越多，epoch 越少；序列越长，epoch 越少。**这只是经验起点，具体以实验为准。**

---

## 🔍 多模型对比评测流程（2026-11-09 沉淀）

### 场景

对同一数据集，对比多个模型变体（原始 vs 微调后）的输出质量差异。

### 核心设计

```python
# 模型定义：每个变体包含路径和加载方式
MODEL_VARIANTS = {
    "qwen3_5_2b_original": {
        "path": "/data/ckpt/qwen3_5_2b/",
        "type": "base",  # 直接加载
    },
    "qwen3_5_2b_lora_step100": {
        "path": "/data/ckpt/qwen3_5_2b/",
        "lora": "/data/ckpt/qwen3_5_2b/checkpoints/checkpoint-100/",
        "type": "lora",  # 先加载 base，再加载 LoRA
    },
}

# 评测案例：使用训练数据原文，展示微调前后差异
EVAL_CASES = [
    {"instruction": "...", "ground_truth": "..."},
]
```

### 关键实现

1. **NPU 设备隔离**：本容器用 `ASCEND_VISIBLE_DEVICES`（因 `--device` 模式重编号）；`--privileged` 容器标准做法是 `ASCEND_RT_VISIBLE_DEVICES` 指定宿主机卡号
2. **LoRA 合并加载**：`AutoModelForCausalLM.from_pretrained()` + `PeftModel.from_pretrained()`
3. **设备映射**：`device_map="npu:0"` 直接加载到 NPU
4. **结果输出**：JSON 记录包含 instruction、ground_truth、model_output

### 评测数据选择

**用训练数据原文做评测案例**，能最直观地展示微调前后的输出质量差异。

### 结果分析要点

- 对比原始模型和微调模型的输出风格变化
- 过拟合会导致：训练 loss → 0，但输出质量退化为训练数据的机械重复
- MiniCPM5 105200 步过拟合：输出变差，出现无关内容
- Qwen3.5-2B 100 步：输出更精炼，直接回答问题

---

## ⚠️ 已知坑（2026-11-04 ~ 2026-11-09 沉淀）

### npu-smi 不在容器镜像里

容器镜像 **不包含** `npu-smi` 命令。需要先拷贝：

```bash
docker cp /usr/local/sbin/npu-smi mindspeed-llm:/usr/local/sbin/npu-smi
# 然后
docker exec mindspeed-llm /usr/local/sbin/npu-smi info
```

### PyTorch 版本标签 "+cpu" 是误导

`torch.__version__` 返回 `2.7.1+cpu`，但 `torch.npu.is_available()` 为 `True`，NPU 实际可用。不要被 "+cpu" 标签误导。

### 环境变量加载

**必须用 `bash -l -c`** 或手动 `source`：

```bash
# 错误：环境变量不完整
docker exec mindspeed-llm python3 script.py

# 正确：login shell 加载所有环境变量
docker exec mindspeed-llm bash -l -c 'python3 script.py'

# 或者手动 source
docker exec mindspeed-llm bash -c 'source /usr/local/Ascend/cann/set_env.sh && source /usr/local/Ascend/nnal/atb/set_env.sh && python3 script.py'
```

### 文件上传到容器

**SFTP put 不 work**（容器内文件系统隔离），必须用 `docker cp`：

```python
# 错误：sftp.put() 上传到宿主机的路径，容器看不到
# 正确：先上传到宿主机，再 docker cp
sftp.put("local.py", "/tmp/local.py")
run("docker cp /tmp/local.py mindspeed-llm:/workspace/local.py")
```

### 训练时内存碎片问题

`device_map='cpu'` + `model.to(device)` 会导致 CANN `NPUCachingAllocator` 碎片化。改为 `device_map='npu'` 直接加载。

### NPU 设备映射（重要）

**两种方式取决于容器启动模式：**

> ⚠️ **新建容器一律用方式 A（`--privileged`），2026-11-17 对照实验锁定为标准配置。**
> 非特权 + `--device` 白名单下，cgroup 设备白名单不够 CANN 驱动使用，容器内 CANN 可能枚举不到 NPU 设备（device_count=0）：vLLM 会报 `Error in inspecting model architecture` + `SystemError: <built-in function get_arch> returned NULL`（**假"镜像不认架构"**，所有本地镜像注册表都认识该架构），训练/推理脚本也可能 `ACL init error`。
> 正在运行的旧 `--device` 模式容器**不要原样克隆重建**——重建时切换到方式 A（卡号直接用宿主机卡号）。诊断方法：`docker inspect <名> | grep -i privileged` + 容器内 `npu-smi info`（0 卡即中招）。详见 `vllm-ascend` / `docker-ascend-container` skill。

#### 方式 A：`--privileged` 启动（推荐，新容器标准配置）

`--privileged` 模式下，容器内 NPU 卡号 **与宿主机一致，不需要映射**。

- ✅ `ASCEND_RT_VISIBLE_DEVICES="6,7"` 直接使用宿主机卡号
- ✅ `ASCEND_VISIBLE_DEVICES="6,7"` 也可以
- **卡不会被容器独占**：多个容器可以同时使用同一张卡

#### 方式 B：`--device /dev/davinciN` 启动

`--device /dev/davinci7` 会映射到容器内的 device 0（重编号）。

- ✅ `ASCEND_VISIBLE_DEVICES=0`（容器内有效）
- ❌ `ASCEND_RT_VISIBLE_DEVICES="6,7"`（映射失败，ACL init error 107001）
- 多卡并行：用 `--gpus device=6,7` 启动容器，容器内设备为 0,1

**历史教训**：本容器（mindspeed-llm）使用 `--device` 模式，因此需要 `ASCEND_VISIBLE_DEVICES` 而非 `ASCEND_RT_VISIBLE_DEVICES`。其他 `--privileged` 容器（如 benchmark）可直接用 `ASCEND_RT_VISIBLE_DEVICES` 指定宿主机卡号。

### Qwen3.5 Tokenizer 问题

Qwen3.5 tokenizer 的 `bos_token_id` 和 `cls_token_id` 均为 `None`。

- ❌ `bos_id = tokenizer.bos_token_id or tokenizer.cls_token_id` → None → TypeError
- ✅ `bos_id = tokenizer.bos_token_id or tokenizer.cls_token_id or tokenizer.eos_token_id or 1`

### 模型加载类

- ❌ `AutoModelForImageTextToText` — 加载失败
- ✅ `AutoModelForCausalLM` — Qwen3.5 多模态模型的正确加载方式

### sed 匹配失败

sed 命令修改容器内脚本时，引号转义容易失败。优先用 Python 读取→替换→写回。

### 过拟合现象

473 条数据跑 1000 步（8.4 个 epoch）导致严重过拟合：
- Train loss → 0.017（机械记忆）
- Eval loss 从 1.70 升到 3.14，PPL 从 5.48 升到 23.14
- 结论：数据量越小，epoch 越少。参考 📐 超参数选择经验法则

### CANN 显存碎片化问题（2026-11-12 新发现）

**问题**：Qwen3.5-2B 模型加载时，即使重启容器映射双卡（物理卡 6,7），模型加载后仅剩余 ~50MB 显存，后续的 `caching_allocator_warmup` 尝试分配 3.51 GiB 时失败，报 OOM。

**原因分析**：
1. CANN 9.1.0 的 `NPUCachingAllocator` 存在显存碎片化问题
2. `device_map='cpu'` + `model.to(device)` 的 CPU 中转策略会触发碎片化
3. `max_split_size_mb` 与 `expandable_segments` 不能同时启用
4. `low_cpu_mem_usage=True` 会触发 `caching_allocator_warmup`，加剧碎片化

**成功解决方案**（2026-11-12 验证通过 ✅）：

```python
model = AutoModelForCausalLM.from_pretrained(
    MODEL_PATH,
    torch_dtype=torch.float16,
    device_map="auto",          # 直接自动分配设备
    low_cpu_mem_usage=False,    # 禁用 CPU 优化，避免触发 caching_allocator_warmup
    trust_remote_code=True,
)
```

**关键参数**：
- `device_map="auto"`：直接由 PyTorch 自动分配 NPU，不经过 CPU
- `low_cpu_mem_usage=False`：不启用 CPU 内存优化，避免触发 `caching_allocator_warmup` 函数
- `PYTORCH_NPU_ALLOC_CONF=expandable_segments:True`：在容器启动前设置（通过 `bash -l -c` 加载环境变量）

**无效方案回顾**：
- ❌ `monkey-patch caching_allocator_warmup` — 仍 OOM（其他路径仍会分配）
- ❌ `device_map="npu:0"` 直接加载 — 仍 OOM（单卡显存不足）
- ❌ `device_map="cpu"` + `.to(device)` — 触发碎片化
- ❌ `max_split_size_mb:128` — 与 `expandable_segments` 冲突
- ❌ `max_memory={0: "50GiB"}` — 仍 OOM

---

## ✅ 完成任务日志 — 2026-11-04 Qwen3.5-2B LoRA 训练

**完成时间：2026-11-04 12:19**

### 任务背景
- 目标：Qwen3.5-2B LoRA SFT 正式训练，1000 步
- 学生模型：`Qwen3_5ForConditionalGeneration`（1881.8M 参数）
- 训练数据：473 训练集 + 59 验证集
- NPU 卡：#7（容器内映射为 device 0）

### 最终结果

| 指标 | 值 |
|------|-----|
| 训练时长 | ~78 分钟（11:01 → 12:19） |
| 总步数 | 1000 步（8.4 epochs） |
| 最终 eval loss | 1.701 |
| 最终 eval PPL | 5.48 |
| Train loss @step1000 | 0.017（过拟合） |

### 产物位置

```
/data/ckpt/qwen3_5_2b/checkpoints/
├── checkpoint-100/        # 第 100 步的 checkpoint（不过拟合状态）
├── final_lora/            # 最终 LoRA 适配器（1000 步后）
├── eval_results.json      # 最终评测结果
└── train_metrics.csv      # 训练指标（每 50 步记录）
```

### ⚠️ 过拟合发现

1000 步对 473 条数据过多（8.4 轮），模型后期过拟合：
- Train loss → 0.017（几乎记住了所有数据）
- Eval loss 从 1.70 升到 3.14，PPL 从 5.48 升到 23.14
- **推荐**：用 `checkpoint-100`（eval PPL=5.48）或减少到 ~200 步

### Bug 修复记录（已验证 ✅）

| # | Bug | 修复方法 |
|---|-----|---------|
| 1 | `MODEL_PATH` 指向不存在的子目录 | 改为 `MODEL_PATH = WORK_DIR` |
| 2 | `bos_token_id` 为 None 导致 `TypeError` | 回退到 `eos_token_id` |
| 3 | `device_map='cpu'` 导致显存碎片化 | 改为 `device_map='npu'` |
| 4 | `AutoModelForImageTextToText` 加载失败 | 改为 `AutoModelForCausalLM` |
| 5 | `training.log` 目录不存在 | 先 `mkdir -p logs/` |
| 6 | 容器内 `npu-smi` 不存在 | 从主机 `docker cp` 拷贝 |
| 7 | 容器未挂载 `/data/ckpt/` 盘 | 重建时加 `-v /data/ckpt/:/data/ckpt/` |

### 教训总结

1. **模型路径**：必须指向包含 `config.json` + `tokenizer.json` 的目录本身，而非子目录
2. **Qwen3.5 tokenizer**：`bos_token_id` 和 `cls_token_id` 均为 None，必须回退到 `eos_token_id`
3. **NPU 显存**：`device_map='cpu'` + `model.to()` 导致 CANN 碎片化，用 `device_map='npu'`
4. **过拟合**：小数据集（~500 条）不宜训练超过 2-3 个 epoch
5. **Checkpoint 路径**：必须指向 `/data/ckpt/` 盘，容器内路径在重建时丢失

---

## ✅ 完成任务日志 — 2026-11-09 多模型对比评测

**完成时间：2026-11-09 16:15**

### 任务背景
- 目标：对比 6 个模型变体在相同数据集上的输出质量
- 数据集：473 条训练数据中的 10 条原文
- NPU 卡：#6（Qwen3.5 4 变体）+#7（MiniCPM5 2 变体）

### 评测结果

| 模型 | 输出质量 |
|------|---------|
| Qwen3.5-2B 原始 | 有思考标签，偏长 |
| Qwen3.5-2B step4 | 精炼，直接回答 |
| Qwen3.5-2B step100 | ✅ 最佳点，格式贴近训练数据 |
| Qwen3.5-2B step1000 | ⚠️ 过拟合，机械重复 |
| MiniCPM5-2B 原始 | 基本合理 |
| MiniCPM5-2B ckpt105200 | ❌ 严重过拟合，无关内容 |

### 产物
- JSON：`/data/ckpt/eval_comparison.json`（60 条记录）
- CSV：本地导出 `eval_comparison.csv`

### Bug 修复
| # | Bug | 修复方法 |
|---|-----|---------|
| 1 | `ACL init error: Invalid device ID` | `ASCEND_RT_VISIBLE_DEVICES` → `ASCEND_VISIBLE_DEVICES` |
| 2 | SSH port 222 连接失败 | 端口为 22，不是 222 |

---
- 结论：数据量越小，epoch 越少。参考 📐 超参数选择经验法则
