@echo off
chcp 65001 >nul
pushd "%~dp0"
set "AGENT_AUTOLOOP_HOME=%~dp0.autoloop"
node --input-type=module -e "import { startHub } from './dashboard/lib/hub.mjs'; const r = await startHub(); console.log(r.ok ? '[Hub] Ready: ' + (r.url || '') : '[Hub] Warning: ' + r.error);"
start "" "http://127.0.0.1:3360"
node "%~dp0dashboard\server.mjs"
popd
pause
