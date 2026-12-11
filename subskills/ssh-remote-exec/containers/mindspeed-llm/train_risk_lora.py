#!/usr/bin/env python3
"""
Risk Assessment Model - Qwen3.8-27B LoRA SFT Training
======================================================
Framework: Transformers + PEFT + Torch (NPU)
NPU: Cards 6,7 (dual NPU)
Model: Qwen3.8-27B with LoRA
Data: ShareGPT format JSON
Steps: Configurable (5 for smoke test, then full training)

Usage (inside mindspeed-llm container):
    source /usr/local/Ascend/cann/set_env.sh
    source /usr/local/Ascend/nnal/atb/set_env.sh
    export ASCEND_VISIBLE_DEVICES=6,7
    python3 train_risk_lora.py --max_steps 5  # Smoke test
    python3 train_risk_lora.py --num_train_epochs 2  # Full training
"""

import os
import sys
import json
import math
import logging
import argparse
import csv
from pathlib import Path
from dataclasses import dataclass, field

import torch
from torch_npu import npu
from torch.utils.data import Dataset

from transformers import (
    AutoConfig,
    AutoTokenizer,
    AutoModelForCausalLM,
    TrainingArguments,
    Trainer,
    DataCollatorForSeq2Seq,
)

from peft import (
    LoraConfig,
    get_peft_model,
    TaskType,
    prepare_model_for_kbit_training,
)

# ─── Fix NPU memory fragmentation ───
os.environ.setdefault('ASCEND_HOME_PATH', '/usr/local/Ascend/cann-9.1.0')
os.environ.setdefault('ASCEND_TOOLKIT_HOME', '/usr/local/Ascend/ascend-toolkit')
os.environ.setdefault('PYTORCH_NPU_ALLOC_CONF', 'expandable_segments:True')

# ─── Paths ───────────────────────────────────────────────
# 引用服务器全局环境变量 (varified_pipeline/.env)
# DATA_ROOT=/data/distill_env_20261112
# STUDENT_POOL_DIR=${DATA_ROOT}/potential_student/model
WORK_DIR = '/workspace/risk_qwen35_sft'
MODEL_PATH = os.path.join(os.environ.get('STUDENT_POOL_DIR', ''), 'qwen3.5-2b')
TRAIN_DATA = os.path.join(WORK_DIR, 'data', 'train_sharegpt.json')
VAL_DATA = os.path.join(WORK_DIR, 'data', 'val_sharegpt.json')
OUTPUT_DIR = "/data/risk_qwen_checkpoint/checkpoints"
LOG_DIR = os.path.join(WORK_DIR, 'logs')

# ─── Logging ─────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s [%(levelname)s] %(message)s',
    handlers=[
        logging.StreamHandler(sys.stdout),
    ],
)
logger = logging.getLogger(__name__)


# ─── ShareGPT Dataset ────────────────────────────────────
class ShareGPTDataset(Dataset):
    """ShareGPT-format JSON dataset for instruction tuning."""

    def __init__(self, data_path, tokenizer, max_len=2048):
        with open(data_path, 'r', encoding='utf-8') as f:
            self.data = json.load(f)
        self.tokenizer = tokenizer
        self.max_len = max_len
        logger.info(f"Loaded {len(self.data)} examples from {data_path}")

    def __len__(self):
        return len(self.data)

    def _build_prompt(self, conversations):
        """Build prompt from ShareGPT conversations."""
        prompt_parts = []
        for msg in conversations[:-1]:  # All but the last message
            role = msg.get('from', '')
            content = msg.get('value', '')
            if role == 'system':
                prompt_parts.append(f"System: {content}")
            elif role == 'user':
                prompt_parts.append(f"User: {content}")
            elif role == 'assistant':
                prompt_parts.append(f"Assistant: {content}")
        
        prompt = "\n\n".join(prompt_parts)
        
        # Get the last assistant's response as the target
        last_msg = conversations[-1]
        if last_msg.get('from') == 'assistant':
            target = last_msg.get('value', '')
        else:
            # If the last message is not from assistant, use the last assistant message
            for msg in reversed(conversations):
                if msg.get('from') == 'assistant':
                    target = msg.get('value', '')
                    break
            else:
                target = ""
        
        return prompt, target

    def __getitem__(self, idx):
        example = self.data[idx]
        conversations = example.get('conversations', [])
        
        if not conversations:
            # Return empty sample if no conversations
            return {
                'input_ids': torch.tensor([1], dtype=torch.long),
                'labels': torch.tensor([-100], dtype=torch.long),
                'attention_mask': torch.tensor([1], dtype=torch.long),
            }
        
        prompt, target = self._build_prompt(conversations)

        # Encode prompt (input)
        prompt_ids = self.tokenizer.encode(
            prompt,
            truncation=True,
            max_length=self.max_len - 512,  # Reserve space for target
            add_special_tokens=False,
        )

        # Encode target (output)
        target_ids = self.tokenizer.encode(
            target,
            truncation=True,
            max_length=512,
            add_special_tokens=False,
        )

        # Build full sequence: [BOS] + prompt + target + [EOS]
        bos_id = self.tokenizer.bos_token_id or self.tokenizer.cls_token_id or self.tokenizer.eos_token_id or 1
        eos_id = self.tokenizer.eos_token_id

        input_ids = [bos_id] + prompt_ids + target_ids + [eos_id]
        # Labels: -100 for prompt part (not loss), actual tokens for target part
        label_ids = [-100] * (1 + len(prompt_ids)) + target_ids + [eos_id]

        # Truncate if too long
        if len(input_ids) > self.max_len:
            input_ids = input_ids[:self.max_len]
            label_ids = label_ids[:self.max_len]

        return {
            'input_ids': torch.tensor(input_ids, dtype=torch.long),
            'labels': torch.tensor(label_ids, dtype=torch.long),
            'attention_mask': torch.ones(len(input_ids), dtype=torch.long),
        }


