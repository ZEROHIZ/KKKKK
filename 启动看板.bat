@echo off
chcp 65001 >nul
set "AGENT_AUTOLOOP_HOME=%~dp0.autoloop"
start "" "http://127.0.0.1:3360"
node "%~dp0dashboard\server.mjs"
pause

