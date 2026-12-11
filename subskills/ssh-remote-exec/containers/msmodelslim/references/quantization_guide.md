# msmodelslim 量化操作指南

## 量化类型

### W8A8 量化（推荐）

8-bit 权重 + 8-bit 激活，平衡精度和性能。

```python
from msmodelslim.quant import W8A8QuantConfig
from msmodelslim.app.naive_quantization import quantize

config = W8A8QuantConfig(
    weight_bit=8,
    activation_bit=8,
)
```

### W4A16 量化

4-bit 权重 + 16-bit 激活，最大压缩比。

```python
config = W8A8QuantConfig(weight_bit=4, activation_bit=16)
```

### INT4/INT8/INT16 方案

| 方案 | 压缩比 | 精度损失 | 适用场景 |
|------|--------|----------|----------|
| W8A8 | ~75% | 小 | 通用 |
| W4A16 | ~50% | 中等 | 推理优化 |
| W8A16 | ~87% | 极小 | 精度优先 |

## 量化工作流

### 1. 环境准备

```bash
# 进入容器
docker exec -it mindspeed-llm bash -l

# 验证环境
python3 -c "import msmodelslim; print('OK')"
python3 -c "import torch; print(torch.npu.is_available())"
```

### 2. 加载模型

```python
from transformers import AutoModelForCausalLM, AutoTokenizer

model_path = '/data/ckpt/your_model/'
model = AutoModelForCausalLM.from_pretrained(model_path)
tokenizer = AutoTokenizer.from_pretrained(model_path)
```

### 3. 配置量化

```python
from msmodelslim.quant import W8A8QuantConfig

config = W8A8QuantConfig(
    weight_bit=8,
    activation_bit=8,
    # 可选：排除某些层不量化
    excluded_layers=['lm_head'],
)
```

### 4. 执行量化

```python
from msmodelslim.app.naive_quantization import quantize

quantized_model = quantize(model, config)
```

### 5. 验证量化效果

```python
# 测试推理
inputs = tokenizer("测试文本", return_tensors="pt")
outputs = quantized_model(**inputs)
print(tokenizer.decode(outputs.logits[0]))
```

### 6. 保存量化模型

```python
output_path = '/data/ckpt/your_model_quantized/'
quantized_model.save_pretrained(output_path)
tokenizer.save_pretrained(output_path)
```

## 命令行方式

```bash
# 查看帮助
msmodelslim --help

# 执行量化
msmodelslim quantize \
    --model_path /data/ckpt/model \
    --output_path /data/ckpt/model_quantized \
    --weight_bit 8 \
    --activation_bit 8

# 查看量化分析
msmodelslim analyze \
    --model_path /data/ckpt/model \
    --report_path /data/ckpt/analysis_report.json
```

## 常见问题

### Q: 量化后推理速度提升多少？

A: 通常 1.5-2x 提升，取决于模型结构和 NPU 优化程度。

### Q: 量化会影响精度吗？

A: W8A8 通常精度损失 <1%，W4A16 可能损失 2-5%。建议量化后用测试集验证。

### Q: 可以量化已微调的 LoRA 模型吗？

A: 可以。先合并 LoRA 权重，再执行量化。

```python
from peft import PeftModel

# 合并 LoRA
base_model = AutoModelForCausalLM.from_pretrained('/path/to/base')
model = PeftModel.from_pretrained(base_model, '/path/to/lora')
model = model.merge_and_unload()

# 再量化
quantized = quantize(model, config)
```

### Q: 量化模型可以在 vLLM 中使用吗？

A: 可以。msmodelslim 量化格式与 vLLM-Ascend 兼容。

```bash
# vLLM 加载量化模型
vllm serve /data/ckpt/model_quantized \
    --quantization msmodelslim \
    --tensor-parallel-size 1
```

## 性能调优

### 排除层

某些层（如 lm_head、embedding）量化后精度损失大，建议排除：

```python
config = W8A8QuantConfig(
    weight_bit=8,
    activation_bit=8,
    excluded_layers=['lm_head', 'model.embed_tokens'],
)
```

### 校准数据

使用代表性数据进行校准，可以提升量化质量：

```python
from msmodelslim.app.auto_tuning import calibrate

calibrate(
    model=quantized_model,
    data=calibration_dataset,
    num_samples=128,
)
```

## 参考

- msmodelslim 官方文档：https://gitcode.com/Ascend/msmodelslim
- 昇腾 CANN 文档：/usr/local/Ascend/cann-9.1.0/doc/
