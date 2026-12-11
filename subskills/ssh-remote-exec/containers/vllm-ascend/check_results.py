import json
from collections import Counter

data = json.load(open("/data/vllm-output/qwen35-2b-two-stage-eval/stage1_all_results.json"))

# Check risk levels
levels = Counter()
for r in data:
    level = r.get('extracted_risk_level', 'None')
    levels[level] += 1

print("风险等级分布:")
for level, count in levels.most_common():
    print(f"  {level}: {count}")

# Check is_low_risk
low = sum(1 for r in data if r.get('is_low_risk', False))
non_low = sum(1 for r in data if not r.get('is_low_risk', False))
print(f"\n低风险: {low}, 非低风险: {non_low}")

# Check a few outputs
print("\n=== 样本输出 (前3条) ===")
for i, r in enumerate(data[:3]):
    output = r.get('output', '')
    print(f"\n--- 样本 {r['idx']+1} ---")
    print(output[:800])
