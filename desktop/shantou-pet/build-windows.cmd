@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 请先安装 Node.js 22.12 或更新版本，然后重新双击此文件。
  pause
  exit /b 1
)
call npm ci
if errorlevel 1 goto failed
call npm run build:win
if errorlevel 1 goto failed
echo.
echo 安装版和便携版已生成到 release 文件夹。
start "" "%~dp0release"
pause
exit /b 0
:failed
echo.
echo 构建失败，请保留上面的错误输出。
pause
exit /b 1
