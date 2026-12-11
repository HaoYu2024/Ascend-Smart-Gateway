# msmodelslim API 参考

## 量化配置

### W8A8QuantConfig

```python
from msmodelslim.quant import W8A8QuantConfig

config = W8A8QuantConfig(
    weight_bit=8,           # 权重量化位宽：4, 8, 16
    activation_bit=8,       # 激活量化位宽：8, 16
    excluded_layers=None,   # 排除不量化的层列表
    symmetric=True,         # 对称量化
    per_channel=True,      # 逐通道量化
)
```

### 参数说明

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| weight_bit | int | 8 | 权重量化位宽 |
| activation_bit | int | 8 | 激活量化位宽 |
| excluded_layers | List[str] | None | 排除的层名/正则 |
| symmetric | bool | True | 对称量化 |
| per_channel | bool | True | 逐通道量化 |

## 量化执行

### naive_quantization.quantize

```python
from msmodelslim.app.naive_quantization import quantize

quantized_model = quantize(
    model,           # 原始模型
    config,          # 量化配置
    calibration_data=None,  # 校准数据（可选）
)
```

### auto_tuning.calibrate

```python
from msmodelslim.app.auto_tuning import calibrate

calibrate(
    model,               # 量化后模型
    data,                 # 校准数据集
    num_samples=128,      # 校准样本数
    batch_size=16,        # 批次大小
)
```

## 模型分析

### analysis.analyze

```python
from msmodelslim.app.analysis import analyze

report = analyze(
    model,
    output_path='/path/to/report.json',  # 可选：保存报告
)
```

## PyTorch 适配

### 量化感知训练

```python
from msmodelslim.pytorch.quantization import QuantAwareModule

# 包装模块
quant_module = QuantAwareModule(original_module, config)
```

### 工具函数

```python
from msmodelslim.pytorch import utils

# 查看量化统计
stats = utils.get_quant_stats(model)

# 导出量化模型
utils.export_quantized_model(model, '/path/to/output')
```

## MindSpore 适配

```python
from msmodelslim.mindspore.quantization import quantize_ms

quantized_model = quantize_ms(ms_model, config)
```

## ONNX 支持

```python
from msmodelslim.onnx import quantize_onnx

quantized_onnx = quantize_onnx(
    onnx_model_path,
    output_path,
    config,
)
```

## 常见模式

### 完整量化流程

```python
from transformers import AutoModelForCausalLM
from msmodelslim.quant import W8A8QuantConfig
from msmodelslim.app.naive_quantization import quantize
from msmodelslim.app.auto_tuning import calibrate

# 1. 加载模型
model = AutoModelForCausalLM.from_pretrained('/path/to/model')

# 2. 配置
config = W8A8QuantConfig(
    weight_bit=8,
    activation_bit=8,
    excluded_layers=['lm_head'],
)

# 3. 量化
quantized_model = quantize(model, config)

# 4. 校准（可选）
calibrate(quantized_model, calibration_data, num_samples=128)

# 5. 保存
quantized_model.save_pretrained('/path/to/output')
```

### LoRA + 量化

```python
from peft import PeftModel
from msmodelslim.app.naive_quantization import quantize

# 合并 LoRA
base_model = AutoModelForCausalLM.from_pretrained('/path/to/base')
model = PeftModel.from_pretrained(base_model, '/path/to/lora')
model = model.merge_and_unload()

# 量化
quantized = quantize(model, config)
```

## 错误处理

### 常见异常

| 异常 | 原因 | 解决 |
|------|------|------|
| ModuleNotFoundError | 模块未安装 | 安装 msmodelslim |
| ImportError | 依赖缺失 | 安装依赖包 |
| RuntimeError | NPU 不可用 | 检查 CANN 环境 |
| ValueError | 参数无效 | 检查位宽配置 |

### 调试技巧

```python
import msmodelslim
import logging

logging.basicConfig(level=logging.DEBUG)

# 查看详细日志
msmodelslim.utils.enable_debug()
```

## 参考

- 源码位置：`/usr/local/python3.12.13/lib/python3.12/site-packages/msmodelslim/`
- 官方文档：https://gitcode.com/Ascend/msmodelslim
