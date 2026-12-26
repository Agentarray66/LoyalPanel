@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo [Loyal] 未找到 Node.js，请安装 Node.js 20 或更高版本并加入 PATH。
  pause
  exit /b 1
)
node "%~dp0src\launcher.cjs" open
if errorlevel 1 (
  echo [Loyal] 启动失败，请查看 logs\gateway.log 与 logs\launcher.log。
  pause
  exit /b 1
)
endlocal
