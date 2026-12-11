@echo off
REM SSH 远程命令执行 - Windows CMD 入口
REM 用法:
REM   ssh-exec.bat "ls -la /data"                    (宿主机)
REM   ssh-exec.bat "docker ps" -n mindspeed-llm       (容器内)
REM   ssh-exec.bat "npu-smi info" -i                  (交互式)
REM   ssh-exec.bat "long_task.sh" -t 1800             (超时设置)

setlocal

set PYTHON=C:\Users\admin\AppData\Local\Programs\Python\Python313\python.exe
set SCRIPT_DIR=%~dp0
if not exist "%PYTHON%" (
    echo [ERROR] 找不到 Python: %PYTHON%
    exit /b 1
)

REM Parse arguments
set COMMAND=
set CONTAINER=
set INTERACTIVE=
set TIMEOUT=600

:parse_args
if "%~1"=="" goto end_parse
if "%~1"=="-n" (
    set CONTAINER=%~2
    shift & shift
    goto parse_args
)
if "%~1"=="-i" (
    set INTERACTIVE=1
    shift
    goto parse_args
)
if "%~1"=="-t" (
    set TIMEOUT=%~2
    shift & shift
    goto parse_args
)
REM First non-flag argument is the command
if not defined COMMAND (
    set COMMAND=%~1
    shift
    goto parse_args
)
shift
goto parse_args

:end_parse

if not defined COMMAND (
    echo 用法: ssh-exec.bat "命令" [-n 容器名] [-i] [-t 超时秒数]
    exit /b 1
)

REM Build Python arguments
set PYARGS="%SCRIPT_DIR%\remote_exec.py"
set PYARGS=%PYARGS% %COMMAND%

if defined CONTAINER (
    set PYARGS=%PYARGS% -n %CONTAINER%
)

if defined INTERACTIVE (
    set PYARGS=%PYARGS% -i
)

set PYARGS=%PYARGS% -t %TIMEOUT%

echo >>> 连接服务器执行: %COMMAND%
if defined CONTAINER echo >>> 容器: %CONTAINER%

%PYTHON% %PYARGS%
exit /b %ERRORLEVEL%
