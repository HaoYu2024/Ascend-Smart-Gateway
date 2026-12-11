@echo off
rem Smart Gateway launcher (local demo). Uses bundled Node runtime when present.
setlocal
cd /d "%~dp0"

if exist "dist\node-runtime\node.exe" (
  echo [smart-gate] using bundled runtime: dist\node-runtime\node.exe
  "dist\node-runtime\node.exe" --no-warnings src\main.mjs --profile local %*
) else (
  echo [smart-gate] using system node
  node src\main.mjs --profile local %*
)

endlocal
