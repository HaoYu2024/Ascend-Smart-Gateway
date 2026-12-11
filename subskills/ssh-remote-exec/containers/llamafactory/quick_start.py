#!/usr/bin/env python3
"""
LLaMA-Factory 快速启动脚本
用法: python quick_start.py [start|stop|restart|status|webui|exec|set-npu]

引用环境变量：
- 优先读取本目录下 .env 文件（如果存在）
- 否则读取 varified_pipeline/.env（如果存在）
- 最后使用硬编码默认值
"""
import paramiko
import sys
import time
import os

# SSH 配置（可通过 .env 覆盖）
SSH_CONFIG = {
    'SSH_HOST': '',
    'SSH_PORT': 22,
    'SSH_USER': 'root',
    'SSH_PASSWORD': '',
}

# 加载 .env 文件
def load_env(env_path):
    """加载 .env 文件到环境变量"""
    if os.path.exists(env_path):
        with open(env_path, 'r') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                key, value = line.split('=', 1)
                os.environ[key.strip()] = value.strip()

# 尝试加载 .env 文件
_CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))
_PARENT_DIR = os.path.dirname(_CURRENT_DIR)
_ENV_PATHS = [
    os.path.join(_CURRENT_DIR, '.env'),
    os.path.join(_PARENT_DIR, 'varified_pipeline', '.env'),
    os.path.join(os.path.expanduser('~/.workbuddy/skills/ssh-remote-exec/containers/varified_pipeline'), '.env'),
]
for _p in _ENV_PATHS:
    load_env(_p)
    if os.path.exists(_p):
        break

SSH_HOST = os.environ.get('SSH_HOST', SSH_CONFIG['SSH_HOST'])
SSH_PORT = int(os.environ.get('SSH_PORT', SSH_CONFIG['SSH_PORT']))
SSH_USER = os.environ.get('SSH_USER', SSH_CONFIG['SSH_USER'])
SSH_PASSWORD = os.environ.get('SSH_PASSWORD', SSH_CONFIG['SSH_PASSWORD'])

CONTAINER = 'llamafactory-distill'
IMAGE = 'quay.io/ascend/llamafactory:latest-910b-ubuntu-offline'
WEBUI_PORT = 7860

# NPU 硬件配置（昇腾 910B3，每卡 64GB HBM）
NPU_MODEL = os.environ.get('NPU_MODEL', 'Ascend 910B3')
NPU_HBM_PER_CARD = os.environ.get('NPU_HBM_PER_CARD', '64GB')

# 默认 NPU 卡（宿主机 8 卡 0-7，默认使用 5,6 两张卡）
DEFAULT_NPU_DEVICES = [5, 6]

# Docker 资源配置（OOM 防护）
CONTAINER_SHM_SIZE = os.environ.get('CONTAINER_SHM_SIZE', '128g')  # 共享内存，防止 OOM
PYTORCH_NPU_ALLOC_CONF = os.environ.get('PYTORCH_NPU_ALLOC_CONF', 'expandable_segments:True')


def ssh_connect():
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(
        hostname=SSH_HOST, port=SSH_PORT,
        username=SSH_USER, password=SSH_PASSWORD,
        timeout=15, allow_agent=False, look_for_keys=False,
    )
    return client


def run_cmd(client, cmd, timeout=30):
    stdin, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    return stdout.read().decode().strip(), stderr.read().decode().strip()


def check_container_exists(client):
    """检查容器是否存在"""
    out, _ = run_cmd(client, f'docker ps -aq --filter name={CONTAINER}')
    return bool(out)


def check_container_running(client):
    """检查容器是否运行"""
    out, _ = run_cmd(client, f'docker ps -q --filter name={CONTAINER} --filter status=running')
    return bool(out)


