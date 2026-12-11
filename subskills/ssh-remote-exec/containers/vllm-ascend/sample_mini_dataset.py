"""
按比例抽样 1000 条数据，保持风险等级分布和训练/验证集比例
"""
import json
import random
import os

random.seed(42)

TRAIN_DATA = "/data/zl/processed_risk_data/train_sharegpt.json"
VAL_DATA = "/data/zl/processed_risk_data/val_sharegpt.json"
OUTPUT_DIR = "/data/zl/processed_risk_data/mini_1000"

def main():
    # 加载数据
    print("加载数据...")
    train_data = json.load(open(TRAIN_DATA, 'r', encoding='utf-8'))
    val_data = json.load(open(VAL_DATA, 'r', encoding='utf-8'))
    
    total = len(train_data) + len(val_data)
    print(f"训练集: {len(train_data)}")
    print(f"验证集: {len(val_data)}")
    print(f"总样本: {total}")
    
    # 按风险等级分组
    groups = {'高': [], '中': [], '低': []}
    
    for item in train_data:
        tag = item.get('dify_tag', '')
        for level in groups:
            if level in tag:
                groups[level].append(item)
                break
    
    for item in val_data:
        tag = item.get('dify_tag', '')
        for level in groups:
            if level in tag:
                groups[level].append(item)
                break
    
    print("\n原始分布:")
    for level in ['高', '中', '低']:
        print(f"  {level}风险: {len(groups[level])} ({len(groups[level])/total*100:.1f}%)")
    
    # 按 1000 条比例抽样
    TARGET = 1000
    TARGET_BY_LEVEL = {
        '高': int(round(252 / total * TARGET)),   # ~21
        '中': int(round(6528 / total * TARGET)),   # ~541
        '低': int(round(5276 / total * TARGET)),   # ~438
    }
    
    # 调整使总和为 1000
    diff = TARGET - sum(TARGET_BY_LEVEL.values())
    if diff != 0:
        TARGET_BY_LEVEL['中'] += diff  # 差值放中风险
    
    print(f"\n目标抽样:")
    for level in ['高', '中', '低']:
        print(f"  {level}风险: {TARGET_BY_LEVEL[level]}")
    print(f"  合计: {sum(TARGET_BY_LEVEL.values())}")
    
    # 对每个风险等级进行分层抽样
    sampled = {'高': [], '中': [], '低': []}
    
    for level, items in groups.items():
        target = TARGET_BY_LEVEL[level]
        if len(items) <= target:
            sampled[level] = items[:]
        else:
            sampled[level] = random.sample(items, target)
    
    # 合并抽样结果
    all_sampled = sampled['高'] + sampled['中'] + sampled['低']
    random.shuffle(all_sampled)
    
    # 按训练集/验证集比例分割
    train_ratio = len(train_data) / total  # ~0.333
    train_target = int(round(TARGET * train_ratio))  # ~333
    val_target = TARGET - train_target  # ~667
    
    mini_train = all_sampled[:train_target]
    mini_val = all_sampled[train_target:]
    
    # 创建输出目录
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    
    # 保存
    train_path = os.path.join(OUTPUT_DIR, "train_sharegpt.json")
    val_path = os.path.join(OUTPUT_DIR, "val_sharegpt.json")
    
    with open(train_path, 'w', encoding='utf-8') as f:
        json.dump(mini_train, f, ensure_ascii=False, indent=2)
    
    with open(val_path, 'w', encoding='utf-8') as f:
        json.dump(mini_val, f, ensure_ascii=False, indent=2)
    
    print(f"\n抽样完成!")
    print(f"  训练集: {len(mini_train)} 条 -> {train_path}")
    print(f"  验证集: {len(mini_val)} 条 -> {val_path}")
    
    # 统计抽样后的分布
    from collections import Counter
    train_tags = Counter(item.get('dify_tag', '') for item in mini_train)
    val_tags = Counter(item.get('dify_tag', '') for item in mini_val)
    
    print(f"\n抽样后风险等级分布:")
    for level in ['高', '中', '低']:
        train_count = sum(v for k, v in train_tags.items() if level in k)
        val_count = sum(v for k, v in val_tags.items() if level in k)
        total_count = train_count + val_count
        print(f"  {level}风险: {total_count} (训练{train_count} + 验证{val_count})")

if __name__ == "__main__":
    main()
