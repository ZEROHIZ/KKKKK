/**
 * Bot 级独立网络代理环境变量构建与透明子进程启动器。
 * 核心职责：
 * 1. 提供统一的代理模式校验与环境变量构造（inherit 跟随系统 / direct 清空代理直连 / custom 仅对当前子进程注入指定代理并绕过本地回环）。
 * 2. 可作为透明命令包装器通过 CLI 运行（`node bot-env-runner.mjs --mode <mode> [--url <url>] -- <cmd> [args...]`），
 *    在 Windows 下直接解析 .cmd/.ps1 垫片后以 stdio: inherit 透传启动目标 CLI（保持 ACP JSON-RPC 与多行参数无损）。
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROXY_URL_RE = /^(https?|socks5h?|socks4):\/\/[^\s]+$/i;
export const PROXY_MODES = new Set(["inherit", "direct", "custom"]);

const POWERSHELL = join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
const NO_PROXY_KEYS = ["NO_PROXY", "no_proxy"];

export function normalizeProxyConfig({ proxyMode, proxyUrl } = {}) {
  const modeRaw = String(proxyMode || "inherit").trim().toLowerCase();
  const mode = PROXY_MODES.has(modeRaw) ? modeRaw : "inherit";
  const url = String(proxyUrl || "").trim();
  if (mode === "custom") {
    if (!url || !PROXY_URL_RE.test(url)) {
      throw new Error("代理地址格式无效，请以 http://、https:// 或 socks5:// 开头，例如 http://127.0.0.1:7890");
    }
    return { proxyMode: "custom", proxyUrl: url };
  }
  return { proxyMode: mode, proxyUrl: "" };
}

export function buildProxyEnv(baseEnv = process.env, proxyMode = "inherit", proxyUrl = "") {
  const env = { ...baseEnv };
  const mode = PROXY_MODES.has(String(proxyMode || "inherit").trim().toLowerCase())
    ? String(proxyMode).trim().toLowerCase()
    : "inherit";

  if (mode === "direct") {
    for (const key of PROXY_KEYS) delete env[key];
    for (const key of NO_PROXY_KEYS) env[key] = "*";
    return env;
  }

  if (mode === "custom") {
    const cleanUrl = String(proxyUrl || "").trim();
    if (cleanUrl && PROXY_URL_RE.test(cleanUrl)) {
      for (const key of PROXY_KEYS) env[key] = cleanUrl;
      for (const key of NO_PROXY_KEYS) env[key] = "127.0.0.1,localhost,::1";
    }
    return env;
  }

  return env;
}

function findProgramOnPath(name) {
  if (!name || /[\\/]/.test(name)) return name;
  if (process.platform !== "win32") return name;

  const extensions = [".exe", ".com", ".cmd", ".bat", ".ps1"];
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

  for (const entry of (process.env.PATH || "").split(";")) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const fileName of names) {
      const candidate = join(dir, fileName);
      if (existsSync(candidate)) return candidate;
    }
  }
  return name;
}

function resolveThroughVariable(shim) {
  const run = /^"%\w+%"\s+"%(\w+)%"\s+%\*\s*$/im.exec(shim);
  if (!run) return null;
  return new RegExp(`^SET\\s+"${run[1]}=%~dp0\\\\?([^"\\r\\n]+\\.[cm]?js)"\\s*$`, "im").exec(shim);
}

/** 将 Windows .cmd / .ps1 垫片解析为可直接 spawn 的可执行文件与参数数组。 */
export function resolveCommandArgv(argv) {
  if (!Array.isArray(argv) || !argv.length) return ["", []];
  if (process.platform !== "win32") return [argv[0], argv.slice(1)];

  const program = findProgramOnPath(String(argv[0] || ""));
  if (/\.cmd$/i.test(program) && existsSync(program)) {
    const shim = readFileSync(program, "utf8");
    const entry = /"%(?:dp0%|~dp0)\\?([^"\r\n]+\.(?:[cm]?js|exe))"\s+%\*/i.exec(shim) || resolveThroughVariable(shim);
    if (entry) {
      if (/\.exe$/i.test(entry[1])) {
        return [resolve(dirname(program), entry[1]), argv.slice(1)];
      }
      const adjacentNode = join(dirname(program), "node.exe");
      return [
        existsSync(adjacentNode) ? adjacentNode : process.execPath,
        [resolve(dirname(program), entry[1]), ...argv.slice(1)],
      ];
    }
  }
  if (/\.ps1$/i.test(program)) {
    return [POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", program, ...argv.slice(1)]];
  }
  return [program, argv.slice(1)];
}

function runCli() {
  const argv = process.argv.slice(2);
  let mode = "inherit";
  let url = "";
  let sepIdx = argv.indexOf("--");
  const head = sepIdx >= 0 ? argv.slice(0, sepIdx) : [];
  const targetArgv = sepIdx >= 0 ? argv.slice(sepIdx + 1) : argv;

  for (let i = 0; i < head.length; i++) {
    if (head[i] === "--mode" && i + 1 < head.length) mode = head[++i];
    else if (head[i] === "--url" && i + 1 < head.length) url = head[++i];
  }

  if (!targetArgv.length) {
    process.stderr.write("bot-env-runner: 缺少目标命令参数（需要 -- <cmd> [args...]）\n");
    process.exit(1);
  }

  const [cmd, args] = resolveCommandArgv(targetArgv);
  const env = buildProxyEnv(process.env, mode, url);

  const child = spawn(cmd, args, {
    stdio: "inherit",
    env,
    windowsHide: true,
  });

  const forwardSignal = (sig) => {
    try {
      child.kill(sig);
    } catch {
      /* ignore */
    }
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  child.on("error", (err) => {
    process.stderr.write(`bot-env-runner: 启动命令失败（${err.message}）\n`);
    process.exit(1);
  });

  child.on("exit", (code, sig) => {
    if (sig) process.exit(1);
    process.exit(code ?? 0);
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}

