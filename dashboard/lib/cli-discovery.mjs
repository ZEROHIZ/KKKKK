/**
 * 本机 AI CLI 自动探测与 DSH Desktop 包装器生成模块。
 * 核心职责：
 * 1. 扫描本机 PATH 中已安装的常用 AI CLI（agy、claude、codex、gemini、opencode、dsh），返回推荐的 Agent 配置参数。
 * 2. 自动检测本机 DSH Desktop 安装路径及其内置的 @deepseek-ai/dsh CLI（app.asar 内）。
 * 3. 提供一键生成与校验 .autoloop/bin/dsh.ps1 包装脚本的能力，使 Agent Autoloop 可直接调用 DSH Desktop 内置 CLI。
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { HOME } from "./hub.mjs";

export const DSH_DESKTOP_EXE = "D:\\DSH1\\DSH Desktop\\DSH Desktop.exe";
export const DSH_DESKTOP_ASAR = "D:\\DSH1\\DSH Desktop\\resources\\app.asar";
export const DSH_DESKTOP_BIN_JS =
  "D:\\DSH1\\DSH Desktop\\resources\\app.asar\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js";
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

export function detectDshDesktop() {
  const exeExists = existsSync(DSH_DESKTOP_EXE);
  const asarExists = existsSync(DSH_DESKTOP_ASAR);
  const wrapperExists = existsSync(DSH_WRAPPER_PATH);
  return {
    detected: exeExists && asarExists,
    exePath: DSH_DESKTOP_EXE,
    asarPath: DSH_DESKTOP_ASAR,
    binJsPath: DSH_DESKTOP_BIN_JS,
    wrapperPath: DSH_WRAPPER_PATH,
    wrapperExists,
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

/**
 * 创建并验证 DSH Desktop PowerShell 包装脚本（.autoloop/bin/dsh.ps1）。
 * host/command.ts 原生支持通过 WindowsPowerShell -File 执行 .ps1，不会触发 cmd 参数转义问题。
 */
export function createDshWrapper() {
  const dshDesktop = detectDshDesktop();
  if (!dshDesktop.detected) {
    return {
      ok: false,
      error: `未在本机检测到 DSH Desktop（期望存在：${DSH_DESKTOP_EXE} 与 resources\\app.asar）`,
      dshDesktop,
    };
  }

  const binDir = dirname(DSH_WRAPPER_PATH);
  mkdirSync(binDir, { recursive: true });

  const psEscape = (str) => str.replaceAll("'", "''");
  const scriptLines = [
    "$env:ELECTRON_RUN_AS_NODE = '1'",
    `& '${psEscape(DSH_DESKTOP_EXE)}' '${psEscape(DSH_DESKTOP_BIN_JS)}' @args`,
    "exit $LASTEXITCODE",
    "",
  ];
  // UTF-8 with BOM，保证 Windows PowerShell 5.1 稳定解析脚本内容
  const content = `\uFEFF${scriptLines.join("\r\n")}`;
  const tmpFile = join(binDir, `.dsh.draft.${Date.now()}.ps1`);

  try {
    writeFileSync(tmpFile, content, "utf8");
    renameSync(tmpFile, DSH_WRAPPER_PATH);
  } finally {
    if (existsSync(tmpFile)) {
      try {
        unlinkSync(tmpFile);
      } catch {
        /* ignore cleanup error */
      }
    }
  }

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
