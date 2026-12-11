#!/usr/bin/env python3
"""
SSH 远程命令执行引擎
用法:
  python remote_exec.py "ls -la"                    # 在宿主机执行
  python remote_exec.py -c "npu-smi info"           # 在宿主机执行
  python remote_exec.py -c "docker ps" -n mindspeed-llm   # 在容器内执行
  python remote_exec.py -c "npu-smi info" -i        # 交互式模式（带PTY）
"""
import sys
import os
import time
import shlex
import socket
import argparse
import paramiko

SKILL_DIR = os.path.dirname(os.path.abspath(__file__))

def load_env(env_path):
    """加载 .env 文件到 os.environ"""
    if not os.path.exists(env_path):
        return
    with open(env_path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                k, v = line.split('=', 1)
                os.environ.setdefault(k, v)

# 加载SSH凭据
load_env(os.path.join(SKILL_DIR, '.env'))

def ssh_execute(command, container_name=None, interactive=False, timeout=600):
    """通过SSH执行远程命令"""
    host = os.environ.get('SSH_HOST', '')
    port = int(os.environ.get('SSH_PORT', '22'))
    user = os.environ.get('SSH_USER', 'root')
    password = os.environ.get('SSH_PASSWORD', '')

    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())

    try:
        client.connect(
            hostname=host,
            port=port,
            username=user,
            password=password,
            timeout=15,
            allow_agent=False,
            look_for_keys=False,
        )

        if interactive:
            # 交互式模式：分配PTY，适合top/npu-smi等
            chan = client.get_transport().open_session()
            chan.get_pty(width=160)
            chan.exec_command(command)

            # 实时读取输出
            while True:
                if chan.exit_status_ready():
                    # 打印剩余输出
                    while chan.recv_ready():
                        try:
                            data = chan.recv(4096)
                            if data:
                                if isinstance(data, bytes):
                                    sys.stdout.buffer.write(data)
                                    sys.stdout.buffer.flush()
                                else:
                                    sys.stdout.write(data)
                                    sys.stdout.flush()
                            else:
                                break
                        except socket.error:
                            break
                    break
                else:
                    if chan.recv_ready():
                        try:
                            data = chan.recv(4096)
                            if data:
                                if isinstance(data, bytes):
                                    sys.stdout.buffer.write(data)
                                    sys.stdout.buffer.flush()
                                else:
                                    sys.stdout.write(data)
                                    sys.stdout.flush()
                        except socket.error:
                            break
                    time.sleep(0.1)

            return chan.recv_exit_status()

        else:
            # 构建远程命令
            if container_name:
                # 容器内：直接用 docker exec，不嵌套 bash -c
                full_cmd = "docker exec {} bash -c {}".format(
                    container_name,
                    shlex.quote(command)
                )
            else:
                # 宿主机：先加载昇腾环境再执行
                full_cmd = ("bash -c '\n"
                            "    source /usr/local/Ascend/cann/tools/set_env.sh 2>/dev/null || true\n"
                            "    source /usr/local/Ascend/driver/tools/set_env.sh 2>/dev/null || true\n"
                            "    " + command + "\n"
                            "'")

            stdin, stdout, stderr = client.exec_command(full_cmd, timeout=timeout)

            exit_code = stdout.channel.recv_exit_status()

            # 输出 stdout
            out = stdout.read()
            if out:
                try:
                    sys.stdout.write(out.decode('utf-8', errors='replace'))
                except Exception:
                    sys.stdout.buffer.write(out)

            # 输出 stderr
            err = stderr.read()
            if err:
                try:
                    sys.stderr.write(err.decode('utf-8', errors='replace'))
                except Exception:
                    sys.stderr.buffer.write(err)

            return exit_code

    except Exception as e:
        print(f"SSH 错误: {e}", file=sys.stderr)
        return 1
    finally:
        client.close()

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='SSH 远程命令执行')
    parser.add_argument('command', help='要执行的命令')
    parser.add_argument('-n', '--container', help='在指定容器内执行', default=None)
    parser.add_argument('-i', '--interactive', action='store_true', help='交互式模式（分配PTY）')
    parser.add_argument('-t', '--timeout', type=int, default=600, help='超时时间（秒），默认600')

    args = parser.parse_args()

    rc = ssh_execute(args.command, args.container, args.interactive, args.timeout)
    sys.exit(rc)
