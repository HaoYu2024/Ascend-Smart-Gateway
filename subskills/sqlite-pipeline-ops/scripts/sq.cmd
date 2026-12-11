@echo off
rem sq.cmd - safe SQL runner (read-only by default).
rem Usage: sq.cmd "select ..." [--profile local] [--format table|json|csv|md] [--write] [--dry-run]
rem NOTE: keep this file ASCII-only; cmd.exe mis-parses UTF-8 comments under codepage 936.
chcp 65001 >nul
setlocal
set "NODE=%~dp0..\..\..\dist\node-runtime\node.exe"
if defined SMART_GATE_NODE set "NODE=%SMART_GATE_NODE%"
if not exist "%NODE%" set "NODE=node"
"%NODE%" --no-warnings "%~dp0sq.mjs" %*
exit /b %ERRORLEVEL%
