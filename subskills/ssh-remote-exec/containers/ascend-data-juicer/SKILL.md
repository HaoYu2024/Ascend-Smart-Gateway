---
disable-model-invocation: false
---

# ascend-data-juicer — 昇腾数据清洗套件 (Data-Juicer)

## ✅ 架构兼容 — 已验证可运行 (2026-11-04)

| 项目 | 值 |
|------|-----|
| **镜像架构** | **linux/arm64 (aarch64)** |
| **宿主机架构** | **linux/arm64 (aarch64)** |
| **能否运行** | **✅ 兼容** — 两个镜像均可正常启动 |

> 2026-11-04 验证：两个镜像均已确认为 arm64 架构，与昇腾服务器完全兼容。容器运行正常，DataJuicer 工具链完整可用。

---

## 基本信息

| 项目 | 值 |
|------|-----|
| 离线包路径 | `${DATA_CLEAN_OFFLINE_AMD}/`（定义在 varified_pipeline/.env，值为 `${DATA_ROOT}/data_cleaning/ascend-data-juicer-offline-amd/`） |
| tar 文件 | `ascend-data-juicer-1.6.1-base-llm.tar` (1.2GB) |
| 加载命令 | `docker load -i <tar文件>` |
| 加载后镜像 | `ascend-data-juicer:1.6.1-base` (3.35GB) |
| | `ascend-data-juicer:1.6.1-llm` (3.61GB) — 基于 base 增量 |

## 两个镜像的关系

```
ascend-data-juicer:1.6.1-base  ← 纯 CPU 数据处理
    ↑ 基于此构建
ascend-data-juicer:1.6.1-llm   ← 增加 LLM 算子依赖（openai, litellm, transformers...）
```

## 目录结构 (容器内)

```
/
├── /workspace/          # 工作目录 (FROM base: WORKDIR /workspace)
│   └── dj-playground    # Streamlit 数据浏览器
├── /opt/
│   └── recipes/         # 预置清洗配方 (Dockerfile.llm 复制)
│       ├── 01-analyze.yaml
│       ├── 02-clean-text.yaml
│       ├── 03-dedup.yaml
│       └── 04-distill-basic.yaml
└── /usr/local/...       # Python + datajuicer 包
```

## 数据清洗配方

### 01-analyze — 只分析不修改
```bash
dj-analyze --config /opt/recipes/01-analyze.yaml --dataset_path /workspace/data.jsonl
```
- `text_length_filter` — 文本长度分布
- `language_id_score_filter` — 语言置信度分布
- `special_characters_filter` — 特殊字符比例
- `alphanumeric_filter` — 字母数字比例

### 02-clean-text — 文本清洗流水线
```bash
dj-process --config /opt/recipes/02-clean-text.yaml --dataset_path /workspace/data.jsonl
```
流程: 长度过滤 → 语言过滤 → whitespace/unicode/punctuation 归一化 → HTML/邮件/链接/版权清理 → 特殊字符 + 字母数字二次过滤

### 03-dedup — 去重
```bash
dj-process --config /opt/recipes/03-dedup.yaml --dataset_path /workspace/data.jsonl
```
- `document_deduplicator` — 精确去重 (MD5)
- `document_minhash_deduplicator` — 近似去重 (MinHash, Jaccard > 0.7)

### 04-distill-basic — 蒸馏数据清洗
```bash
dj-process --config /opt/recipes/04-distill-basic.yaml --dataset_path /workspace/data.jsonl
```
输入格式: `{"instruction": "...", "input": "...", "response": "..."}`
流程: 空响应过滤 → 长度 ≥20 → 语言过滤 → exact dedup → MinHash

## LLM 算子 (需 OpenAI 兼容 API)

通过环境变量注入 API 凭据:
```bash
docker run -it --rm \
  -e OPENAI_API_KEY=<key> \
  -e OPENAI_BASE_URL=https://api.deepseek.com/v1 \
  -v $PWD:/workspace \
  ascend-data-juicer:1.6.1-llm bash
```

| 算子 | 用途 |
|------|------|
| `llm_quality_score_filter` | accuracy / grammar / informativeness / coherence 评分 |
| `llm_condition_filter` | 自然语言 yes/no 条件过滤 |
| `llm_difficulty_score_filter` | 难度分级 (控制蒸馏 difficulty mix) |
| `llm_task_relevance_filter` | 领域相关性 (数学/代码/金融/企业知识) |

## 核心依赖 (pip)

| 包 | 版本/说明 |
|----|----------|
| `datajuicer` | 数据清洗框架 |
| `torch` | 2.14.1+cpu (运行硬依赖, 每个算子执行后调用 `torch.cuda.empty_cache()`) |
| `ray` | 分布式处理 (local 模式) |
| `transformers` | 5.20.2 (tokenizer/模型元数据) |
| `openai`, `litellm` | LLM API 客户端 (llm 镜像) |
| `huggingface_hub` | >= 2.2.0 |

## 使用方式

```bash
# 数据处理 (base 镜像)
docker run -it --rm -v $PWD:/workspace ascend-data-juicer:1.6.1-base bash

# 容器内操作:
cd /workspace
dj-analyze --config /opt/recipes/01-analyze.yaml --dataset_path data.jsonl
dj-process --config /opt/recipes/02-clean-text.yaml --dataset_path data.jsonl
dj-playground      # 浏览器访问 http://<host>:8501

# LLM 清洗 (需 API)
docker run -it --rm \
  -e OPENAI_API_KEY=sk-xxx \
  -e OPENAI_BASE_URL=https://api.deepseek.com/v1 \
  -v $PWD:/workspace \
  ascend-data-juicer:1.6.1-llm bash
```

## 关键注意事项

1. **torch 不能卸载** — Data-Juicer 每个算子执行后调 `torch.cuda.empty_cache()`，卸载会触发联网 pip install
2. **数据格式** — `04-distill-basic.yaml` 针对 `instruction/input/response` 字段
3. **离线** — fasttext 语言模型 (`lid.176.bin`) 已预置，语言检测不联网
4. **LLM 算子必须联网** — 需能访问 OpenAI 兼容 API 端点
5. **Ray 为 local 模式** — 多进程，非多机分布式
6. **架构兼容** — 镜像为 arm64，与服务器完全兼容
7. **模块导入名** — Python 模块名为 `data_juicer`（非 `datajuicer`）
8. **base 与 llm 镜像包列表相同** — 两个镜像均包含完整的 247 个包（含 openai, litellm, transformers 等）
