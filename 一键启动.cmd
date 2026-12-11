@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo.
echo   小帮手 · 家庭远程协助
echo   ----------------------------------------
echo   1) 会新开一个窗口跑中继服务，别关它
echo   2) 稍等两秒会自动打开控制页面
echo   3) 手机上的「小帮手」App 填这个窗口里显示的 ws:// 地址
echo.

if not exist "server\server.mjs" (
  echo [错误] 找不到 server\server.mjs，请在 remote-help 目录里运行本文件。
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 没找到 node 命令。请先安装 Node.js 18 以上版本：https://nodejs.org
  pause
  exit /b 1
)

start "小帮手-中继服务（关掉这个窗口就停止服务）" cmd /k "chcp 65001 >nul && node server\server.mjs"
timeout /t 3 /nobreak >nul
start "" http://127.0.0.1:8787
