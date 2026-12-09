/**
 * 新环境一键检测、初始化与看板启动引导模块。
 * 核心职责：
 * 1. 自动补齐进程 PATH（内置 bin 目录与当前 Node 可执行文件目录），确保跨机器可直接调用 node 与 agent-autoloop。
 * 2. 检测本地 .autoloop/config.json 是否存在；若为全新环境，自动创建 DSH Desktop 包装器（如已安装），执行 agent-autoloop init --no-service，注册所有探测到的本机 AI CLI（agy/claude/codex/gemini/opencode/dsh），设置 worker.capacity >= 4，并引导编译 workspace.json。
 * 3. 在联网允许时尽力自动安装飞书官方 CLI（@larksuite/cli，仅当本机缺失且未设置 SKIP_AUTO_INSTALL=1 时触发，失败仅警告不阻塞启动）。
 * 4. 启动前执行端口冲突检查与清理：中台健康则复用，若中台端口（默认 3350）被僵死或冲突进程占用则先释放再启动；每次启动看板前自动释放被占用的看板端口（默认 3360），避免意外关闭后端口残留导致无法打开。
 */

import { spawnSync } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createDshWrapper,
  detectDshDesktop,
  discoverClis,
  findOnPath,
} from "./lib/cli-discovery.mjs";
import {
  BIN_TS,
  CONFIG_FILE,
  HOME,
  PID_FILE,
  REPO_ROOT,
  RULES_FILE,
  getHubPort,
  loadConfig,
  loadRulesObj,
  saveConfigAtomic,
  startHub,
  validateAndSaveRules,
} from "./lib/hub.mjs";
import { findListeningPids, freePort, isPortBindable } from "./lib/ports.mjs";
import { compileAndApplyWorkspace, loadOrBootstrapWorkspace } from "./lib/workspace.mjs";

const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT || 3360);
const INIT_ONLY = process.argv.includes("--init-only");

function ensureEnvPath() {
  const sep = process.platform === "win32" ? ";" : ":";
  const extras = [join(REPO_ROOT, "bin"), dirname(process.execPath)];
  const current = String(process.env.PATH || "")
    .split(sep)
    .filter(Boolean);
  const next = [...extras.filter((p) => p && !current.includes(p)), ...current];
  process.env.PATH = next.join(sep);
}

function buildAgentSpec(cli, workerName) {
  const base = {
    worker: workerName,
    use: cli.use,
    name: cli.name,
    access: "edit",
  };
  if (cli.use === "acp" && Array.isArray(cli.command) && cli.command.length) {
    base.command = [...cli.command];
  } else if (cli.use === "dsh" && cli.program) {
    base.program = cli.program;
  }
  return base;
}

function pickPrimaryCliId(installedClis) {
  const priority = ["agy", "claude", "codex", "dsh", "gemini", "opencode"];
  for (const id of priority) {
    if (installedClis.some((c) => c.id === id)) return id;
  }
  return installedClis[0]?.id || "agent";
}

function ensureDshWrapperIfAvailable() {
  const dshDesktop = detectDshDesktop();
  if (dshDesktop.detected && !dshDesktop.wrapperExists) {
    console.log(`[Bootstrap] 检测到 DSH Desktop（${dshDesktop.exePath}），正在生成 .autoloop/bin/dsh.ps1 ...`);
    const res = createDshWrapper();
    if (res.ok) {
      console.log("[Bootstrap] DSH CLI 包装器创建并校验成功。");
    } else {
      console.warn(`[Bootstrap] DSH CLI 包装器生成未通过：${res.error}`);
    }
  }
}

function initFreshEnvironment() {
  console.log(`[Bootstrap] 检测到新环境（${HOME}），开始自动初始化...`);

  ensureDshWrapperIfAvailable();

  const scan = discoverClis();
  const installedClis = (scan.clis || []).filter((c) => c.installed);
  console.log(
    `[Bootstrap] 本机已安装 AI CLI：${
      installedClis.length ? installedClis.map((c) => `${c.id} (${c.name})`).join("、") : "暂未检测到"
    }`,
  );

  const initArgs = ["--disable-warning=ExperimentalWarning", BIN_TS, "init", "--no-service"];
  if (installedClis.some((c) => c.id === "claude")) {
    initArgs.push("--agent", "claude");
  } else if (installedClis.some((c) => c.id === "codex")) {
    initArgs.push("--agent", "codex");
  } else {
    initArgs.push("--command", "node -p 1 {prompt}");
  }

  const initRes = spawnSync(process.execPath, initArgs, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, AGENT_AUTOLOOP_HOME: HOME },
  });
  if (initRes.status !== 0) {
    const errText = (initRes.stderr || initRes.stdout || "agent-autoloop init 执行失败").trim();
    throw new Error(errText);
  }

  const cfg = loadConfig();
  if (cfg) {
    const curCap = Number(cfg.worker?.capacity || 0);
    if (!Number.isInteger(curCap) || curCap < 4) {
      cfg.worker = { ...(cfg.worker || {}), capacity: 4 };
      saveConfigAtomic(cfg);
    }
  }

  if (installedClis.length > 0 && existsSync(RULES_FILE)) {
    const rulesObj = loadRulesObj();
    const firstExistingWorker = Object.values(rulesObj.agents || {}).find((a) => a?.worker)?.worker;
    const workerName = cfg?.worker?.name || firstExistingWorker || "this-machine";
    const agents = {};
    for (const cli of installedClis) {
      agents[cli.id] = buildAgentSpec(cli, workerName);
    }
    const primaryId = pickPrimaryCliId(installedClis);
    const updatedRules = (Array.isArray(rulesObj.rules) ? rulesObj.rules : []).map((rule) => ({
      ...rule,
      to: agents[rule.to] ? rule.to : primaryId,
    }));
    const saved = validateAndSaveRules({
      ...rulesObj,
      agents,
      rules: updatedRules,
    });
    if (!saved.ok) {
      throw new Error(`初始化 rules.json 校验失败：${saved.error}`);
    }
  } else {
    console.warn(
      "[Bootstrap] 提示：未检测到 agy / claude / codex / gemini / opencode / dsh，已保留占位演示 Agent；进入看板后可在「Bot 卡片工坊」添加或切换实际 CLI。",
    );
  }

  loadOrBootstrapWorkspace();
  const compiled = compileAndApplyWorkspace();
  if (!compiled.ok) {
    console.warn(`[Bootstrap] 初始工作区编译提示：${compiled.error}`);
  } else {
    console.log("[Bootstrap] 新环境初始化与工作区编译完成。");
  }
}

