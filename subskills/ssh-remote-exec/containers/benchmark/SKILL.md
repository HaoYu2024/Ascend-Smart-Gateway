---
disable-model-invocation: true
---

# Benchmark — AISBench 评测工具

## 概览

`${BENCHMARK_DIR}` 是 **AISBench Benchmark** 的本地克隆，基于 OpenCompass 构建的模型评测工具，支持精度测评和性能测评两大类场景。

> **路径变量**：`BENCHMARK_DIR` 定义在 `varified_pipeline/.env`，值为 `${DATA_ROOT}/performance&accuracy/benchmark`。

## 服务器环境

| 项目 | 值 |
|------|-----|
| **主机名** | DS02 |
| **IP** |  |
| **OS** | openEuler 22.03 LTS (aarch64) |
| **Kernel** | 5.10.0-60.18.0.50.oe2203.aarch64 |
| **Python (host)** | 3.9.9 at `/usr/bin/python3` |
| **Docker** | 24.0.7 |

## 硬件

**8× Ascend 910B3 NPU**

| NPU | 型号 | HBM | 状态 |
|-----|------|-----|------|
| 0-1 | 910B3 | 65536 MB | OK — 运行 VLLMWorker_TP |
| 2 | 910B3 | 65536 MB | OK — 运行 vLLM-OmniDiff |
| 3-4 | 910B3 | 65536 MB | OK — 运行 VLLMWorker_TP |
| 5-7 | 910B3 | 65536 MB | OK — 空闲 |

- **npu-smi**: 26.1.1
- **CANN (host)**: `/usr/local/Ascend/` — driver, firmware, host_servers, nnal, ascend-toolkit

## 关联 Docker 容器

容器 **mindspeed-llm** 运行在该服务器上，镜像为 `swr.cn-south-1.myhuaweicloud.com/ascendhub/mindspeed-llm:v26.1.0-cann9.1.0-torch_npu2.7.1.post8-910b-ubuntu22.04-py3.12`

### 容器内环境

| 项目 | 值 |
|------|-----|
| **Python** | 3.12.13 (`/usr/local/python3.12.13/bin`) |
| **torch** | 2.7.1 |
| **torch_npu** | 2.7.1.post8 |
| **torchaudio** | 2.11.0 |
| **torchvision** | 0.22.1 |
| **transformers** | 5.2.0 |
| **mindspeed** | 0.12.1 (`/workspace/MindSpeed`) |
| **cann_ops_transformer** | 1.0.0 |
| **triton_ascend** | 3.2.2 |
| **fla_npu** | 1.0.0 |
| **mindstudio-kl** | 26.1.0 |
| **mindstudio-kpp** | 26.1.0 |

### 容器内关键环境变量

```
ASCEND_HOME_PATH=/usr/local/Ascend/cann-9.1.0
ASCEND_TOOLKIT_HOME=/usr/local/Ascend/ascend-toolkit
LD_LIBRARY_PATH=/usr/local/Ascend/cann-9.1.0/lib64:...
PYTHONPATH=/usr/local/Ascend/ascend-toolkit/latest/python/site-packages:...
PATH=.../usr/local/python3.12.13/bin:...
```

## 项目结构

