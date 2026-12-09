@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0"
set "AGENT_AUTOLOOP_HOME=%~dp0.autoloop"
set "PATH=%~dp0bin;%PATH%"

call :check_node
if %NODE_MAJOR% GEQ 24 goto :node_ok

echo [Env] 未检测到 Node.js ^>= 24（当前主版本：%NODE_MAJOR%），准备自动安装 Node.js LTS ...
where winget >nul 2>nul
if errorlevel 1 goto :node_manual

winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
  echo [Env] OpenJS.NodeJS.LTS 安装未成功，尝试 OpenJS.NodeJS ...
  winget install --id OpenJS.NodeJS -e --accept-package-agreements --accept-source-agreements
)

for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"`) do set "PATH=%~dp0bin;%%P"
if exist "C:\Program Files\nodejs\node.exe" set "PATH=C:\Program Files\nodejs;%PATH%"

call :check_node
if %NODE_MAJOR% GEQ 24 goto :node_ok

:node_manual
echo [Error] 未能自动完成 Node.js ^>= 24 安装或环境变量尚未生效。
echo 请前往 https://nodejs.org/ 下载安装 Node.js 24 LTS 后，重新打开本脚本。
start "" "https://nodejs.org/"
pause
popd
exit /b 1

:node_ok
where git >nul 2>nul
if errorlevel 1 (
  echo [Env] 提示：本机未检测到 Git，不影响本地看板启动，需要拉取远程仓库时再安装即可。
)

node "%~dp0dashboard\bootstrap.mjs"
set "BOOT_RC=%ERRORLEVEL%"

if "%BOOT_RC%"=="10" (
  start "" "http://127.0.0.1:3360"
  popd
  exit /b 0
)

if not "%BOOT_RC%"=="0" (
  echo [Error] 启动引导失败（退出码：%BOOT_RC%），请查看上方日志信息。
  pause
  popd
  exit /b %BOOT_RC%
)

start "" "http://127.0.0.1:3360"
node "%~dp0dashboard\server.mjs"
popd
pause
exit /b 0

:check_node
set "NODE_MAJOR=0"
where node >nul 2>nul
if errorlevel 1 exit /b 0
for /f "delims=" %%i in ('node -e "console.log(parseInt(process.versions.node,10)||0)" 2^>nul') do set "NODE_MAJOR=%%i"
exit /b 0
