@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0"
set "AGENT_AUTOLOOP_HOME=%~dp0.autoloop"
if not defined DASHBOARD_PORT set "DASHBOARD_PORT=3360"
set "PATH=%~dp0bin;%PATH%"

call :check_node
if %NODE_MAJOR% GEQ 24 goto :node_ok

echo [Env] Node.js ^>= 24 not found (current major: %NODE_MAJOR%). Installing Node.js LTS via winget...
where winget >nul 2>nul
if errorlevel 1 goto :node_manual

winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
  echo [Env] OpenJS.NodeJS.LTS failed, trying OpenJS.NodeJS...
  winget install --id OpenJS.NodeJS -e --accept-package-agreements --accept-source-agreements
)

for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"`) do set "PATH=%~dp0bin;%%P"
if exist "C:\Program Files\nodejs\node.exe" set "PATH=C:\Program Files\nodejs;%PATH%"

call :check_node
if %NODE_MAJOR% GEQ 24 goto :node_ok

:node_manual
echo [Error] Could not auto-install Node.js ^>= 24 or refresh PATH.
echo Please install Node.js 24 LTS from https://nodejs.org/ and run this script again.
if not "%NO_OPEN_BROWSER%"=="1" start "" "https://nodejs.org/"
pause
popd
exit /b 1

:node_ok
where git >nul 2>nul
if errorlevel 1 (
  echo [Env] Notice: Git is not installed. Local dashboard works, remote clone requires Git.
)

node "%~dp0dashboard\bootstrap.mjs"
set "BOOT_RC=%ERRORLEVEL%"

if not "%BOOT_RC%"=="0" goto :boot_fail

if not "%NO_OPEN_BROWSER%"=="1" start "" "http://127.0.0.1:%DASHBOARD_PORT%"
node "%~dp0dashboard\server.mjs"
popd
pause
exit /b 0

:boot_fail
echo [Error] Bootstrap failed - exit code: %BOOT_RC%. Check logs above.
pause
popd
exit /b %BOOT_RC%

:check_node
set "NODE_MAJOR=0"
where node >nul 2>nul
if errorlevel 1 exit /b 0
set "RAW_VER="
for /f "tokens=1 delims=v." %%i in ('node -v 2^>nul') do set "RAW_VER=%%i"
echo(%RAW_VER%| findstr /r "^[0-9][0-9]*$" >nul
if not errorlevel 1 set "NODE_MAJOR=%RAW_VER%"
exit /b 0