def build_docker_run_cmd(npus=None):
    """构建 docker run 命令。

    2026-11-17 修正：改用 --privileged（NPU 容器标准配置）。
    旧写法用 `-v /dev/davinciN` 挂载设备节点（正确机制是 `--device`）且不加 --privileged，
    cgroup 设备白名单不够 CANN 驱动使用，容器内 CANN 无法枚举 NPU 设备（device_count=0），
    下游 vLLM 会报 `Error in inspecting model architecture` / `get_arch returned NULL`（假"不认架构"）。
    --privileged 下容器可见全部宿主机卡，选卡用容器内 ASCEND_RT_VISIBLE_DEVICES（set-npu 命令）。
    """
    if npus is None:
        npus = DEFAULT_NPU_DEVICES

    npu_str = ','.join(str(n) for n in npus)

    volume_mounts = ''' -v /usr/local/Ascend/driver/version.info:/usr/local/Ascend/driver/version.info
  -v /usr/local/Ascend/driver/tools/hccn_tool:/usr/local/Ascend/driver/tools/hccn_tool
  -v /usr/local/bin/npu-smi:/usr/local/bin/npu-smi
  -v ${DATA_ROOT}:/data/dataset_sample  # 引用 varified_pipeline/.env 中的 DATA_ROOT
  -v /usr/local/Ascend/driver/lib64:/usr/local/Ascend/driver/lib64
  -v /etc/ascend_install.info:/etc/ascend_install.info
  -v /usr/local/dcmi:/usr/local/dcmi
  -v /workspace:/workspace
  -v /data/ckpt:/data/ckpt
  -v /etc/hccn.conf:/etc/hccn.conf'''

    # --privileged 必须（CANN 设备枚举）；--shm-size=128g 防止训练 OOM
    cmd = f'''docker run -d \\
  --name {CONTAINER} \\
  --network host \\
  --privileged \\
  -e ASCEND_RT_VISIBLE_DEVICES={npu_str} \\
  --shm-size={CONTAINER_SHM_SIZE} \\
  {volume_mounts} \\
  {IMAGE} \\
  /bin/bash -c "source /usr/local/Ascend/ascend-toolkit/set_env.sh && source /usr/local/Ascend/cann-9.1.0/share/info/ascendnpu-ir/bin/set_env.sh && source /usr/local/Ascend/nnal/atb/set_env.sh --cxx_abi=$$ATB_CXX_ABI:-1 && export PYTORCH_NPU_ALLOC_CONF={PYTORCH_NPU_ALLOC_CONF} && exec $$$$@\\"" -- sleep infinity'''
    return cmd


def create_container(client, npus=None):
    """创建新容器，支持指定 NPU 卡"""
    if npus is None:
        npus = DEFAULT_NPU_DEVICES

    print(f'📦 容器不存在，正在从镜像创建 (NPU 卡: {npus})...')
    cmd = build_docker_run_cmd(npus)
    out, err = run_cmd(client, cmd, timeout=60)
    if err and 'error' in err.lower():
        print(f'❌ 创建失败: {err[:500]}')
        return False
    print(f'✅ 容器已创建，挂载 NPU 卡: {npus}')
    return True


def start_container(client, npus=None):
    """启动容器"""
    if check_container_running(client):
        print('ℹ️  容器已在运行')
        return True

    if not check_container_exists(client):
        return create_container(client, npus)

    print('🚀 启动容器...')
    out, err = run_cmd(client, f'docker start {CONTAINER}')
    if out:
        print(f'✅ 容器已启动: {out}')
        return True
    else:
        print(f'❌ 启动失败: {err}')
        return False


def stop_container(client):
    """停止容器"""
    if not check_container_running(client):
        print('ℹ️  容器未在运行')
        return True

    print('🛑 停止容器...')
    out, err = run_cmd(client, f'docker stop {CONTAINER}')
    if out:
        print(f'✅ 容器已停止')
        return True
    else:
        print(f'❌ 停止失败: {err}')
        return False


