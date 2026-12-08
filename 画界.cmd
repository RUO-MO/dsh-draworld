@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

rem 画界 桌面版 —— 双击即开。
rem 后端是本目录下的 node 进程，窗口是本机 Edge/Chrome 的应用模式（无地址栏）。

where node >nul 2>nul
if errorlevel 1 (
  echo [!] 没有找到 Node.js，请先装 Node 20 或更高版本。
  pause
  exit /b 1
)

start "XianraDraworld" /min node "%~dp0desktop\launch.mjs"
exit /b 0
