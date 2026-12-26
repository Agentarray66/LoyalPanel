@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo [Loyal] 未找到 Node.js，无法停止控制台。
  pause
  exit /b 1
)
node "%~dp0src\launcher.cjs" stop
if errorlevel 1 (
  echo [Loyal] 停止过程中出现问题，请查看上方提示。
  pause
  exit /b 1
)
timeout /t 2 /nobreak >nul
endlocal
