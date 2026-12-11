import requests
import json

resp = requests.get('http://127.0.0.1:8007/v1/models', timeout=10)
print('Models:', resp.json())

# Test inference
payload = {
    'model': 'qwen35-2b',
    'messages': [
        {'role': 'system', 'content': 'You are a helpful assistant.'},
        {'role': 'user', 'content': '你好，请简单介绍一下你自己。'}
    ],
    'max_tokens': 128,
    'temperature': 0.1
}
resp = requests.post('http://127.0.0.1:8007/v1/chat/completions', json=payload, timeout=60)
print('Status:', resp.status_code)
if resp.status_code == 200:
    data = resp.json()
    print('Output:', data['choices'][0]['message']['content'][:200])
else:
    print('Error:', resp.text[:500])