```
benchmark/
├── README.md                    # 中文文档
├── README_en.md                 # 英文文档
├── LICENSE                       # Apache-2.0
├── MANIFEST.in                  # 打包清单
├── .gitignore                   # __pycache__, .vscode, build, dist
├── Third_Party_Open_Source_Software_Notice
└── ais_bench/
    ├── __init__.py
    └── benchmark/
        ├── __init__.py
        ├── configs/
        │   ├── datasets/        # 数据集配置 (~50+ datasets)
        │   │   ├── agieval/
        │   │   ├── ceval/
        │   │   ├── cmmlu/
        │   │   ├── mmlu/
        │   │   ├── mmlu_pro/
        │   │   ├── gsm8k/
        │   │   ├── humaneval/
        │   │   ├── mtbench/
        │   │   ├── sharegpt/
        │   │   ├── needlebench_v2/  # 4k/8k/32k/128k/200k/256k/1000k
        │   │   ├── textvqa/
        │   │   ├── videobench/
        │   │   ├── vocalsound/
        │   │   ├── bfcl/         # 函数调用评估
        │   │   └── ...
        │   ├── models/          # 模型后端
        │   │   ├── vllm_api/     # vLLM API (general, chat, stream, function_call)
        │   │   ├── mindie_api/   # MindIE API
        │   │   ├── tgi_api/      # TGI API
        │   │   ├── triton_api/   # Triton API
        │   │   └── hf_models/    # HuggingFace 本地模型
        │   └── summarizers/     # 结果汇总
        │       ├── groups/       # MMLU, C-Eval, CMMLU, BBH, MathBench...
        │       └── perf/         # 性能评测
        ├── datasets/            # 数据集实现
        │   ├── base.py
        │   ├── agieval/, bfcl/, ifeval/
        │   ├── ceval.py, mmlu.py, gsm8k.py
        │   └── ...
        └── openicl/             # OpenCompass ICL 兼容层
```

## Git 仓库

- **远程**: `https://gitee.com/aisbench/benchmark.git`
- **最新提交**: 24e9ea8 `update README_en.md.`
- 此为 Gitee 镜像仓库，主仓库为 `https://github.com/AISBench/benchmark`

## 环境要求

- **Python**: **3.10 或 3.11**（不支持 3.9 及以下，不支持 3.12+）
- **推荐**: 使用 Conda 隔离环境 `conda create --name ais_bench python=3.10`

## 常用命令

### 快速操作（推荐）

```bash
# 查看状态
python quick_start.py status

# 启动容器（默认 NPU 卡 0,1,2,3）
python quick_start.py start

# 启动并指定 NPU 卡
python quick_start.py start --npus 5,6

# 停止容器
python quick_start.py stop

# 重启容器
python quick_start.py restart

# 设置可用 NPU 卡
python quick_start.py set-npu 5,6

# 在容器中执行命令
python quick_start.py exec "npu-smi info"
python quick_start.py exec "pip list"
```

### 手动命令

```bash
# 查看 NPU 状态
npu-smi info

# 在 mindspeed-llm 容器中执行
docker exec mindspeed-llm python3 --version

# 进入 benchmark 目录
cd ${BENCHMARK_DIR}

# 安装 ais_bench（需 Python 3.10/3.11）
conda create -n ais_bench python=3.10 -y
conda activate ais_bench
pip install -e .
```

## 运行中的服务

服务器 NPU 上当前运行的进程：
- **NPU 0-1**: VLLMWorker_TP (~60GB each)
- **NPU 2**: vLLM-OmniDiff (~43GB)
- **NPU 3-4**: VLLMWorker_TP (~58GB each)
- **NPU 5-7**: 空闲

## 其他 Docker 容器

| 容器 | 镜像 | 运行时间 |
|------|------|---------|
| mindspeed-llm | mindspeed-llm:v26.1.0-cann9.1.0 | 26 min |
| aisbench-eval | aisbench-eval:v1.0 | NPU 评测专用 |
| Qwen3.8-27B-w8a8 | c9c9432b6976 | 7 days |
| Qwen-Image-2.1 | af69f47cb713 | 5 weeks |
| gemma-4-26B-A4B-it | c9c9432b6976 | 6 weeks |
| SenseNova | 3fcfeec09e39 | 6 weeks |

## 分批评测最佳实践（2026-11-04 踩坑沉淀）

### 问题根因

NPU 推理逐条串行（1 条/sample）时：
- 单条耗时 ~6 秒，1594 样本需 **160+ 分钟**
- 但实际更慢（~8.5 小时未完成），因为 NPU 内存碎片化 + 调度器阻塞
- **真正原因是：没有分批 + 并发**，逐条推理频繁触发 NPU 内核 launch，每次只有 1 条数据，计算效率极低

### 正确做法：分批评测

**Batch Size = 32** 可将吞吐量提升 **6.5 倍**：
- 批量推理：100 样本 / 108 秒 ≈ **0.95 秒/条**
- 全量预估：1594 样本 ≈ **22.5 分钟**（对比串行 160+ 分钟）

### 核心代码

