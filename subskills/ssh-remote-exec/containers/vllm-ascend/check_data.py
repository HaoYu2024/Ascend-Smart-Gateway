import json

with open("/data/zl/processed_risk_data/train_sharegpt.json") as f:
    data = json.load(f)
print("Type:", type(data).__name__, "Len:", len(data))
print(json.dumps(data[0], ensure_ascii=False, indent=2)[:3000])
