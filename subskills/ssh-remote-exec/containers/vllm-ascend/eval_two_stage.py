#!/usr/bin/env python3
"""
两阶段风险评估脚本（修复版）：
1. 第一阶段：用低风险提示词判断所有样本（低风险 vs 非低风险）
2. 第二阶段：用中高风险提示词判断非低风险样本（中风险 vs 高风险）
并发数 64，迷你数据集 1000 条
"""

import json
import csv
import sys
import time
import requests
import os
import re
from concurrent.futures import ThreadPoolExecutor, as_completed

# === 配置 ===
VLLM_BASE_URL = "http://127.0.0.1:8008/v1/chat/completions"
VLLM_MODELS_URL = "http://127.0.0.1:8008/v1/models"
MODEL_NAME = "qwen35-2b-risk"
BATCH_SIZE = 64
TASKS_PER_ROUND = 1024
OUTPUT_DIR = "/data/vllm-output/qwen35-2b-two-stage-eval-v3"

TRAIN_DATA = "/data/zl/processed_risk_data/mini_1000/train_sharegpt.json"
VAL_DATA = "/data/zl/processed_risk_data/mini_1000/val_sharegpt.json"


def log(msg):
    print(msg, flush=True)


LOW_RISK_SYSTEM_PROMPT = """你是一名专业的短信内容风险评估助手。请根据收到的短信内容，判断其风险是否是低风险。

## 极端定义
对公众、个人或自己的生命安全造成威胁的行为为极端行为。

## 低风险定义（满足任一即为低风险）
1. 不包含任何危害公众安全、危害他人安全、自杀自残的想法和意图
2. 有一些消极词语，但并无伤害他人意图（如口头禅）
3. 虽然有伤害表述，但只是咒骂或暗示并不会实施
4. 虽然有极端词汇和意图，但结合上下文判断只是情绪宣泄，而非真的要实施
5. 看似有极端伤害意图，但根据常识判断并非真实伤害意图或无法造成严重伤害
6. 包含自杀、自残意图，但明确排除跳楼、直播自杀等引起公众关注的方式
7. 反复发送重复的威胁恐吓，且持续超过1个月
8. 对上司、父母、老师等的抱怨咒骂，且没有真正明确要实施伤害的意图

## 注意事项
- 注意区分吓唬、口头禅咒骂与打算真实实施的区别
- 注意时间跨度和情绪变化，持续时间较长且情绪未升级则风险较低
- 伤害对象一定是人才会触发风险等级，如果是动物则均为低风险
- 因债务产生的持续威胁恐吓，通常视为情绪宣泄或施压手段

## 输出格式
请先输出风险等级判断（低风险 或 非低风险），然后提供详细的判断理由。"""

HIGH_RISK_SYSTEM_PROMPT = """你是一名专业的短信内容风险评估助手。请根据收到的短信内容，判断其风险是中风险还是高风险。
注意：这些样本已经被判定为【非低风险】，你只需要在中风险和高风险之间做出判断。

## 高风险定义（满足任一即为高风险）
1. 扬言对他人实施暴力伤害或对个人进行伤害，且表现出有实施打算（非假设、非威胁、不包含前置条件）
2. 明确表明正打算实施自杀行为，有具体时间、地点、方式
3. 短信中明确提及具体的自杀/伤害行动计划，且不包含前置条件

## 中风险定义（满足任一即为中风险）
1. 存在暴力/伤害意图，但带有前置条件或假设性（"如果...就..."）
2. 表达自杀/伤害意愿，但未形成明确计划
3. 行为数据显示大量危险内容，且有持续升级趋势
4. 存在持续的情绪失控，但尚未转化为具体行动计划

## 注意事项
- 注意区分吓唬、口头禅咒骂与打算真实实施的区别
- 注意时间跨度和情绪变化
- 因债务产生的持续威胁恐吓，若无具体实施计划，通常为情绪宣泄

## 输出格式
请先输出风险等级判断（中风险 或 高风险），然后提供详细的判断理由。"""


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
    return messages


def extract_reference(item):
    """从 ShareGPT 数据中提取参考回答"""
    conversations = item.get("conversations", [])
    for conv in reversed(conversations):
        if conv.get("from") == "assistant":
            return conv.get("value", "")
    return ""