def status(client):
    """查看状态"""
    print(f'\n{"="*60}')
    print(f'  LLaMA-Factory 容器状态: {CONTAINER}')
    print(f'{"="*60}')
    print(f'  NPU 硬件: {NPU_MODEL} (每卡 {NPU_HBM_PER_CARD} HBM)')
    print(f'  共享内存: {CONTAINER_SHM_SIZE}')
    print(f'  PyTorch NPU Alloc: {PYTORCH_NPU_ALLOC_CONF}')
    print(f'  Web UI 端口: {WEBUI_PORT}')

    exists, _ = run_cmd(client, f'docker ps -aq --filter name={CONTAINER}')
    if not exists:
        print('❌ 容器不存在')
        return

    running = check_container_running(client)
    print(f'  状态: {"✅ 运行中" if running else "⏸️  已停止"}')
    print(f'  镜像: {IMAGE}')
    print(f'  Web UI 端口: {WEBUI_PORT}')

    if running:
        # 检查 Web UI
        out, _ = run_cmd(client, f'curl -s -o /dev/null -w "%{{http_code}}" http://127.0.0.1:{WEBUI_PORT} 2>/dev/null || echo "000"')
        webui_status = '✅ 在线' if out == '200' else '❌ 离线'
        print(f'  Web UI: {webui_status}')
        print(f'  访问地址: http://{SSH_HOST}:{WEBUI_PORT}')

        # 查看进程
        procs, _ = run_cmd(client, f'docker exec {CONTAINER} ps aux | grep python | grep -v grep | wc -l')
        print(f'  Python 进程: {procs}')

        # 查看 NPU 设备
        npus, _ = run_cmd(client, f'docker exec {CONTAINER} ls /dev/davinci* 2>/dev/null | grep -oE "davinci[0-9]+" | sort')
        if npus:
            npu_list = [n.replace('davinci', '') for n in npus.split('\n')]
            print(f'  NPU 设备: {npu_list}')

    print(f'{"="*60}\n')


def exec_in_container(client, cmd):
    """在容器中执行命令"""
    print(f'⚡ 执行: {cmd}')
    out, err = run_cmd(client, f'docker exec {CONTAINER} bash -l -c "{cmd}"')
    if out:
        print(out[:2000])
    if err:
        print(f'错误: {err[:1000]}')


def set_npu_devices(client, npus):
    """
    设置容器内可用的 NPU 卡
    通过修改 .bashrc 中的环境变量控制
    """
    if not check_container_running(client):
        print('❌ 容器未运行')
        return False

    npu_str = ','.join(str(n) for n in npus)
    print(f'🔧 设置可用 NPU 卡: {npus}')

    # 创建 Python 脚本修改 .bashrc
    fix_script = f'''#!/usr/bin/env python3
import re

with open('/root/.bashrc', 'r') as f:
    content = f.read()

# 替换 NPU 设备配置
content = re.sub(
    r'export ASCEND_VISIBLE_DEVICES=.*',
    f'export ASCEND_VISIBLE_DEVICES={npu_str}',
    content
)
content = re.sub(
    r'export NPU_VISIBLE_DEVICES=.*',
    f'export NPU_VISIBLE_DEVICES={npu_str}',
    content
)
content = re.sub(
    r'export ASCEND_RT_VISIBLE_DEVICES=.*',
    f'export ASCEND_RT_VISIBLE_DEVICES={npu_str}',
    content
)

# 添加 PyTorch NPU 内存分配器配置（OOM 防护）
if 'PYTORCH_NPU_ALLOC_CONF=' not in content:
    content += f'\\nexport PYTORCH_NPU_ALLOC_CONF={PYTORCH_NPU_ALLOC_CONF}\\n'

with open('/root/.bashrc', 'w') as f:
    f.write(content)

print('OK')
'''

    # 上传到宿主机
    import tempfile
    with tempfile.NamedTemporaryFile(mode='w', suffix='.py', delete=False) as f:
        f.write(fix_script)
        tmp_path = f.name

    sftp = client.open_sftp()
    sftp.put(tmp_path, '/tmp/set_npu.py')
    sftp.close()

    # docker cp 到容器
    run_cmd(client, f'docker cp /tmp/set_npu.py {CONTAINER}:/tmp/set_npu.py')

    # 执行
    out, err = run_cmd(client, f'docker exec {CONTAINER} python3 /tmp/set_npu.py')
    if out == 'OK':
        print(f'✅ .bashrc 已更新')
    else:
        print(f'❌ 更新失败: {err}')
        return False

    # 验证
    verify_cmd = 'bash -l -c "env | grep ASCEND_VISIBLE"'
    out, _ = run_cmd(client, f'docker exec {CONTAINER} {verify_cmd}')
    print(f'✅ 验证: {out}')
    return True


