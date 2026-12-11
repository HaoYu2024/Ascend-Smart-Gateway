import paramiko
import os
import time

def load_env(path):
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                k, v = line.split('=', 1)
                os.environ[k] = v

load_env('../.env')

client = paramiko.SSHClient()
client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
client.connect(
    hostname=os.environ['SSH_HOST'],
    port=int(os.environ['SSH_PORT']),
    username=os.environ['SSH_USER'],
    password=os.environ['SSH_PASSWORD'],
    timeout=15,
)

# Kill all vllm processes
stdin, stdout, stderr = client.exec_command(
    'docker exec qwen35-2b-inference pkill -9 -f vllm 2>/dev/null; echo done',
    timeout=10
)
print('Kill:', stdout.read().decode())

# Clear log
stdin, stdout, stderr = client.exec_command(
    'echo > /data/vllm-output/qwen35-2b-nohup.log',
    timeout=5
)

time.sleep(2)

# Start vLLM script
script = '''#!/bin/bash
source /usr/local/Ascend/ascend-toolkit/set_env.sh
export ASCEND_RT_VISIBLE_DEVICES=7
export VLLM_USE_MODELSCOPE=True
export PYTORCH_NPU_ALLOC_CONF=expandable_segments:True

nohup vllm serve ${STUDENT_POOL_DIR}/qwen3.5-2b \\
  --host 0.0.0.0 \\
  --served-model-name qwen35-2b \\
  --port 8007 \\
  --tensor-parallel-size 1 \\
  --max-num-seqs 128 \\
  --max-model-len 32768 \\
  --max-num-batched-tokens 16384 \\
  --trust-remote-code \\
  --gpu-memory-utilization 0.92 \\
  > /data/vllm-output/qwen35-2b-nohup.log 2>&1 &
echo "vLLM PID: $!"
'''

# Upload script via SFTP
sftp = client.open_sftp()
sftp.put(__file__.replace('start_vllm.py', 'start_vllm.sh'), '/tmp/start_vllm.sh')
sftp.close()

# Run in container
stdin, stdout, stderr = client.exec_command(
    'docker cp /tmp/start_vllm.sh qwen35-2b-inference:/tmp/start_vllm.sh && docker exec -it qwen35-2b-inference bash -l -c "bash /tmp/start_vllm.sh"',
    get_pty=True,
    timeout=30
)
print('Start:', stdout.read().decode())
err = stderr.read().decode()
if err:
    print('STDERR:', err)

# Wait for model loading
time.sleep(45)

# Check log
stdin, stdout, stderr = client.exec_command(
    'tail -60 /data/vllm-output/qwen35-2b-nohup.log',
    timeout=15
)
print('=== LOG ===')
print(stdout.read().decode())

# Check port
stdin, stdout, stderr = client.exec_command('ss -tlnp | grep 8007', timeout=10)
print('=== PORT 8007 ===')
print(stdout.read().decode() or '(not listening)')

client.close()