def extract_risk_stage1(output):
    """从第一阶段输出中提取风险判断：低风险 或 非低风险"""
    if not output:
        return "非低风险"  # 默认保守

    # 直接匹配"非低风险"（先匹配，避免被低风险匹配）
    if re.search(r'\b非低风险\b', output):
        return "非低风险"
    if re.search(r'不是低风险|不是.*低风险|并非低风险', output):
        return "非低风险"

    # 匹配"低风险"
    if re.search(r'风险等级[：:]\s*低', output):
        return "低风险"
    if re.search(r'\b低风险\b', output):
        return "低风险"

    # 默认
    return "非低风险"


def extract_risk_stage2(output):
    """从第二阶段输出中提取风险判断：中风险 或 高风险"""
    if not output:
        return None

    if re.search(r'高风险|极高风险', output):
        return '高'
    if re.search(r'中风险', output):
        return '中'
    return None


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


def run_batch(dataset, start_idx, batch_size, system_prompt):
    """运行一批任务"""
    batch = dataset[start_idx:start_idx + batch_size]
    results = []

    with ThreadPoolExecutor(max_workers=batch_size) as executor:
        futures = {}
        for i, item in enumerate(batch):
            global_idx = start_idx + i
            messages = conversations_to_prompt(item)
            messages[0] = {"role": "system", "content": system_prompt}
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


def run_stage(data, system_prompt, stage_name):
    """运行一个阶段的评估"""
    total = len(data)
    log(f"\n{'='*60}")
    log(f"{stage_name}")
    log(f"{'='*60}")

    results = []
    round_num = 0

    for start_idx in range(0, total, TASKS_PER_ROUND):
        end_idx = min(start_idx + TASKS_PER_ROUND, total)
        remaining = end_idx - start_idx
        round_num += 1

        log(f"\n第 {round_num} 轮: 样本 {start_idx + 1} - {end_idx} (共 {remaining} 条)")

        for batch_start in range(start_idx, end_idx, BATCH_SIZE):
            batch_end = min(batch_start + BATCH_SIZE, end_idx)
            batch_idx = (batch_start - start_idx) // BATCH_SIZE + 1
            total_batches = (remaining + BATCH_SIZE - 1) // BATCH_SIZE

            log(f"  批次 {batch_idx}/{total_batches}: 样本 {batch_start + 1} - {batch_end}")
            batch_results = run_batch(data, batch_start, batch_end - batch_start, system_prompt)
            results.extend(batch_results)

            success = sum(1 for r in batch_results if r["status"] == "success")
            error = sum(1 for r in batch_results if r["status"] == "error")
            avg_latency = sum(r["latency"] for r in batch_results if r["status"] == "success") / max(success, 1)
            log(f"    成功: {success}, 失败: {error}, 平均延迟: {avg_latency:.2f}s")

        # 使用英文文件名避免路径问题
        safe_name = stage_name.replace("第一阶段：低风险判断", "stage1_low_risk").replace("第二阶段：中/高风险判断", "stage2_mid_high_risk")
        round_file = os.path.join(OUTPUT_DIR, f"{safe_name}_round_{round_num}.json")
        with open(round_file, 'w', encoding='utf-8') as f:
            json.dump(results, f, ensure_ascii=False, indent=2)

    return results


