/**
 * 本机 AI CLI 自动探测与 DSH Desktop / 代理环境包装器生成模块。
 * 核心职责：
 * 1. 扫描本机 PATH 中已安装的常用 AI CLI（agy、claude、codex、gemini、opencode、dsh），返回推荐的 Agent 配置参数。
 * 2. 自动检测本机 DSH Desktop 安装路径与数据目录（DSH_HOME，如 E:\缓存\dsh-desktop\harness）、扫描桌面端已安装的插件清单。
 * 3. 提供一键生成与校验 .autoloop/bin/dsh.ps1 通用包装脚本，以及按 Bot 生成 --patch 模型/思考深度覆盖脚本、按需插件隔离 profile 与独立网络代理包装器（dsh-bot-<id>.ps1 / env-bot-<id>.ps1）。
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeProxyConfig } from "./bot-env-runner.mjs";
import { HOME } from "./hub.mjs";

export const BOT_ENV_RUNNER_PATH = join(dirname(fileURLToPath(import.meta.url)), "bot-env-runner.mjs");

export const DEFAULT_DSH_DESKTOP_EXE = "D:\\DSH1\\DSH Desktop\\DSH Desktop.exe";

export function resolveDshDesktopPaths() {
  const candidates = [
    process.env.DSH_DESKTOP_EXE,
    DEFAULT_DSH_DESKTOP_EXE,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "dsh-desktop", "DSH Desktop.exe") : "",
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "DSH Desktop", "DSH Desktop.exe") : "",
    "C:\\Program Files\\DSH Desktop\\DSH Desktop.exe",
    "C:\\Program Files (x86)\\DSH Desktop\\DSH Desktop.exe",
    "D:\\DSH Desktop\\DSH Desktop.exe",
  ].filter(Boolean);

  let chosenExe = candidates.find((p) => existsSync(p)) || DEFAULT_DSH_DESKTOP_EXE;
  const installDir = dirname(chosenExe);
  const asarPath = join(installDir, "resources", "app.asar");
  const binJsPath = join(asarPath, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  return {
    exePath: chosenExe,
    asarPath,
    binJsPath,
  };
}

const INITIAL_DSH_PATHS = resolveDshDesktopPaths();
export const DSH_DESKTOP_EXE = INITIAL_DSH_PATHS.exePath;
export const DSH_DESKTOP_ASAR = INITIAL_DSH_PATHS.asarPath;
export const DSH_DESKTOP_BIN_JS = INITIAL_DSH_PATHS.binJsPath;
export const DSH_WRAPPER_PATH = join(HOME, "bin", "dsh.ps1");

const POWERSHELL = join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

const CLI_SPECS = [
  {
    id: "agy",
    bin: "agy",
    name: "Antigravity CLI",
    use: "acp",
    command: ["agy", "acp"],
    desc: "Antigravity 官方 ACP 协议接入（支持多模型与思考深度）",
  },
  {
    id: "claude",
    bin: "claude",
    name: "Claude Code",
    use: "claude",
    desc: "Anthropic Claude Code CLI",
  },
  {
    id: "codex",
    bin: "codex",
    name: "OpenAI Codex",
    use: "codex",
    desc: "OpenAI Codex CLI",
  },
  {
    id: "gemini",
    bin: "gemini",
    name: "Gemini CLI",
    use: "acp",
    command: ["gemini", "--acp"],
    desc: "Google Gemini CLI（ACP 模式）",
  },
  {
    id: "opencode",
    bin: "opencode",
    name: "OpenCode",
    use: "acp",
    command: ["opencode", "acp"],
    desc: "OpenCode CLI（ACP 模式）",
  },
  {
    id: "dsh",
    bin: "dsh",
    name: "DeepSeek Harness (dsh)",
    use: "dsh",
    desc: "DeepSeek Harness CLI（支持 DSH Desktop 内置版）",
  },
];

/** 按平台 PATH（及 Windows PATHEXT）顺序查找可执行文件，避免 where.exe 的控制台编码问题。 */
export function findOnPath(name, extensions = [".exe", ".com", ".cmd", ".bat", ".ps1"]) {
  if (!name || /[\\/]/.test(name)) return null;
  const pathEnv = process.env.PATH || "";
  if (process.platform !== "win32") {
    for (const entry of pathEnv.split(":")) {
      const folder = entry.trim();
      if (!folder) continue;
      const candidate = join(folder, name);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  const listed = (process.env.PATHEXT || "").toLowerCase().split(";").filter(Boolean);
  const order = [
    ...listed.filter((ext) => extensions.includes(ext)),
    ...extensions.filter((ext) => !listed.includes(ext)),
  ];
  const ext = extname(name).toLowerCase();
  const names = [
    ...(extensions.includes(ext) ? [name] : []),
    ...order.map((suffix) => `${name}${suffix}`),
  ];

  for (const entry of pathEnv.split(";")) {
    const folder = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!folder) continue;
    for (const fileName of names) {
      const candidate = join(folder, fileName);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** 自动探测本机 DSH Desktop 数据目录（DSH_HOME）。 */
export function detectDshHome() {
  const candidates = [
    process.env.DSH_HOME,
    "E:\\缓存\\dsh-desktop\\harness",
    process.env.APPDATA ? join(process.env.APPDATA, "dsh-desktop", "harness") : "",
    join(homedir(), ".dsh"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return null;
}

export function detectDshDesktop() {
  const { exePath, asarPath, binJsPath } = resolveDshDesktopPaths();
  const exeExists = existsSync(exePath);
  const asarExists = existsSync(asarPath);
  const wrapperExists = existsSync(DSH_WRAPPER_PATH);
  const dshHome = detectDshHome();
  return {
    detected: exeExists && asarExists,
    exePath,
    asarPath,
    binJsPath,
    wrapperPath: DSH_WRAPPER_PATH,
    wrapperExists,
    dshHome,
  };
}

export function discoverClis() {
  const dshDesktop = detectDshDesktop();
  const clis = CLI_SPECS.map((spec) => {
    const foundPath = findOnPath(spec.bin);
    if (foundPath) {
      return {
        id: spec.id,
        name: spec.name,
        use: spec.use,
        ...(spec.command ? { command: spec.command } : {}),
        installed: true,
        path: foundPath,
        source: "path",
        desc: spec.desc,
      };
    }
    if (spec.id === "dsh" && dshDesktop.wrapperExists) {
      return {
        id: spec.id,
        name: spec.name,
        use: spec.use,
        program: dshDesktop.wrapperPath,
        installed: true,
        path: dshDesktop.wrapperPath,
        source: "dsh-wrapper",
        desc: spec.desc,
      };
    }
    return {
      id: spec.id,
      name: spec.name,
      use: spec.use,
      ...(spec.command ? { command: spec.command } : {}),
      installed: false,
      path: null,
      source: null,
      desc: spec.desc,
    };
  });

  return {
    ok: true,
    clis,
    dshDesktop,
    wrapperExists: dshDesktop.wrapperExists,
    scannedAt: new Date().toISOString(),
  };
}

function writeTextAtomicBom(filePath, text) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpFile = join(dir, `.draft.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`);
  try {
    writeFileSync(tmpFile, text, "utf8");
    renameSync(tmpFile, filePath);
  } finally {
    if (existsSync(tmpFile)) {
      try {
        unlinkSync(tmpFile);
      } catch {
        /* ignore cleanup error */
      }
    }
  }
}

const psEscape = (str) => String(str).replaceAll("'", "''");

/**
 * 创建并验证 DSH Desktop PowerShell 包装脚本（.autoloop/bin/dsh.ps1）。
 * host/command.ts 原生支持通过 WindowsPowerShell -File 执行 .ps1，不会触发 cmd 参数转义问题。
 */
export function createDshWrapper() {
  const dshDesktop = detectDshDesktop();
  if (!dshDesktop.detected) {
    return {
      ok: false,
      error: `未在本机检测到 DSH Desktop（已扫描常用安装目录及 DSH_DESKTOP_EXE，期望存在 DSH Desktop.exe 与 resources\\app.asar）`,
      dshDesktop,
    };
  }

  const dshHome = dshDesktop.dshHome;
  const scriptLines = [
    "$env:ELECTRON_RUN_AS_NODE = '1'",
    ...(dshHome ? [`if (-not $env:DSH_HOME) { $env:DSH_HOME = '${psEscape(dshHome)}' }`] : []),
    `& '${psEscape(dshDesktop.exePath)}' '${psEscape(dshDesktop.binJsPath)}' @args`,
    "exit $LASTEXITCODE",
    "",
  ];
  // UTF-8 with BOM，保证 Windows PowerShell 5.1 稳定解析含中文路径的脚本内容
  writeTextAtomicBom(DSH_WRAPPER_PATH, `\uFEFF${scriptLines.join("\r\n")}`);

  try {
    const stdout = execFileSync(
      POWERSHELL,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", DSH_WRAPPER_PATH, "headless", "--help"],
      {
        encoding: "utf8",
        timeout: 20_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const hasApprovalPolicy = stdout.includes("--approval-policy");
    if (!hasApprovalPolicy) {
      return {
        ok: false,
        wrapperPath: DSH_WRAPPER_PATH,
        verified: false,
        error: "已生成 dsh.ps1，但 headless --help 输出未包含 --approval-policy（DSH 版本可能过旧）",
        outputPreview: stdout.slice(0, 600),
      };
    }
    return {
      ok: true,
      wrapperPath: DSH_WRAPPER_PATH,
      verified: true,
      dshDesktop: detectDshDesktop(),
      message: "已生成并验证 DSH Desktop CLI 包装器（支持 headless --approval-policy）",
      outputPreview: stdout.slice(0, 600),
    };
  } catch (err) {
    const detail = (err?.stderr || err?.stdout || err?.message || "未知错误").toString().trim();
    return {
      ok: false,
      wrapperPath: DSH_WRAPPER_PATH,
      verified: false,
      error: `执行 dsh.ps1 headless --help 校验失败：${detail.slice(0, 400)}`,
    };
  }
}

export function dshBotWrapperPaths(botId) {
  const binDir = join(HOME, "bin");
  return {
    wrapperPath: join(binDir, `dsh-bot-${botId}.ps1`),
    patchPath: join(binDir, `dsh-patch-${botId}.yml`),
  };
}

const BUILTIN_DESKTOP_BUNDLES = new Set([
  "@deepseek-ai/dsh-base",
  "@deepseek-ai/dsh-web-app",
  "@deepseek-ai/dsh-headless",
  "@deepseek-ai/dsh-experimental-auto-review",
  "dsh-our-free-model",
]);

const DSH_PLUGIN_META = {
  "dsh-mnemon": { title: "记忆系统 (Mnemon)", desc: "三层持久记忆检索与写回", category: "recommended" },
  "dsh-agent-persona": { title: "工作区人设", desc: "复用你在 DSH 配置的人设角色", category: "recommended" },
  "dsh-thinking-language": { title: "思考语言规范", desc: "统一模型思考过程的输出语言", category: "recommended" },
  "cc-safety-net": { title: "安全防御网", desc: "拦截危险终端命令与密钥泄露", category: "recommended" },
  "@wufeng0105/dsh-enhance": { title: "系统提示词增强", desc: "附加自定义持久化提示规则", category: "recommended" },
  "dsh-context": { title: "上下文洞察", desc: "上下文使用监测与管理策略", category: "recommended" },
  "dsh-cost-meter": { title: "费用统计器", desc: "统计每次运行的 Token 与成本", category: "recommended" },
  "@michengai/dsh-skills-manager": { title: "技能管理器", desc: "扩展工作区 Agent Skills 解析", category: "recommended" },
  "dsh-rewind-plugin": { title: "状态快照回退", desc: "自动记录工作区文件变更快照", category: "recommended" },
  "@nanmicoder/dsh-agent-teams": { title: "DSH Agent 团队", desc: "DSH 原生子团队协同插件", category: "recommended" },
  "dsh-plugin-rea": { title: "REA 工具链", desc: "集成逆向/分析外部运行环境", category: "recommended" },
};

/** 列出本机 DSH Desktop 已安装的桌面扩展插件（过滤内置核心包）。 */
export function listDshDesktopPlugins() {
  const dshHome = detectDshHome();
  if (!dshHome) return { ok: true, dshHome: null, plugins: [] };
  const pkgFile = join(dshHome, "profiles", "desktop", "package.json");
  if (!existsSync(pkgFile)) return { ok: true, dshHome, plugins: [] };

  try {
    const manifest = JSON.parse(readFileSync(pkgFile, "utf8"));
    const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [];
    const nmDir = join(dshHome, "profiles", "desktop", "node_modules");
    const overrides = manifest?.pnpm?.overrides && typeof manifest.pnpm.overrides === "object" ? manifest.pnpm.overrides : {};

    const plugins = [];
    for (const pkgName of bundles) {
      if (typeof pkgName !== "string" || BUILTIN_DESKTOP_BUNDLES.has(pkgName)) continue;
      let pkgDir = join(nmDir, ...pkgName.split("/"));
      if (!existsSync(join(pkgDir, "package.json")) && typeof overrides[pkgName] === "string" && overrides[pkgName].startsWith("link:")) {
        pkgDir = overrides[pkgName].slice(5);
      }
      const metaFile = join(pkgDir, "package.json");
      if (!existsSync(metaFile)) continue;
      try {
        const meta = JSON.parse(readFileSync(metaFile, "utf8"));
        const known = DSH_PLUGIN_META[pkgName];
        const category = known ? "recommended" : "desktop-ui";
        plugins.push({
          id: pkgName,
          title: known?.title || pkgName,
          version: meta.version || "",
          desc: known?.desc || String(meta.description || "").trim().slice(0, 80) || "DSH Desktop 扩展插件",
          category,
          hasClientUi: Boolean(meta.dsh?.client),
        });
      } catch {
        /* ignore malformed plugin manifest */
      }
    }

    plugins.sort((a, b) => {
      if (a.category !== b.category) return a.category === "recommended" ? -1 : 1;
      const ai = Object.keys(DSH_PLUGIN_META).indexOf(a.id);
      const bi = Object.keys(DSH_PLUGIN_META).indexOf(b.id);
      if (ai >= 0 && bi >= 0) return ai - bi;
      if (ai >= 0) return -1;
      if (bi >= 0) return 1;
      return a.id.localeCompare(b.id);
    });

    return { ok: true, dshHome, plugins };
  } catch (err) {
    return { ok: false, dshHome, plugins: [], error: err.message };
  }
}

function stripYamlScalarSimple(raw) {
  const s = String(raw || "").replace(/\s+#.*$/, "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/** 仅从桌面版 cordis.patch.yml 提取被选中的插件配置区块（跳过 insert/MCP 等敏感项与禁用项）。 */
function extractDesktopPluginConfigBlocks(desktopPatchFile, selectedPlugins) {
  if (!existsSync(desktopPatchFile) || !selectedPlugins.length) return [];
  const selected = new Set(selectedPlugins);
  const lines = readFileSync(desktopPatchFile, "utf8").split(/\r?\n/);

  const rawBlocks = [];
  let current = null;
  for (const line of lines) {
    if (/^-\s+/.test(line)) {
      if (current) rawBlocks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) rawBlocks.push(current);

  const matchedBlocks = [];
  for (const blockLines of rawBlocks) {
    while (blockLines.length > 1) {
      const last = blockLines[blockLines.length - 1].trim();
      if (!last || last.startsWith("#")) blockLines.pop();
      else break;
    }
    const head = blockLines[0].trim();
    if (/^-\s+insert\b/.test(head)) continue;
    const blockText = blockLines.join("\n");
    if (/^\s*disabled:\s*true\b/m.test(blockText)) continue;
    const nameMatch = /^\s*name:\s*(.+)$/m.exec(blockText);
    if (!nameMatch) continue;
    const pkgName = stripYamlScalarSimple(nameMatch[1]);
    if (selected.has(pkgName)) {
      matchedBlocks.push(blockText);
    }
  }
  return matchedBlocks;
}

/** 安全删除按需 profile 目录：必须先 unlink node_modules junction，绝不递归删除联接目标。 */
function safeRemoveAutoloopProfile(dshHome, botId) {
  if (!dshHome || !botId || !/^[a-z0-9][a-z0-9-]*$/i.test(botId)) return;
  const profileDir = join(dshHome, "profiles", `autoloop-${botId}`);
  if (!existsSync(profileDir)) return;

  const nmPath = join(profileDir, "node_modules");
  let nmStat = null;
  try {
    nmStat = lstatSync(nmPath);
  } catch {
    nmStat = null;
  }
  if (nmStat) {
    if (nmStat.isSymbolicLink()) {
      unlinkSync(nmPath);
    } else {
      // 安全起见：若不是符号链接/联接，拒绝递归删除，避免意外损毁文件
      return;
    }
  }

  let stillExists = false;
  try {
    lstatSync(nmPath);
    stillExists = true;
  } catch {
    stillExists = false;
  }
  if (!stillExists) {
    rmSync(profileDir, { recursive: true, force: true });
  }
}

function psProxyEnvLines(proxyMode, proxyUrl) {
  const { proxyMode: mode, proxyUrl: url } = normalizeProxyConfig({ proxyMode, proxyUrl });
  if (mode === "direct") {
    return [
      "Remove-Item Env:HTTP_PROXY,Env:HTTPS_PROXY,Env:ALL_PROXY,Env:http_proxy,Env:https_proxy,Env:all_proxy -ErrorAction SilentlyContinue",
      "$env:NO_PROXY = '*'",
      "$env:no_proxy = '*'",
    ];
  }
  if (mode === "custom" && url) {
    const escaped = psEscape(url);
    return [
      `$env:HTTP_PROXY = '${escaped}'`,
      `$env:HTTPS_PROXY = '${escaped}'`,
      `$env:ALL_PROXY = '${escaped}'`,
      `$env:http_proxy = '${escaped}'`,
      `$env:https_proxy = '${escaped}'`,
      `$env:all_proxy = '${escaped}'`,
      "$env:NO_PROXY = '127.0.0.1,localhost,::1'",
      "$env:no_proxy = '127.0.0.1,localhost,::1'",
    ];
  }
  return [];
}

/** 按 Bot 生成 DSH 按需插件 profile、--patch 模型覆盖文件、独立网络代理配置与专用 PowerShell 包装脚本。 */
export function ensureDshBotWrapper({ botId, model, effort, plugins, proxyMode, proxyUrl, baseProgram } = {}) {
  const { wrapperPath, patchPath } = dshBotWrapperPaths(botId);
  const rawModel = String(model || "").trim();
  const rawEffort = String(effort || "").trim();
  const cleanPlugins = [
    ...new Set(
      (Array.isArray(plugins) ? plugins : [])
        .map((s) => String(s || "").trim())
        .filter((s) => s && !BUILTIN_DESKTOP_BUNDLES.has(s)),
    ),
  ];

  const dshHome = detectDshHome();
  let profileName = "headless";

  if (cleanPlugins.length > 0 && dshHome) {
    const desktopNm = join(dshHome, "profiles", "desktop", "node_modules");
    if (existsSync(desktopNm)) {
      const profileDir = join(dshHome, "profiles", `autoloop-${botId}`);
      mkdirSync(profileDir, { recursive: true });

      const manifest = {
        name: `dsh-profile-autoloop-${botId}`,
        private: true,
        dependencies: {},
        dsh: {
          profile: {
            bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "dsh-our-free-model", ...cleanPlugins],
          },
        },
      };
      writeTextAtomicBom(join(profileDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

      const profileNm = join(profileDir, "node_modules");
      let nmExists = false;
      try {
        lstatSync(profileNm);
        nmExists = true;
      } catch {
        nmExists = false;
      }
      if (!nmExists) {
        symlinkSync(desktopNm, profileNm, "junction");
      }

      const headlessPatchFile = join(dshHome, "profiles", "headless", "cordis.patch.yml");
      const basePatch = existsSync(headlessPatchFile) ? readFileSync(headlessPatchFile, "utf8").trimEnd() : "";
      const pluginBlocks = extractDesktopPluginConfigBlocks(
        join(dshHome, "profiles", "desktop", "cordis.patch.yml"),
        cleanPlugins,
      );
      const mergedPatch = [basePatch, ...pluginBlocks].filter(Boolean).join("\n\n");
      writeTextAtomicBom(join(profileDir, "cordis.patch.yml"), mergedPatch ? `${mergedPatch}\n` : "[]\n");

      profileName = `autoloop-${botId}`;
    }
  } else {
    safeRemoveAutoloopProfile(dshHome, botId);
  }

  const hasModelPatch = Boolean(rawModel || rawEffort);
  if (hasModelPatch) {
    let provider = "";
    let modelId = rawModel;
    const slashIdx = rawModel.indexOf("/");
    if (slashIdx > 0 && slashIdx < rawModel.length - 1) {
      provider = rawModel.slice(0, slashIdx).trim();
      modelId = rawModel.slice(slashIdx + 1).trim();
    }

    const patchLines = [
      "- id: agent-default-model",
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      "  config:",
    ];
    if (provider) patchLines.push(`    provider: ${JSON.stringify(provider)}`);
    if (modelId) patchLines.push(`    model: ${JSON.stringify(modelId)}`);
    if (rawEffort) patchLines.push(`    reasoningEffort: ${JSON.stringify(rawEffort)}`);
    patchLines.push("");
    writeTextAtomicBom(patchPath, patchLines.join("\n"));
  } else if (existsSync(patchPath)) {
    try {
      unlinkSync(patchPath);
    } catch {
      /* ignore cleanup error */
    }
  }

  const dshDesktopPaths = resolveDshDesktopPaths();
  const baseProg = String(baseProgram || "").trim();
  const usesDesktop =
    !baseProg ||
    resolve(baseProg).toLowerCase() === resolve(DSH_WRAPPER_PATH).toLowerCase() ||
    /[/\\]dsh-bot-[^/\\]+\.ps1$/i.test(baseProg);
  const invokeTarget = usesDesktop
    ? `& '${psEscape(dshDesktopPaths.exePath)}' '${psEscape(dshDesktopPaths.binJsPath)}'`
    : `& '${psEscape(baseProg)}'`;

  const patchArgsExpr = hasModelPatch ? " '--patch' $patch" : "";
  const scriptLines = [
    "$env:ELECTRON_RUN_AS_NODE = '1'",
    ...psProxyEnvLines(proxyMode, proxyUrl),
    ...(dshHome ? [`if (-not $env:DSH_HOME) { $env:DSH_HOME = '${psEscape(dshHome)}' }`] : []),
    `$profileName = '${psEscape(profileName)}'`,
    ...(hasModelPatch ? [`$patch = '${psEscape(patchPath)}'`] : []),
    "if ($args.Count -gt 0 -and $args[0] -eq 'headless') {",
    "  $rest = @()",
    "  if ($args.Count -gt 1) { $rest = $args[1..($args.Count - 1)] }",
    `  ${invokeTarget} '--profile' $profileName${patchArgsExpr} @rest`,
    "} elseif ($args.Count -gt 1 -and $args[0] -eq '--profile') {",
    "  $rest = @()",
    "  if ($args.Count -gt 2) { $rest = $args[2..($args.Count - 1)] }",
    `  ${invokeTarget} '--profile' $profileName${patchArgsExpr} @rest`,
    "} else {",
    `  ${invokeTarget} @args`,
    "}",
    "exit $LASTEXITCODE",
    "",
  ];
  // UTF-8 with BOM，保证 Windows PowerShell 5.1 稳定解析含中文路径的脚本内容
  writeTextAtomicBom(wrapperPath, `\uFEFF${scriptLines.join("\r\n")}`);
  return { wrapperPath, patchPath: hasModelPatch ? patchPath : null, profileName };
}

/** 清理已移除或恢复默认配置的 DSH Bot 专用包装器与按需 profile。 */
export function removeDshBotWrapper(botId) {
  const { wrapperPath, patchPath } = dshBotWrapperPaths(botId);
  for (const file of [wrapperPath, patchPath]) {
    if (existsSync(file)) {
      try {
        unlinkSync(file);
      } catch {
        /* ignore cleanup error */
      }
    }
  }
  safeRemoveAutoloopProfile(detectDshHome(), botId);
}

export function genericEnvWrapperPath(botId) {
  return join(HOME, "bin", `env-bot-${botId}.ps1`);
}

/** 为 claude / codex 等走 program 字段的 CLI 生成带独立网络代理的透明启动包装脚本。 */
export function ensureGenericEnvBotWrapper({ botId, defaultBin, baseProgram, proxyMode, proxyUrl } = {}) {
  const wrapperPath = genericEnvWrapperPath(botId);
  const { proxyMode: mode, proxyUrl: url } = normalizeProxyConfig({ proxyMode, proxyUrl });
  const rawBase = String(baseProgram || "").trim();
  const targetProgram =
    rawBase && !/[/\\]env-bot-[^/\\]+\.ps1$/i.test(rawBase) ? rawBase : String(defaultBin || "").trim();

  const runnerArgs = ["'--mode'", `'${psEscape(mode)}'`];
  if (mode === "custom" && url) {
    runnerArgs.push("'--url'", `'${psEscape(url)}'`);
  }
  runnerArgs.push("'--'", `'${psEscape(targetProgram)}'`);

  const scriptLines = [
    `& '${psEscape(process.execPath)}' '${psEscape(BOT_ENV_RUNNER_PATH)}' ${runnerArgs.join(" ")} @args`,
    "exit $LASTEXITCODE",
    "",
  ];
  writeTextAtomicBom(wrapperPath, `\uFEFF${scriptLines.join("\r\n")}`);
  return { wrapperPath };
}

/** 清理通用 CLI 代理包装脚本。 */
export function removeGenericEnvBotWrapper(botId) {
  const wrapperPath = genericEnvWrapperPath(botId);
  if (existsSync(wrapperPath)) {
    try {
      unlinkSync(wrapperPath);
    } catch {
      /* ignore cleanup error */
    }
  }
}
