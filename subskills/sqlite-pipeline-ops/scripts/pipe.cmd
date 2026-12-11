@echo off
rem pipe.cmd - outbound pipeline ops (status / verify / tail / scaffold).
rem Usage: pipe.cmd status [--profile local] [--base http://127.0.0.1:3333]
rem NOTE: keep this file ASCII-only; cmd.exe mis-parses UTF-8 comments under codepage 936.
chcp 65001 >nul
setlocal
set "NODE=%~dp0..\..\..\dist\node-runtime\node.exe"
if defined SMART_GATE_NODE set "NODE=%SMART_GATE_NODE%"
if not exist "%NODE%" set "NODE=node"
"%NODE%" --no-warnings "%~dp0pipe.mjs" %*
exit /b %ERRORLEVEL%
