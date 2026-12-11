#!/usr/bin/env python3
"""
评估脚本：用 vLLM API 跑 ShareGPT 格式数据集
- 分批运行，每批 32 并发
- 每批最多 1024 个任务
- 每批完成后保存 JSON 结果
- 所有批完成后汇总为 CSV
"""

import json
import csv
import sys
import time
import requests
import os
from concurrent.futures import ThreadPoolExecutor, as_completed

# === 配置 ===
VLLM_BASE_URL = "http://127.0.0.1:8007/v1/chat/completions"
VLLM_MODELS_URL = "http://127.0.0.1:8007/v1/models"
MODEL_NAME = "qwen35-2b"
BATCH_SIZE = 32  # 并发数
TASKS_PER_ROUND = 1024  # 每轮任务数
OUTPUT_DIR = "/data/vllm-output/qwen35-2b-risk-eval"

# 数据集路径
TRAIN_DATA = "/data/zl/processed_risk_data/train_sharegpt.json"
VAL_DATA = "/data/zl/processed_risk_data/val_sharegpt.json"

def log(msg):
    print(msg, flush=True)
    sys.stdout.flush()

def load_data(path):
    log(f"加载数据: {path}")
    with open(path, 'r', encoding='utf-8') as f:
        data = json.load(f)
    log(f"加载完成: {len(data)} 条")
    return data

def conversations_to_prompt(item):
    """将 ShareGPT 格式转换为 OpenAI messages 格式"""
    conversations = item.get("conversations", [])
    messages = []
    for conv in conversations:
        role = conv.get("from", "")
        content = conv.get("value", "")
        if role == "system":
            messages.append({"role": "system", "content": content})
        elif role == "user":
            messages.append({"role": "user", "content": content})
        # assistant 的回复作为参考，不加入请求
    return messages

def extract_reference(item):
    """从 ShareGPT 数据中提取参考回答"""
    conversations = item.get("conversations", [])
    for conv in reversed(conversations):
        if conv.get("from") == "assistant":
            return conv.get("value", "")
    return ""

def send_request(idx, messages):
    """发送单个请求"""
    start = time.time()
    try:
        resp = requests.post(
            VLLM_BASE_URL,
            json={
                "model": MODEL_NAME,
                "messages": messages,
                "max_tokens": 1024,
                "temperature": 0.1,
            },
            timeout=120
        )
        elapsed = time.time() - start
        if resp.status_code == 200:
            data = resp.json()
            output = data["choices"][0]["message"]["content"]
            return {
                "idx": idx,
                "status": "success",
                "output": output,
                "latency": round(elapsed, 3),
                "error": None
            }
        else:
            return {
                "idx": idx,
                "status": "error",
                "output": None,
                "latency": round(elapsed, 3),
                "error": f"HTTP {resp.status_code}: {resp.text[:200]}"
            }
    except Exception as e:
        elapsed = time.time() - start
        return {
            "idx": idx,
            "status": "error",
            "output": None,
            "latency": round(elapsed, 3),
            "error": str(e)[:500]
        }

def run_batch(dataset, start_idx, batch_size):
    """运行一批任务"""
    batch = dataset[start_idx:start_idx + batch_size]
    results = []

    with ThreadPoolExecutor(max_workers=batch_size) as executor:
        futures = {}
        for i, item in enumerate(batch):
            global_idx = start_idx + i
            messages = conversations_to_prompt(item)
            if not any(m["role"] == "user" for m in messages):
                results.append({
                    "idx": global_idx,
                    "status": "skipped",
                    "output": None,
                    "latency": 0,
                    "error": "No user message"
                })
                continue

            future = executor.submit(send_request, global_idx, messages)
            futures[future] = global_idx

        for future in as_completed(futures):
            results.append(future.result())

    return results

