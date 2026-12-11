#!/usr/bin/env pwsh
# SSH 远程命令执行 - PowerShell 入口
# 用法:
#   .\ssh-exec.ps1 "ls -la /data"                    # 宿主机执行
#   .\ssh-exec.ps1 "docker ps" -Container mindspeed-llm   # 容器内执行
#   .\ssh-exec.ps1 "npu-smi info" -Interactive         # 交互式模式
#   .\ssh-exec.ps1 "long_running_task.sh" -Timeout 1800  # 长任务超时设置

param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Command,

    [Parameter(HelpMessage = "在指定容器内执行")]
    [string]$Container,

    [Parameter(HelpMessage = "交互式模式（分配PTY）")]
    [switch]$Interactive,

    [Parameter(HelpMessage = "超时时间（秒），默认600")]
    [int]$Timeout = 600
)

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$pythonScript = Join-Path $scriptDir "remote_exec.py"

# 使用系统 Python（已预装 paramiko 3.5.1；管理版 Python 无外网无法安装）
$python = "C:\Users\admin\AppData\Local\Programs\Python\Python313\python.exe"

# 构建命令
$pyArgs = @($pythonScript, $Command)

if ($Container) {
    $pyArgs += "-n", $Container
}

if ($Interactive) {
    $pyArgs += "-i"
}

$pyArgs += "-t", $Timeout

# 显示执行的命令（方便调试）
Write-Host ">>> 连接服务器执行: $Command" -ForegroundColor DarkGray
if ($Container) {
    Write-Host ">>> 容器: $Container" -ForegroundColor DarkGray
}

# 执行
& $python @pyArgs
exit $LASTEXITCODE