function ensureLarkCliInstalled() {
  if (process.env.SKIP_AUTO_INSTALL === "1") return;
  if (findOnPath("lark-cli")) return;

  const npmBin = findOnPath("npm") || (process.platform === "win32" ? "npm.cmd" : "npm");
  console.log("[Bootstrap] 未检测到飞书官方 CLI（lark-cli），尝试自动安装 @larksuite/cli ...");
  const installRes = spawnSync(npmBin, ["install", "-g", "@larksuite/cli"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    shell: process.platform === "win32",
  });
  if (installRes.status === 0 && findOnPath("lark-cli")) {
    console.log("[Bootstrap] 飞书 CLI（lark-cli）安装完成。");
  } else {
    const detail = (installRes.stderr || installRes.stdout || installRes.error?.message || "安装退出码非 0")
      .trim()
      .split(/\r?\n/)
      .slice(-3)
      .join(" | ");
    console.warn(`[Bootstrap] 警告：自动安装 @larksuite/cli 未成功（不影响本地看板使用）：${detail}`);
  }
}

async function isHubHealthy(hubUrl) {
  try {
    const resp = await fetch(`${String(hubUrl || "").replace(/\/$/, "")}/healthz`, {
      signal: AbortSignal.timeout(2000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function ensureHubReadyWithConflictCheck() {
  const cfg = loadConfig();
  if (!cfg) {
    return { ok: false, error: `找不到配置文件：${CONFIG_FILE}` };
  }
  const hubPort = getHubPort(cfg);
  const hubUrl = String(cfg.url || `http://127.0.0.1:${hubPort}`).replace(/\/$/, "");

  if (await isHubHealthy(hubUrl)) {
    return { ok: true, alreadyRunning: true, url: hubUrl };
  }

  const pids = findListeningPids(hubPort);
  const bindable = await isPortBindable(hubPort);
  if (pids.length > 0 || !bindable) {
    console.warn(`[Port] 检测到中台端口 ${hubPort} 被无响应或冲突进程占用，正在关闭旧进程并释放端口...`);
    const freeRes = await freePort(hubPort, { label: "中台 Hub" });
    if (!freeRes.ok) {
      return { ok: false, error: freeRes.error };
    }
    if (existsSync(PID_FILE)) {
      try {
        unlinkSync(PID_FILE);
      } catch {
        /* ignore stale pid cleanup */
      }
    }
  }

  return await startHub();
}

async function ensureDashboardPortFree(port) {
  const pids = findListeningPids(port);
  const bindable = await isPortBindable(port);
  if (!pids.length && bindable) {
    return { ok: true, freed: false };
  }
  console.warn(`[Port] 检测到看板端口 ${port} 被占用，正在关闭旧进程并释放端口...`);
  return await freePort(port, { label: "看板控制台" });
}

async function main() {
  ensureEnvPath();

  if (!existsSync(CONFIG_FILE)) {
    initFreshEnvironment();
  } else {
    ensureDshWrapperIfAvailable();
  }

  ensureLarkCliInstalled();

  if (INIT_ONLY) {
    console.log("[Bootstrap] --init-only 完成。");
    return;
  }

  const hubRes = await ensureHubReadyWithConflictCheck();
  if (!hubRes.ok) {
    console.error(`[Hub] 启动失败：${hubRes.error || "未知错误"}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[Hub] Ready: ${hubRes.url || hubRes.message || "ok"}`);

  const dashRes = await ensureDashboardPortFree(DASHBOARD_PORT);
  if (!dashRes.ok) {
    console.error(`[Dashboard] ${dashRes.error || `看板端口 ${DASHBOARD_PORT} 释放失败`}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (err) {
  console.error(`[Bootstrap] 初始化异常：${err?.message || err}`);
  process.exitCode = 1;
}