```python
# 1. tokenizer 必须 padding
inputs = tokenizer(
    prompts_list,           # 列表，不是单条
    return_tensors="pt",
    padding=True,           # 关键！batch 内对齐
    truncation=True,
    max_length=512,
).to(model.device)

# 2. model.generate 直接接受 batch
outputs = model.generate(**inputs, max_new_tokens=64)

# 3. 解码时要按 input_len 切分（batch 输出长度不一）
for i, output_seq in enumerate(outputs):
    generated = output_seq[input_lens[i]:]  # 只取新生成的 token
    text = tokenizer.decode(generated, skip_special_tokens=True)

# 4. 每批结束后清理内存碎片
gc.collect()
torch.npu.empty_cache()
```

### 关键教训

| 踩坑 | 教训 |
|------|------|
| 逐条串行推理 | NPU 内核 launch 开销大，batch=32 最优 |
| 不 padding | tokenizer batch 必须 `padding=True`，否则 shape 对不齐 |
| 不清理碎片 | 每批后 `gc.collect() + torch.npu.empty_cache()` 释放 HBM |
| 忘记 cut input_len | batch 输出长度不一致，按各自的 input_len 切片 |
| SFTP put 上传 | 容器文件系统隔离，SFTP put 不 work → 用 `docker cp` |
| 直接 docker exec | 环境变量不加载 → 用 `bash -l -c` 登录 shell |

### 完整模板

```python
BATCH_SIZE = 32
for batch_idx in range(total_batches):
    batch = dataset[start:end]
    prompts = [s["question"] for s in batch]
    outputs = generate_batch(model, tokenizer, prompts)
    gc.collect(); torch.npu.empty_cache()
```

### 性能对比参考（Qwen3.5-2B, Ascend 910B3, batch_size=32）

| 模式 | 耗时/条 | 1594 样本预估 |
|------|---------|-------------|
| 逐条串行 | 6.2 秒 | 167 分钟 |
| batch=32 | 0.95 秒 | **22.5 分钟** |

### Batch Size 经验公式（Ascend 910B3 单卡并发度估算）

```python
# 经验公式：BS = max(0, (819 - 16*a*X) / K + R)
# X=参数量(B), K=输入tokens, R=输出预留, a=KV cache系数

def estimate_bs_ascend(X, K, R, a=1, h=819, coeff=16):
    """
    估算 Ascend 910B3 单卡最优并发度
    
    X: 模型大小（B）
    K: 平均输入长度（tokens）
    R: 预留输出长度（tokens）
    a: KV Cache 系数（1=Qwen混合注意力, 2=保守估计）
    """
    numerator = h - coeff * a * X
    if numerator <= 0:
        return 0
    return max(0, int(numerator / K + R))
```

**快速参考表**（K=512, R=64, a=1）：

| 模型 | 理论 BS | 安全 BS (×0.7) | 实测基准 |
|------|---------|---------------|---------|
| Qwen3.5-2B | 65 | 45 | 32 |
| Qwen3.5-4B | 65 | 45 | 32 |
| Qwen3.5-9B | 65 | 45 | 32 |

**调参策略**：
1. 从 batch=32 开始（实测稳定值）
2. 逐步增大到安全值（理论的 70%）附近
3. 观察 `npu-smi info` 的 AICore 利用率
4. 利用率 60-80% 为最优区间，>85% 或 OOM 则退回上一步

## 多模型对比评测（2026-11-09 沉淀）

### 场景

对同一数据集，对比多个模型变体（原始 vs 微调后）的输出质量差异，输出包含原文和标准答案。

### 核心设计

```python
# 模型变体定义：原始 + LoRA 适配
MODEL_VARIANTS = {
    "qwen3_5_2b_original": {
        "path": "/data/ckpt/qwen3_5_2b/",
        "type": "base",
    },
    "qwen3_5_2b_lora_step100": {
        "path": "/data/ckpt/qwen3_5_2b/",
        "lora": "/data/ckpt/qwen3_5_2b/checkpoints/checkpoint-100/",
        "type": "lora",
    },
}

# 使用训练数据原文做评测案例
EVAL_CASES = [
    {"instruction": "...", "ground_truth": "..."},
]
```

