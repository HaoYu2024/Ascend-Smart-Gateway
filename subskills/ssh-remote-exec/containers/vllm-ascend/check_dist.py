import json
from collections import Counter

train_data = json.load(open("/data/zl/processed_risk_data/train_sharegpt.json"))
val_data = json.load(open("/data/zl/processed_risk_data/val_sharegpt.json"))

all_data = train_data + val_data
print(f"总样本: {len(all_data)}")

tags = Counter(item.get('dify_tag', '') for item in all_data)
print("\n风险等级分布:")
for level in ['高', '中', '低']:
    count = tags.get(level, 0)
    pct = count / len(all_data) * 100
    print(f"  {level}风险: {count} ({pct:.1f}%)")

print(f"\n数据集来源:")
print(f"  训练集: {len(train_data)}")
print(f"  验证集: {len(val_data)}")
