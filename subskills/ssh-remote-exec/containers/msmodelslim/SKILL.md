---
disable-model-invocation: true
---

# msmodelslim — 华为昇腾模型量化工具

## 基本信息

| 项目 | 值 |
|------|-----|
| 容器名 | mindspeed-llm |
| 镜像 | mindspeed-llm:v26.1.0-cann9.1.0-modelslim26.0.0 |
| msmodelslim 版本 | 26.0.0 |
| Python | 3.12.13 |
| CANN | 9.1.0 |
| PyTorch | 2.7.1+cpu (NPU 可用) |

## 快速开始

### 1. SSH 登录服务器

```bash
# 使用 ssh-remote-exec skill 的凭据
ssh root@ -p 22
```

### 2. 进入容器

```bash
# 方式 1：直接 exec（推荐，环境变量完整）
docker exec -it mindspeed-llm bash -l

# 方式 2：手动 source 环境
docker exec -it mindspeed-llm bash -c 'source /usr/local/Ascend/cann/tools/set_env.sh && bash'
```

### 3. 验证 msmodelslim

```bash
# 检查安装
pip show msmodelslim

# Python 导入测试
python3 -c "import msmodelslim; print(msmodelslim.__file__)"

# 查看子模块
python3 -c "import msmodelslim; import pkgutil; [print(m.name) for m in pkgutil.iter_modules(msmodelslim.__path__)]"
```

## 量化操作工作流

### 基本量化流程

```python
from msmodelslim.quant import W8A8QuantConfig
from msmodelslim.app.naive_quantization import quantize

# 1. 配置量化参数
config = W8A8QuantConfig(
    weight_bit=8,
    activation_bit=8,
)

# 2. 加载模型
from transformers import AutoModelForCausalLM
model = AutoModelForCausalLM.from_pretrained('/path/to/model')

# 3. 执行量化
quantized_model = quantize(model, config)

# 4. 保存量化模型
quantized_model.save_pretrained('/path/to/quantized_model')
```

### 常用量化命令

```bash
# 查看 msmodelslim CLI 帮助
msmodelslim --help

# 执行量化（命令行方式）
msmodelslim quantize \
    --model_path /path/to/model \
    --output_path /path/to/output \
    --weight_bit 8 \
    --activation_bit 8
```

## 子模块说明

| 模块 | 功能 |
|------|------|
| `quant` | 量化配置和执行 |
| `app.naive_quantization` | 基础量化应用 |
| `app.auto_tuning` | 自动调优 |
| `app.analysis` | 模型分析 |
| `pytorch` | PyTorch 适配层 |
| `mindspore` | MindSpore 适配层 |
| `onnx` | ONNX 格式支持 |
| `common.knowledge_distill` | 知识蒸馏 |
| `common.prune` | 模型剪枝 |
| `common.low_rank_decompose` | 低秩分解 |

## 目录结构

### 容器内路径

```
/usr/local/python3.12.13/lib/python3.12/site-packages/msmodelslim/
├── __init__.py
├── quant/                    # 量化核心
├── app/                      # 应用层
├── pytorch/                  # PyTorch 适配
├── mindspore/                # MindSpore 适配
├── onnx/                     # ONNX 支持
├── common/                   # 公共模块
└── core/                     # 核心服务
```

### 宿主机安装文件

```
/root/msmodelslim/                           # 安装包
├── msmodelslim-26.0.0-py3-none-any.whl     # 主包 (54.7MB)
├── install.sh
├── ms_install.py
└── README.md

${MSMODEL_WHEELHOUSE}/  # 依赖包（定义在 varified_pipeline/.env，值为 ${DATA_ROOT}/msmodelslim_offline_wheelhouse）
├── bracex-3.1-py3-none-any.whl
├── easydict-1.13-py3-none-any.whl
└── wcmatch-11.1-py3-none-any.whl
```

## 依赖包

| 包名 | 用途 |
|------|------|
| accelerate | 训练加速 |
| easydict | 字典操作 |
| einops | 张量操作 |
| pydantic | 数据验证 |
| requests | HTTP 请求 |
| scipy | 科学计算 |
| wcmatch | 模式匹配 |

## 安装方法

### 离线安装（新容器）

```bash
# 1. 复制安装文件到容器
docker cp /root/msmodelslim/msmodelslim-26.0.0-py3-none-any.whl mindspeed-llm:/tmp/
docker cp ${MSMODEL_WHEELHOUSE}/*.whl mindspeed-llm:/tmp/  # 引用 varified_pipeline/.env

# 2. 在容器中安装
docker exec mindspeed-llm bash -c "pip install --no-deps /tmp/*.whl"

# 3. 清理
docker exec mindspeed-llm rm -f /tmp/*.whl
```

### 打包为镜像

```bash
# 安装后 commit 为新镜像
docker commit -m "Add msmodelslim 26.0.0" -a "WorkBuddy" mindspeed-llm mindspeed-llm:v26.1.0-cann9.1.0-modelslim26.0.0
```

## ⚠️ 注意事项

### PyTorch 版本标签

`torch.__version__` 返回 `2.7.1+cpu`，但 `torch.npu.is_available()` 为 `True`。不要被 "+cpu" 误导，NPU 实际可用。

### 环境变量

必须使用 `bash -l -c` 或手动 source CANN 环境：

```bash
# 正确
docker exec mindspeed-llm bash -l -c 'python3 script.py'

# 错误（环境变量不完整）
docker exec mindspeed-llm python3 script.py
```

### NPU 设备映射

本容器使用 `--device` 模式，需用 `ASCEND_VISIBLE_DEVICES`：

```bash
# 容器内设备 0 对应宿主机卡
docker exec -e ASCEND_VISIBLE_DEVICES=0 mindspeed-llm bash -l -c 'python3 script.py'
```

## 🔀 Skill 切换

| 场景 | 使用 |
|------|------|
| 模型量化、INT4/INT8 压缩 | **msmodelslim ✅** |
| 模型训练、LoRA、SFT | mindspeed-llm |
| 模型评测、benchmark | benchmark |
| vLLM 推理部署 | vllm-ascend |
| 数据清洗 | ascend-data-juicer |

---

## 📚 参考文档

详见 `references/` 目录：
- `quantization_guide.md` — 量化操作指南
- `installation.md` — 安装与验证流程
- `msmodelslim_api.md` — API 参考