### 关键实现

1. **NPU 设备隔离**：`ASCEND_RT_VISIBLE_DEVICES` 指定宿主机卡号（`--privileged` 模式下直接使用宿主机卡号，无需映射）
2. **LoRA 加载**：先 `AutoModelForCausalLM.from_pretrained()`，再 `PeftModel.from_pretrained()`
3. **并行推理**：两张 NPU 卡各跑一组模型（NPU #6 跑 Qwen3.5，NPU #7 跑 MiniCPM5）
4. **结果格式**：JSON 记录 → CSV，包含 instruction、ground_truth、model_output

### 评测结果分析

| 模型 | 输出质量 | 原因 |
|------|---------|------|
| Qwen3.5-2B 原始 | 有思考标签，偏长 | 未微调 |
| Qwen3.5-2B step4 | 精炼，直接回答 | 微调生效 |
| Qwen3.5-2B step100 | 精炼，格式贴近训练数据 | ✅ 最佳点 |
| Qwen3.5-2B step1000 | 机械重复训练数据 | ⚠️ 过拟合 |
| MiniCPM5-2B 原始 | 基本合理 | 未微调 |
| MiniCPM5-2B ckpt105200 | 质量差，无关内容 | ❌ 严重过拟合 |

### 关键教训

1. **用训练数据原文做评测案例**，对比最直观
2. **过拟合会破坏模型能力**：105200 步 MiniCPM5 效果比原始差
3. **输出需要包含原文**（instruction + ground_truth），否则无法判断质量
4. **单模型推理耗时**：Qwen3.5-2B 单条 ~2-5 秒，70 条 ~20 分钟

## 容器挂载注意事项（2026-11-04）

### NPU 挂载检查清单

- [ ] `--privileged --net=host`（仅 `--device` 不够）
- [ ] 全量 davinci 设备（davinci0-7, manager, devmm_svm, hisi_hdc）
- [ ] 驱动卷 `/usr/local/Ascend` 和 `/etc/gmpxx/`
- [ ] 验证：`npu-smi info` 输出 8 卡
- [ ] `ASCEND_RT_VISIBLE_DEVICES` 指定用卡，避免模型随机选卡

### 文件上传到容器

**SFTP `put` 不 work**（容器内文件系统隔离），必须用 `docker cp`：

```python
# 错误：sftp.put() 上传到宿主机的路径，容器看不到
# 正确：先上传到宿主机，再 docker cp
sftp.put("local.py", "/tmp/local.py")
run("docker cp /tmp/local.py container:/workspace/local.py")
```

### 容器内执行脚本

**必须用 `bash -l -c`**（加载环境变量）：
```bash
# 错误：环境变量不完整，torch/numpy import 失败
docker exec container python3 script.py

# 正确：login shell 加载所有环境变量
docker exec container bash -l -c 'python3 script.py'
```

### 离线环境检查清单

- [ ] `pip list` 确认关键依赖，不存在用内置 SDK 替代
- [ ] numpy 已装但 import 失败 → 检查 `sys.path` 和 PYTHONPATH 覆盖
- [ ] 模型加载前扫描格式：.safetensors / .pt / 量化标识

## 已验证的评测容器

| 容器 | 镜像 | 用途 | 挂载 |
|------|------|------|------|
| **aisbench-eval** | `aisbench-eval:v1.0` | NPU 分批评测 | benchmark 目录 + custom_dataset |

### 容器内环境（aisbench-eval）

- Python 3.12.13（兼容验证通过）
- torch 2.7.1 + torch_npu 2.7.1.post8
- transformers 5.2.0
- aisbench-auto-tools CLI 已安装
- 模型路径：`${STUDENT_POOL_DIR}/` (定义在 varified_pipeline/.env，值为 `${DATA_ROOT}/potential_student/model`)
- 评测脚本路径：`/workspace/eval_batch_v2.py`
- 输出目录：`/workspace/aisbench_eval_batch/`

### 评测脚本模板位置