# ─── Config ──────────────────────────────────────────────
@dataclass
class TrainConfig:
    """Training hyperparameters."""
    model_path: str = MODEL_PATH
    output_dir: str = OUTPUT_DIR
    log_dir: str = LOG_DIR

    train_data: str = TRAIN_DATA
    eval_data: str = VAL_DATA
    max_len: int = 2048

    num_train_epochs: int = 2
    max_steps: int = -1  # Use epochs instead
    per_device_train_batch_size: int = 2
    gradient_accumulation_steps: int = 4
    learning_rate: float = 3e-4
    warmup_ratio: float = 0.03
    weight_decay: float = 0.01
    lr_scheduler_type: str = 'cosine'
    logging_steps: int = 10
    save_steps: int = 100
    eval_steps: int = 100
    max_checkpoints: int = 3

    # LoRA
    lora_r: int = 16
    lora_alpha: int = 32
    lora_dropout: float = 0.05
    lora_target_modules: str = 'q_proj,k_proj,v_proj,o_proj,gate_proj,up_proj,down_proj'

    seed: int = 42
    bf16: bool = True


# ─── Main ────────────────────────────────────────────────
def main():
    parser = argparse.ArgumentParser(description='Risk Qwen3.8-27B LoRA Training')
    parser.add_argument('--max_steps', type=int, default=-1, help='Max steps (use -1 for epochs)')
    parser.add_argument('--num_train_epochs', type=int, default=2, help='Number of epochs')
    parser.add_argument('--batch_size', type=int, default=2, help='Batch size per device')
    parser.add_argument('--gradient_accumulation_steps', type=int, default=4, help='Grad accum steps')
    parser.add_argument('--lora_r', type=int, default=16, help='LoRA rank')
    parser.add_argument('--learning_rate', type=float, default=3e-4, help='Learning rate')
    parser.add_argument('--max_len', type=int, default=2048, help='Max sequence length')
    
    args = parser.parse_args()
    
    config = TrainConfig()
    
    # Override with command line args
    if args.max_steps > 0:
        config.max_steps = args.max_steps
        config.num_train_epochs = 1000  # Large number, will be limited by max_steps
    else:
        config.num_train_epochs = args.num_train_epochs
    
    config.per_device_train_batch_size = args.batch_size
    config.gradient_accumulation_steps = args.gradient_accumulation_steps
    config.lora_r = args.lora_r
    config.learning_rate = args.learning_rate
    config.max_len = args.max_len

    Path(config.output_dir).mkdir(parents=True, exist_ok=True)
    Path(config.log_dir).mkdir(parents=True, exist_ok=True)

    # Also log to file
    file_handler = logging.FileHandler(os.path.join(LOG_DIR, 'training.log'), mode='w')
    file_handler.setLevel(logging.INFO)
    file_handler.setFormatter(logging.Formatter('%(asctime)s [%(levelname)s] %(message)s'))
    logger.addHandler(file_handler)

    logger.info("=" * 60)
    logger.info("Risk Assessment Model - Qwen3.8-27B LoRA SFT Training")
    logger.info("=" * 60)
    logger.info(f"Model: {config.model_path}")
    logger.info(f"Train data: {config.train_data}")
    logger.info(f"Eval data: {config.eval_data}")
    logger.info(f"Max steps: {config.max_steps}")
    logger.info(f"Epochs: {config.num_train_epochs}")
    logger.info(f"LR: {config.learning_rate}")
    logger.info(f"Batch: {config.per_device_train_batch_size}, "
                f"Grad accum: {config.gradient_accumulation_steps}")
    logger.info(f"Effective batch: "
                f"{config.per_device_train_batch_size * config.gradient_accumulation_steps}")
    logger.info(f"LoRA: r={config.lora_r}, alpha={config.lora_alpha}, "
                f"dropout={config.lora_dropout}")
    logger.info(f"Max length: {config.max_len}")
    logger.info(f"NPU Alloc: {os.environ.get('PYTORCH_NPU_ALLOC_CONF', 'default')}")
    logger.info("=" * 60)

    # ── Load tokenizer ────────────────────────────────────
    logger.info("Loading tokenizer...")
    tokenizer = AutoTokenizer.from_pretrained(
        config.model_path,
        trust_remote_code=True,
        padding_side='right',
    )
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    logger.info(f"Tokenizer loaded, vocab={tokenizer.vocab_size}")

    # ── Load model ────────────────────────────────────────
    logger.info("Loading Qwen3.8-27B model...")
    import gc

    model = AutoModelForCausalLM.from_pretrained(
        config.model_path,
        torch_dtype=torch.bfloat16,
        trust_remote_code=True,
        device_map='npu',
        low_cpu_mem_usage=True,
    )

    total_params = sum(p.numel() for p in model.parameters())
    logger.info(f"Model loaded: {total_params / 1e6:.1f}M parameters")
    npu.synchronize()

    # ── Prepare for LoRA ──────────────────────────────────
    logger.info("Preparing model for LoRA...")
    model = prepare_model_for_kbit_training(model)

    target_modules = config.lora_target_modules.split(',')

    lora_config = LoraConfig(
        task_type=TaskType.CAUSAL_LM,
        r=config.lora_r,
        lora_alpha=config.lora_alpha,
        lora_dropout=config.lora_dropout,
        target_modules=target_modules,
        bias='none',
    )
    model = get_peft_model(model, lora_config)
    model.print_trainable_parameters()

    # ── Datasets ──────────────────────────────────────────
    logger.info("Loading datasets...")
    train_dataset = ShareGPTDataset(
        config.train_data, tokenizer,
        max_len=config.max_len,
    )
    eval_dataset = ShareGPTDataset(
        config.eval_data, tokenizer,
        max_len=config.max_len,
    )

    # ── Data collator ─────────────────────────────────────
    data_collator = DataCollatorForSeq2Seq(
        tokenizer,
        padding=True,
        return_tensors='pt',
    )

    # ── Training args ─────────────────────────────────────
    training_args = TrainingArguments(
        output_dir=config.output_dir,
        per_device_train_batch_size=config.per_device_train_batch_size,
        gradient_accumulation_steps=config.gradient_accumulation_steps,
        learning_rate=config.learning_rate,
        max_steps=config.max_steps,
        num_train_epochs=config.num_train_epochs,
        warmup_ratio=config.warmup_ratio,
        weight_decay=config.weight_decay,
        lr_scheduler_type=config.lr_scheduler_type,
        bf16=config.bf16,
        logging_steps=config.logging_steps,
        save_steps=config.save_steps,
        save_total_limit=config.max_checkpoints,
        save_strategy='steps',
        eval_strategy='steps',
        eval_steps=config.eval_steps,
        load_best_model_at_end=True,
        metric_for_best_model='eval_loss',
        greater_is_better=False,
        seed=config.seed,
        dataloader_num_workers=0,
        report_to='none',
        skip_memory_metrics=True,
    )

    # ── Trainer ───────────────────────────────────────────
    logger.info("Initializing Trainer...")
    trainer = Trainer(
        model=model,
        args=training_args,
        train_dataset=train_dataset,
        eval_dataset=eval_dataset,
        data_collator=data_collator,
        processing_class=tokenizer,
    )

    # ── Train! ────────────────────────────────────────────
    logger.info("=" * 60)
    logger.info("Starting training...")
    logger.info("=" * 60)

    train_result = trainer.train()

    # ── Save final model ──────────────────────────────────
    logger.info("Saving final LoRA adapter...")
    final_lora_path = os.path.join(config.output_dir, 'final_lora')
    model.save_pretrained(final_lora_path)
    tokenizer.save_pretrained(final_lora_path)
    logger.info(f"LoRA adapter saved to {final_lora_path}")

    # ── Final eval ────────────────────────────────────────
    logger.info("Running final evaluation...")
    eval_results = trainer.evaluate()
    logger.info(f"Final eval loss: {eval_results.get('eval_loss', 'N/A')}")
    logger.info(f"Final eval ppl: {math.exp(eval_results.get('eval_loss', 0)):.4f}")

    with open(os.path.join(config.output_dir, 'eval_results.json'), 'w') as f:
        json.dump(eval_results, f, indent=2)
    
    # Export training metrics to CSV
    csv_path = os.path.join(config.output_dir, 'train_metrics.csv')
    with open(csv_path, 'w', newline='') as cf:
        writer = csv.writer(cf)
        writer.writerow(['step', 'loss', 'learning_rate', 'epoch', 'eval_loss', 'eval_ppl'])
        for metric in trainer.state.log_history:
            step = metric.get('step')
            loss = metric.get('loss')
            lr = metric.get('learning_rate')
            epoch = metric.get('epoch')
            eval_loss = metric.get('eval_loss')
            eval_ppl = f'{math.exp(eval_loss):.4f}' if eval_loss else ''
            writer.writerow([step, loss, lr, epoch, eval_loss, eval_ppl])
    logger.info(f'CSV metrics saved to {csv_path}')

    logger.info("=" * 60)
    logger.info("Training complete!")
    logger.info("=" * 60)


if __name__ == '__main__':
    main()
