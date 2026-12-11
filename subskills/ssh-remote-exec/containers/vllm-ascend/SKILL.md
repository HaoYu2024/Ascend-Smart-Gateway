# vllm-ascend — vLLM 推理部署容器索引

> ⚠️ 本容器指向用户级独立 Skill：**`vllm-ascend`**（位于 `~/.workbuddy/skills/vllm-ascend/`）
>
> 完整的部署模板、镜像回退策略、性能测试和精度测试脚本均在独立 Skill 中。

## 快速入口

| 项目 | 值 |
|------|-----|
| 独立 Skill 路径 | `~/.workbuddy/skills/vllm-ascend/SKILL.md` |
| 首选镜像 | `vllm0.30`（最新稳定版） |
| 回退镜像 | `vllm0.26`（算子兼容性好） |
| 保底镜像 | `vllm0.23`（早期稳定版） |

> 镜像简写对照全名：`vllm0.30` → `quay.io/ascend/vllm-ascend:v0.30.0rc2`，`vllm0.23` → `quay.io/ascend/vllm-ascend:v0.23.0`。
> ⚠️ 模型-镜像映射以主 skill `vllm-ascend` 为准：**Qwen3.5 系列 → v0.23.0，Qwen3.8 系列 → v0.30.0rc2**（v0.30.0rc2 跑 Qwen3.5 会报 get_arch SystemError）。

## 触发条件

- **跑任务 / 性能测试 / benchmark / 压测**
- **精度测试 / DIY 数据集测试**
- **部署模型 / 启动推理服务**
- **训练后测试模型 / 测试新 LoRA / 跑 risk-pipeline** — 必须新建 vllm-ascend 容器，严禁在 mindspeed-llm 训练容器内跑 vllm

## 与 npu-container 的协作

容器启动遵循 `npu-container` Skill 的安全规则：
- 严禁关闭其他服务
- 启动失败禁止自动重启（算子问题除外，可回退镜像）
- NPU 卡挂载 + 路径挂载使用 npu-container 的标准模板