服务器 `/workspace/eval_batch_v2.py` 是分批评测的已验证模板，batch_size=32，支持：
- tokenizer padding + batch generate
- 每批后 gc.collect + npu.empty_cache
- 结果写入 `/workspace/aisbench_eval_batch/eval_results_batched.json`

## 数据集转换制作经验（2026-11-04 踩坑沉淀）

### 踩坑清单

| # | 踩坑 | 根因 | 教训 |
|---|------|------|------|
| 1 | 字段名不匹配 | 脚本用 `prompt`/`reference`，实际数据是 `question`/`answer` | **转换前先 `head` 检查原始数据字段** |
| 2 | batch 推理报错 `index out of bounds` | tokenizer 没有 `padding=True`，shape 对不齐 | **batch 推理必须 `padding=True`** |
| 3 | NPU 进程卡死（8.5h 无结果） | 3 个 Python 进程同时占用同一张 NPU 卡，HBM 碎片化 | **单卡只跑 1 个评测进程** |
| 4 | `docker exec` 环境变量丢失 | 直接 `docker exec python3 script.py` 不加载环境变量 | **必须 `docker exec bash -l -c 'python3 script.py'`** |
| 5 | SFTP put 上传失败 | 容器内文件系统隔离，SFTP 上传到宿主机路径 | **用 `docker cp` 上传到容器** |
| 6 | numpy 已装但 import 失败 | `PYTHONPATH` 覆盖问题 | 检查 `sys.path` 和 `sys.version` 是否匹配 |
| 7 | 模型加载 OOM | `device_map="npu:0"` 逐层分配，无内存碎片整理 | 加载前 `gc.collect() + empty_cache()` |

### 标准工作流程（转换 → 验证 → 评测）

```
Step 1: 侦察原始数据
  ├─ head -5 看字段名和内容格式
  ├─ 统计样本数：wc -l
  └─ 检查是否有空字段

Step 2: 数据转换
  ├─ 统一字段名：question/answer → prompt/reference（根据评测脚本要求）
  ├─ 过滤空样本：跳过 prompt 或 reference 为空的行
  └─ 输出 JSONL 格式（每行一个 JSON 对象）

Step 3: 验证转换结果
  ├─ 读取前 10 条，打印 prompt 长度
  └─ 确保字段名和评测脚本一致

Step 4: 评测脚本编写
  ├─ 模型加载前：gc.collect() + torch.npu.empty_cache()
  ├─ batch 推理：tokenizer padding=True + batch generate
  ├─ 每批后：gc.collect() + torch.npu.empty_cache()
  └─ 结果写入：带时间戳的 JSON 文件

Step 5: 容器内执行
  ├─ 检查 Python 进程：ps aux | grep python（只留 1 个）
  ├─ docker exec bash -l -c 'python3 script.py'
  └─ 实时监控：每 5 分钟检查日志进度
```

### 转换前必查清单

- [ ] **字段名**：`head -5 data.jsonl | python3 -c "import json,sys; d=json.load(sys.stdin); print(list(d.keys()))"`
- [ ] **样本数**：`wc -l data.jsonl`
- [ ] **空字段**：`grep -c '"prompt": ""' data.jsonl`（应接近 0）
- [ ] **编码**：`file -i data.jsonl`（确认 UTF-8）
- [ ] **模型路径**：容器内 `ls ${DATA_ROOT}/` 确认路径（${DATA_ROOT} 定义在 varified_pipeline/.env）

### 容器内执行检查清单

- [ ] **Python 进程**：`ps aux | grep python`（只留 1 个）
- [ ] **环境变量**：`bash -l -c 'echo $PYTHONPATH'`
- [ ] **模型路径**：`ls ${STUDENT_POOL_DIR}/`（定义在 varified_pipeline/.env）
- [ ] **NPU 可见**：`nvidia-smi` 或 `npu-smi info`
- [ ] **结果目录**：`ls /workspace/aisbench_eval/`

### 性能基准（Qwen3.5-2B, Ascend 910B3, batch=32）

| 指标 | 值 |
|------|-----|
| 吞吐量 | ~1.0 samples/sec |
| 单条耗时 | 0.95s |
| 1594 样本预估 | ~22 分钟 |
| NPU 利用率 | 60-80%（最优区间） |
