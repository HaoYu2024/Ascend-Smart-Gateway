@echo off
rem schema.cmd - dump SQLite schema (local file or remote server).
rem Prefers the Node runtime bundled with the project (v22.14, has node:sqlite).
rem Usage: schema.cmd [--profile local] [--db <file>] [--find <regex>] [--format md|json|ddl|names]
rem NOTE: keep this file ASCII-only; cmd.exe mis-parses UTF-8 comments under codepage 936.
chcp 65001 >nul
setlocal
set "NODE=%~dp0..\..\..\dist\node-runtime\node.exe"
if defined SMART_GATE_NODE set "NODE=%SMART_GATE_NODE%"
if not exist "%NODE%" set "NODE=node"
"%NODE%" --no-warnings "%~dp0schema.mjs" %*
exit /b %ERRORLEVEL%
