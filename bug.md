# Bug 档案记录

## 1. Bot 卡片弹窗切换 CLI 引擎时模型下拉框始终显示 Antigravity (`agy`) 模型

- **发现日期**：2026-12-09
- **现象**：在「Bot 卡片工坊」新建或编辑 Bot 卡片时，无论将「CLI 引擎预设」切换为 `DSH Desktop (dsh)`、`Claude Code` 还是 `Codex`，模型下拉框依然显示 `gemini-4-neon` 等 Antigravity 模型列表；点击弹窗内「探测」按钮也始终请求 `agy`。
- **根因**：
  1. 前端 `dashboard/app.js` 使用单一全局状态 `currentProbe` 缓存探测结果，`refreshBotDialogOptions()` 未按当前 `botPreset` 隔离读取。
  2. 切换 `#botPreset` 时 `applyBotPresetUI()` 未清空跨引擎模型/思考深度输入值，也未触发对应引擎的模型探测；弹窗 `#btnDialogProbe` 写死了调用 `probeAgy(true)`。
  3. 后端 `dashboard/lib/probe.mjs` 与 `dashboard/server.mjs` 仅提供了 `/api/probe/agy`，缺少按 CLI 预设（`dsh` / `claude` / `codex` / `gemini` / `opencode` / `command`）分别返回能力与模型列表的接口。
- **根源修复方案**：
  1. 在 `dashboard/lib/probe.mjs` 实现通用 `probeAcpModels(commandArgv)`（按命令独立缓存）与 `probeCliModels({ preset, command })`：明确区分 `dsh`（不支持命令行指定模型与思考深度）、`claude`（读取 `~/.claude/settings.json` 及常用模型）、`codex`（读取 `~/.codex/config.toml` 及常用模型）、`agy`/`gemini`/`opencode`（各自 ACP 握手探测）和 `command`。
  2. 在 `dashboard/server.mjs` 新增 `GET/POST /api/probe/models`。
  3. 在 `dashboard/app.js` 将全局 `currentProbe` 替换为按 preset 隔离的 `probeByPreset = {}`；切换 CLI 时清理跨引擎输入值并自动拉取新 CLI 能力；对不支持命令行传模型的 CLI（如 `dsh`）禁用模型与思考深度输入框，并在保存时过滤不写入非法的 `model`/`effort`。
- **防退化检查点**：切换任意 CLI 预设时，模型下拉列表中绝不允许混入其他 CLI 引擎的模型 ID；`dsh` 预设必须只展示从本机 `DSH_HOME` 探测到的 DSH 模型（无 `agy` 模型），且不泄露任何密钥/token。

## 2. DSH Desktop headless 未绑定用户数据目录 (`DSH_HOME`) 且无法按 Bot 选模型/思考深度（已于 2026-12-09 升级打通）

- **补充日期**：2026-12-09
- **现象与限制**：DSH Desktop 实际数据目录位于 `E:\缓存\dsh-desktop\harness`，而 `.autoloop/bin/dsh.ps1` 未设置 `DSH_HOME`，且 `dsh headless` 本身不提供 `--model` CLI 标志，导致此前禁用了 DSH 模型选择。
- **方案与修复**：
  1. `dashboard/lib/cli-discovery.mjs` 自动探测 `DSH_HOME`（优先 `E:\缓存\dsh-desktop\harness`），并在所有生成的 `.ps1` 脚本中以 UTF-8 BOM (`\uFEFF`) 写入 `$env:DSH_HOME`，解决 Windows PowerShell 5.1 读取中文路径乱码问题。
  2. `dashboard/lib/probe.mjs` 只读扫描 `DSH_HOME` 下的 `profiles/headless/cordis.patch.yml`、`profiles/desktop/cordis.patch.yml`、`channel-pack/state.json`（仅取已启用账号 `provider` 与 `disabledModels`）、`pack.js` 及 `our-free-model/catalog.json`，列出可用 `provider/model` 与 `low/medium/high` 思考深度。
  3. `dashboard/lib/workspace.mjs` 与 `dashboard/lib/meeting-runner.mjs` 为指定了模型或思考深度的 DSH Bot 自动生成 `dsh-patch-<id>.yml` + `dsh-bot-<id>.ps1`（在 `headless` / `--profile headless` 之后自动注入 `--patch` 覆盖 `agent-default-model`），不修改上游 `plugins/dsh/agent.ts`。

## 3. 双击 `启动看板.bat` 在 Windows `cmd.exe` 下直接闪退（未执行到 `bootstrap.mjs`）

- **发现日期**：2026-12-09
- **现象**：直接双击 `启动看板.bat` 时窗口瞬间崩溃退出（退出码 255 / 命令找不到）；而单独直接运行 `node dashboard/bootstrap.mjs` 却能通过。
- **根因**：
  1. **UTF-8 多字节字符导致标签跳转字节偏移错位**：Windows `cmd.exe` 在启用 `chcp 65001` 后解析包含中文 UTF-8 字符的 `.bat` 文件并执行 `call :check_node` / `goto :node_ok` 时，按字节数回跳/记录文件指针偏移出现偏差，直接落到命令行中间，报 `'S' is not recognized`、`'ronmentVariable' is not recognized`、`'de_ok' is not recognized` 等错位错误。
  2. **括号块内含有未转义 `)` 提前闭合 `if (...)`**：`if not "%BOOT_RC%"=="0" (` 块内部的 `echo ... (exit code: %BOOT_RC%).` 包含未转义右括号 `)`，导致 `cmd.exe` 在 `)` 处提前结束 `if` 语句并把后面的 `. Check logs above.` 当作语法错误（`. was unexpected at this time.`，退出码 `255`）。
- **根源修复方案**：
  1. 将 `启动看板.bat` 重写为 **100% 纯 7-bit ASCII（CRLF 行尾）**，保留 `chcp 65001 >nul` 以正确展示 Node.js 输出的中文日志，确保 `.bat` 自身无任何多字节字符干扰 `cmd.exe` 的标签寻址。
  2. 将节点版本提取改为纯 ASCII 的 `for /f "tokens=1 delims=v." %%i in ('node -v 2^>nul')` + `findstr /r "^[0-9][0-9]*$"` 校验；将错误分支改为 `if not "%BOOT_RC%"=="0" goto :boot_fail`，彻底移除 `if (...)` 括号块内的右括号风险。
- **防退化检查点**：以后修改任意 `.bat` 启动脚本时，禁止在脚本本体内写入非 ASCII 字符或括号块内未转义 `()`，修改后必须用真实 `cmd.exe /d /c "启动看板.bat"` 端到端拉起并验证端口冲突释放及控制台 `/api/config/summary` 返回 HTTP `200`。


