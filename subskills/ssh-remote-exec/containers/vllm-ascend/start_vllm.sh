#!/bin/bash
export ASCEND_RT_VISIBLE_DEVICES=7
export VLLM_USE_MODELSCOPE=True
export PYTORCH_NPU_ALLOC_CONF=expandable_segments:True

nohup vllm serve ${STUDENT_POOL_DIR}/qwen3.5-2b \
  --host 0.0.0.0 \
  --served-model-name qwen35-2b \
  --port 8007 \
  --tensor-parallel-size 1 \
  --max-num-seqs 128 \
  --max-model-len 32768 \
  --max-num-batched-tokens 16384 \
  --trust-remote-code \
  --gpu-memory-utilization 0.92 \
  > /data/vllm-output/qwen35-2b-nohup.log 2>&1 &
echo "vLLM PID: $!"
