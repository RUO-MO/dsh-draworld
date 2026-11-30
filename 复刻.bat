@echo off
chcp 65001 >nul
setlocal
if "%~1"=="" (
  echo 把一张或多张图片直接拖到本文件图标上，就会用画界复刻。
  echo 也可以命令行：复刻.bat "D:\某个\参考图.png"
  pause
  exit /b 1
)

:loop
if "%~1"=="" goto done
echo.
echo === 复刻 %~nx1 ===
node "%~dp0tools\replicate.mjs" --ref "%~f1" --out "%~dpn1-复刻.png"
shift
goto loop

:done
echo.
echo 全部完成，按任意键关闭。
pause >nul