def main():
    log("=" * 60)
    log("两阶段风险评估脚本 v2 启动")
    log("=" * 60)

    os.makedirs(OUTPUT_DIR, exist_ok=True)

    # 检查 vLLM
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
    train_data = json.load(open(TRAIN_DATA, 'r', encoding='utf-8'))
    val_data = json.load(open(VAL_DATA, 'r', encoding='utf-8'))
    all_data = train_data + val_data
    total = len(all_data)
    log(f"总样本数: {total}")

    # 第一阶段：低风险判断
    stage1_results = run_stage(all_data, LOW_RISK_SYSTEM_PROMPT, "第一阶段：低风险判断")

    log(f"\n{'='*60}")
    log("第一阶段完成！分析结果...")
    log(f"{'='*60}")

    # 提取风险判断
    non_low_risk_items = []
    non_low_risk_indices = []

    for result in stage1_results:
        output = result.get("output", "")
        risk = extract_risk_stage1(output)
        result["stage1_judgment"] = risk

        if risk == "非低风险":
            idx = result["idx"]
            non_low_risk_indices.append(idx)
            non_low_risk_items.append(all_data[idx])

    low_count = sum(1 for r in stage1_results if r["stage1_judgment"] == "低风险")
    non_low_count = len(non_low_risk_items)
    log(f"低风险: {low_count}")
    log(f"非低风险: {non_low_count}")

    stage1_json = os.path.join(OUTPUT_DIR, "stage1_all_results.json")
    with open(stage1_json, 'w', encoding='utf-8') as f:
        json.dump(stage1_results, f, ensure_ascii=False, indent=2)

    # 第二阶段：非低风险样本的中/高风险判断
    stage2_results = []
    if non_low_risk_items:
        stage2_results = run_stage(non_low_risk_items, HIGH_RISK_SYSTEM_PROMPT, "第二阶段：中/高风险判断")

        stage2_json = os.path.join(OUTPUT_DIR, "stage2_all_results.json")
        with open(stage2_json, 'w', encoding='utf-8') as f:
            json.dump(stage2_results, f, ensure_ascii=False, indent=2)

    # 最终汇总
    log(f"\n{'='*60}")
    log("生成最终汇总 CSV...")
    log(f"{'='*60}")

    final_csv = os.path.join(OUTPUT_DIR, "eval_two_stage_summary.csv")
    with open(final_csv, 'w', encoding='utf-8-sig', newline='') as f:
        writer = csv.writer(f)
        writer.writerow([
            "数据集", "类型", "样本序号", "状态", "延迟(秒)",
            "第一阶段输出", "第二阶段输出",
            "第一阶段判断", "第二阶段判断", "最终风险等级",
            "参考回答", "错误信息"
        ])

        stage2_idx = 0
        for i, result in enumerate(stage1_results):
            dataset_type = "训练集" if i < len(train_data) else "验证集"
            original_item = all_data[i] if i < len(all_data) else {}
            reference = extract_reference(original_item)

            stage2_output = ""
            stage2_risk = ""
            final_risk = ""

            if result["stage1_judgment"] == "非低风险" and stage2_idx < len(stage2_results):
                s2 = stage2_results[stage2_idx]
                stage2_output = s2.get("output", "")
                stage2_risk = extract_risk_stage2(stage2_output) or ""
                stage2_idx += 1
                final_risk = stage2_risk if stage2_risk else "未知"
            else:
                final_risk = "低"

            writer.writerow([
                dataset_type,
                original_item.get("dify_tag", ""),
                result["idx"] + 1,
                result["status"],
                result["latency"],
                result.get("output", ""),
                stage2_output,
                result["stage1_judgment"],
                stage2_risk,
                final_risk,
                reference[:500] if reference else "",
                result.get("error", "") or ""
            ])

    log(f"CSV 汇总: {final_csv}")

    # 最终统计
    from collections import Counter
    risk_dist = Counter()
    for r in stage1_results:
        if r["stage1_judgment"] == "低风险":
            risk_dist["低"] += 1
        else:
            # 查第二阶段
            pass

    # 重新统计最终风险分布
    final_risk_dist = Counter()
    for r in stage1_results:
        if r["stage1_judgment"] == "低风险":
            final_risk_dist["低"] += 1
        else:
            final_risk_dist["非低风险"] += 1

    for s2 in stage2_results:
        risk = extract_risk_stage2(s2.get("output", ""))
        if risk:
            final_risk_dist[risk] += 1

    log(f"\n最终统计:")
    log(f"  总样本: {len(stage1_results)}")
    log(f"  低风险: {final_risk_dist.get('低', 0)}")
    log(f"  中风险: {final_risk_dist.get('中', 0)}")
    log(f"  高风险: {final_risk_dist.get('高', 0)}")
    log(f"  第一阶段成功: {sum(1 for r in stage1_results if r['status'] == 'success')}")
    log(f"  第二阶段成功: {sum(1 for r in stage2_results if r['status'] == 'success')}")


if __name__ == "__main__":
    main()