def main():
    log("=" * 60)
    log("vLLM 评估脚本启动")
    log("=" * 60)

    # 确保输出目录存在
    os.makedirs(OUTPUT_DIR, exist_ok=True)

    # 检查 vLLM 是否就绪
    log("检查 vLLM 服务...")
    for attempt in range(20):
        try:
            resp = requests.get(VLLM_MODELS_URL, timeout=5)
            if resp.status_code == 200:
                log("vLLM 服务就绪")
                break
        except Exception as e:
            log(f"等待 vLLM 服务启动... ({attempt + 1}/20): {e}")
            time.sleep(5)
    else:
        log("vLLM 服务未就绪，退出")
        return

    # 加载数据集
    train_data = load_data(TRAIN_DATA)
    val_data = load_data(VAL_DATA)

    # 合并数据集
    all_data = train_data + val_data
    total = len(all_data)
    log(f"总样本数: {total}")

    all_results = []
    round_num = 0

    # 分批处理
    for start_idx in range(0, total, TASKS_PER_ROUND):
        end_idx = min(start_idx + TASKS_PER_ROUND, total)
        remaining = end_idx - start_idx
        round_num += 1

        log(f"\n{'='*60}")
        log(f"第 {round_num} 轮: 样本 {start_idx + 1} - {end_idx} (共 {remaining} 条)")
        log(f"{'='*60}")

        # 每轮内再分小批次
        for batch_start in range(start_idx, end_idx, BATCH_SIZE):
            batch_end = min(batch_start + BATCH_SIZE, end_idx)
            batch_idx = (batch_start - start_idx) // BATCH_SIZE + 1
            total_batches = (remaining + BATCH_SIZE - 1) // BATCH_SIZE

            log(f"  批次 {batch_idx}/{total_batches}: 样本 {batch_start + 1} - {batch_end}")
            batch_results = run_batch(all_data, batch_start, batch_end - batch_start)
            all_results.extend(batch_results)

            # 打印统计
            success = sum(1 for r in batch_results if r["status"] == "success")
            error = sum(1 for r in batch_results if r["status"] == "error")
            skipped = sum(1 for r in batch_results if r["status"] == "skipped")
            avg_latency = sum(r["latency"] for r in batch_results if r["status"] == "success") / max(success, 1)
            log(f"    成功: {success}, 失败: {error}, 跳过: {skipped}, 平均延迟: {avg_latency:.2f}s")

        # 每轮完成后保存中间结果
        round_file = os.path.join(OUTPUT_DIR, f"round_{round_num}_results.json")
        with open(round_file, 'w', encoding='utf-8') as f:
            json.dump(all_results, f, ensure_ascii=False, indent=2)
        log(f"  已保存中间结果: {round_file}")

    # 最终汇总
    log(f"\n{'='*60}")
    log("全部完成！汇总结果...")
    log(f"{'='*60}")

    # 保存完整结果 JSON
    final_json = os.path.join(OUTPUT_DIR, "all_results.json")
    with open(final_json, 'w', encoding='utf-8') as f:
        json.dump(all_results, f, ensure_ascii=False, indent=2)
    log(f"完整结果: {final_json}")

    # 生成 CSV 汇总
    final_csv = os.path.join(OUTPUT_DIR, "eval_summary.csv")
    with open(final_csv, 'w', encoding='utf-8-sig', newline='') as f:
        writer = csv.writer(f)
        writer.writerow([
            "数据集", "类型", "样本序号", "状态", "延迟(秒)", "模型输出", "参考回答", "错误信息"
        ])

        for i, result in enumerate(all_results):
            # 判断是训练集还是验证集
            dataset_type = "训练集" if i < len(train_data) else "验证集"
            original_item = all_data[i] if i < len(all_data) else {}
            reference = extract_reference(original_item)

            writer.writerow([
                dataset_type,
                original_item.get("dify_tag", ""),
                result["idx"] + 1,
                result["status"],
                result["latency"],
                result["output"] or "",
                reference[:500] if reference else "",
                result["error"] or ""
            ])
    log(f"CSV 汇总: {final_csv}")

    # 统计
    total_success = sum(1 for r in all_results if r["status"] == "success")
    total_error = sum(1 for r in all_results if r["status"] == "error")
    total_latency = sum(r["latency"] for r in all_results if r["status"] == "success")
    avg_latency = total_latency / max(total_success, 1)

    log(f"\n总样本: {len(all_results)}")
    log(f"成功: {total_success}, 失败: {total_error}")
    log(f"平均延迟: {avg_latency:.2f}s")
    log(f"总耗时: {total_latency / 60:.1f} 分钟")

if __name__ == "__main__":
    main()