def start_webui(client, env_npus=None):
    """启动 Web UI"""
    if not check_container_running(client):
        print('❌ 容器未运行，请先 start')
        return False

    print('🌐 启动 Web UI...')
    # 先杀掉旧的 webui 进程
    run_cmd(client, f'docker exec {CONTAINER} bash -c "pkill -f \\\\\"python.*webui\\\\\" || true"')
    time.sleep(1)

    # 后台启动，带 NPU 环境变量
    env_prefix = ''
    if env_npus:
        npu_str = ','.join(str(n) for n in env_npus)
        env_prefix = f'ASCEND_VISIBLE_DEVICES={npu_str} NPU_VISIBLE_DEVICES={npu_str} '

    # 添加 OOM 防护环境变量
    env_prefix += f'PYTORCH_NPU_ALLOC_CONF={PYTORCH_NPU_ALLOC_CONF} '

    out, _ = run_cmd(client,
        f'docker exec {CONTAINER} bash -l -c "{env_prefix}nohup python /app/src/webui.py > /tmp/webui.log 2>&1 & echo $!"')

    if out:
        print(f'  Web UI PID: {out}')

    # 等待启动 (最多 45 秒)
    print('  等待启动...')
    for i in range(45):
        time.sleep(1)
        out, _ = run_cmd(client, f'curl -s -o /dev/null -w "%{{http_code}}" http://127.0.0.1:{WEBUI_PORT} 2>/dev/null || echo "000"')
        if out == '200':
            break
        if i % 10 == 9:  # 每 10 秒打印一次进度
            print(f'    ... 已等待 {i+1} 秒')

    if out == '200':
        print(f'✅ Web UI 已启动!')
        print(f'   访问: http://{SSH_HOST}:{WEBUI_PORT}')
        return True
    else:
        print(f'⚠️  Web UI 响应异常 (HTTP {out})')
        print(f'   日志: docker exec {CONTAINER} cat /tmp/webui.log')
        return False


def restart_webui(client):
    """重启 Web UI"""
    print('🔄 重启 Web UI...')
    run_cmd(client, f'docker exec {CONTAINER} bash -c "pkill -f \\\\\"python.*webui\\\\\" || true"')
    time.sleep(2)
    return start_webui(client)


def main():
    if len(sys.argv) < 2:
        print('用法: python quick_start.py [start|stop|restart|status|webui|exec|set-npu]')
        print('')
        print('命令:')
        print('  start [--npus 6,7]     启动容器 (指定 NPU 卡，默认 6,7)')
        print('  stop                  停止容器')
        print('  restart [--npus 6,7]   重启容器')
        print('  status                查看状态')
        print('  webui                 启动 Web UI')
        print('  webui-restart         重启 Web UI')
        print('  exec <command>         在容器中执行命令')
        print('  set-npu <6,7>          设置可用 NPU 卡')
        sys.exit(1)

    action = sys.argv[1]
    npus = None

    # 解析 --npus 参数
    if len(sys.argv) >= 3 and sys.argv[2] == '--npus':
        npus = [int(x.strip()) for x in sys.argv[3].split(',')]

    # 解析 set-npu 命令的参数
    if action == 'set-npu' and len(sys.argv) >= 3:
        npus = [int(x.strip()) for x in sys.argv[2].split(',')]

    try:
        client = ssh_connect()
        print(f'✅ 已连接到 {SSH_HOST}')

        if action == 'start':
            start_container(client, npus)
        elif action == 'stop':
            stop_container(client)
        elif action == 'restart':
            stop_container(client)
            time.sleep(2)
            start_container(client, npus)
        elif action == 'status':
            status(client)
        elif action == 'webui':
            start_webui(client, npus)
        elif action == 'webui-restart':
            restart_webui(client)
        elif action == 'exec':
            if len(sys.argv) < 3:
                print('❌ 请提供要执行的命令')
                sys.exit(1)
            exec_in_container(client, sys.argv[2])
        elif action == 'set-npu':
            if not npus:
                print(f'❌ 请指定 NPU 卡，如: python quick_start.py set-npu 6,7')
                sys.exit(1)
            set_npu_devices(client, npus)
        else:
            print(f'未知命令: {action}')

    except Exception as e:
        print(f'❌ 错误: {e}')
        sys.exit(1)
    finally:
        client.close()


if __name__ == '__main__':
    main()
