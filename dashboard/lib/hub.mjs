/**
 * Agent Autoloop 看板中台交互与配置管理模块。
 * 核心职责：
 * 1. 读写与原子保存 config.json / rules.json / decisions.md / secrets.env（保存 rules.json 前调用 agent-autoloop check 校验）。
 * 2. 代理中台 HTTP 接口（/v1/state、/v1/stream、/v1/events、/v1/tell 等），对外提供脱敏配置摘要（绝不向浏览器泄露明文密钥）。
 * 3. 管理中台进程生命周期（启动、停止、重启、读日志与端口冲突兜底清理）、飞书通道绑定与双向连通测试、Bot/画布任务派发、事件源与授权记忆管理。
 */

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, parsePortFromUrlOrListen } from "./ports.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const BIN_TS = join(REPO_ROOT, "bin", "agent-autoloop.ts");
export const HOME = resolve(process.env.AGENT_AUTOLOOP_HOME || join(REPO_ROOT, ".autoloop"));
export const CONFIG_FILE = join(HOME, "config.json");
export const RULES_FILE = join(HOME, "rules.json");
export const PID_FILE = join(HOME, "up.pid");
export const LOG_FILE = join(HOME, "logs", "up.log");
export const DECISIONS_FILE = join(HOME, "decisions.md");
export const SECRETS_FILE = join(HOME, "secrets.env");
export const HUB_DB_FILE = join(HOME, "hub.db");
export const MEETINGS_DIR = join(HOME, "meetings");
export const DEFAULT_ASK_FIRST = [
  "删数据",
  "停服",
  "花钱",
  "对外发消息",
  "改产品方向",
  "新建或轮换密钥",
  "修改权限",
];

const ID_RE = /^[a-z][a-z0-9-]*$/;
const EVENT_TYPE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function writeTextAtomic(filePath, text) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpFile = join(dir, `.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`);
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

export function loadConfig() {
  if (!existsSync(CONFIG_FILE)) return null;
  return JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
}

export function saveConfigAtomic(cfg) {
  mkdirSync(HOME, { recursive: true });
  const tmpFile = join(HOME, `.config.draft.${Date.now()}.json`);
  try {
    writeFileSync(tmpFile, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    renameSync(tmpFile, CONFIG_FILE);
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

export function getConfigSummary() {
  const cfg = loadConfig();
  if (!cfg) return { configured: false, homeDir: HOME };
  const channels = {};
  for (const [name, ch] of Object.entries(cfg.channels || {})) {
    channels[name] = {
      hasKey: Boolean(ch?.key),
      user: ch?.user || null,
      platform: ch?.platform || null,
    };
  }
  return {
    configured: true,
    url: cfg.url,
    homeDir: HOME,
    worker: {
      name: cfg.worker?.name || "this-machine",
      capacity: cfg.worker?.capacity ?? 2,
    },
    channels,
  };
}

export function updateWorkerCapacity(capacity) {
  const num = Number(capacity);
  if (!Number.isInteger(num) || num < 1 || num > 20) {
    return { ok: false, error: "并发数必须是 1 到 20 之间的整数" };
  }
  const cfg = loadConfig();
  if (!cfg || !cfg.worker) {
    return { ok: false, error: `找不到配置或 worker 配置：${CONFIG_FILE}` };
  }
  cfg.worker.capacity = num;
  saveConfigAtomic(cfg);
  markHubRestartRequired("全局并发数 (worker.capacity)");
  return { ok: true, capacity: num, message: "全局并发数已保存，重启中台后生效" };
}

export function loadRulesRaw() {
  if (!existsSync(RULES_FILE)) return "{}";
  return readFileSync(RULES_FILE, "utf8");
}

export function loadRulesObj() {
  return JSON.parse(loadRulesRaw());
}

export function validateAndSaveRules(rawOrObj) {
  let parsed;
  if (typeof rawOrObj === "string") {
    try {
      parsed = JSON.parse(rawOrObj);
    } catch (err) {
      return { ok: false, error: `JSON 语法错误：${err.message}` };
    }
  } else {
    parsed = rawOrObj;
  }
  const formatted = `${JSON.stringify(parsed, null, 2)}\n`;
  mkdirSync(HOME, { recursive: true });
  const tmpFile = join(HOME, `.rules.draft.${Date.now()}.json`);
  try {
    writeFileSync(tmpFile, formatted, "utf8");
    const res = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", BIN_TS, "check", tmpFile],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, AGENT_AUTOLOOP_HOME: HOME },
      },
    );
    if (res.status !== 0) {
      const msg = (res.stderr || res.stdout || "规则校验未通过").trim();
      return { ok: false, error: msg };
    }
    renameSync(tmpFile, RULES_FILE);
    return { ok: true, rules: parsed, message: "规则已校验并保存，中台将在数秒内热加载" };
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

export async function hubFetch(path, options = {}, keyType = "owner") {
  const cfg = loadConfig();
  if (!cfg) return { ok: false, status: 500, data: { error: `找不到配置文件：${CONFIG_FILE}` } };
  const token = keyType === "source" ? cfg.source?.key : cfg.owner;
  if (!token) return { ok: false, status: 500, data: { error: `config.json 缺少 ${keyType} 密钥` } };
  const url = `${cfg.url.replace(/\/$/, "")}${path}`;
  try {
    const resp = await fetch(url, {
      ...options,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...(options.headers || {}),
      },
    });
    const text = await resp.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    return { ok: resp.ok, status: resp.status, data };
  } catch (err) {
    return {
      ok: false,
      status: 503,
      offline: true,
      data: { error: `连不上中台（${cfg.url}）：${err.message}` },
    };
  }
}

export async function proxyStream(req, res, after) {
  const cfg = loadConfig();
  if (!cfg?.owner) {
    res.writeHead(500);
    res.end();
    return;
  }
  const ac = new AbortController();
  req.on("close", () => ac.abort());
  const url = `${cfg.url.replace(/\/$/, "")}/v1/stream?after=${encodeURIComponent(after)}`;
  try {
    const upstream = await fetch(url, {
      headers: { authorization: `Bearer ${cfg.owner}` },
      signal: ac.signal,
    });
    if (!upstream.ok || !upstream.body) {
      res.writeHead(upstream.status || 502);
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  } catch {
    if (!res.headersSent) res.writeHead(503);
    res.end();
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPidFile() {
  if (!existsSync(PID_FILE)) return null;
  const raw = readFileSync(PID_FILE, "utf8").trim();
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

const restartTracker = {
  reasons: [],
  since: null,
  recordedHubPid: null,
};

export function markHubRestartRequired(reason) {
  const pid = readPidFile();
  if (!pid || !isPidAlive(pid)) return;
  if (restartTracker.recordedHubPid && restartTracker.recordedHubPid !== pid) {
    restartTracker.reasons = [];
    restartTracker.since = null;
  }
  restartTracker.recordedHubPid = pid;
  if (!restartTracker.since) restartTracker.since = new Date().toISOString();
  if (reason && !restartTracker.reasons.includes(reason)) {
    restartTracker.reasons.push(reason);
  }
}

export function clearHubRestartRequired() {
  restartTracker.reasons = [];
  restartTracker.since = null;
  restartTracker.recordedHubPid = null;
}

export function getRestartRequiredStatus() {
  if (!restartTracker.reasons.length) return { needed: false, reasons: [] };
  const pid = readPidFile();
  if (!pid || !isPidAlive(pid) || (restartTracker.recordedHubPid && pid !== restartTracker.recordedHubPid)) {
    clearHubRestartRequired();
    return { needed: false, reasons: [] };
  }
  return {
    needed: true,
    reasons: [...restartTracker.reasons],
    since: restartTracker.since,
  };
}

export function getHubPort(cfg = loadConfig()) {
  const listenPort = parsePortFromUrlOrListen(cfg?.hub?.listen, 0);
  if (listenPort > 0) return listenPort;
  return parsePortFromUrlOrListen(cfg?.url, 3350);
}

export async function startHub() {
  const cfg = loadConfig();
  if (!cfg) return { ok: false, error: `找不到配置文件：${CONFIG_FILE}` };
  const probe = await hubFetch("/healthz");
  if (probe.ok) return { ok: true, alreadyRunning: true, url: cfg.url };

  mkdirSync(dirname(LOG_FILE), { recursive: true });
  const logFd = openSync(LOG_FILE, "a");
  try {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", BIN_TS, "up"],
      {
        cwd: REPO_ROOT,
        detached: true,
        stdio: ["ignore", logFd, logFd],
        windowsHide: true,
        env: { ...process.env, AGENT_AUTOLOOP_HOME: HOME },
      },
    );
    child.unref();
  } finally {
    closeSync(logFd);
  }

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await sleep(300);
    const check = await hubFetch("/healthz");
    if (check.ok) {
      clearHubRestartRequired();
      return { ok: true, started: true, url: cfg.url };
    }
  }
  return { ok: false, error: "中台进程已拉起，但 8 秒内未响应 /healthz，请查看日志排查端口或配置问题" };
}

export async function stopHub() {
  const pid = readPidFile();
  if (pid && isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* ignore */
    }
    const waitTerm = Date.now() + 1500;
    while (Date.now() < waitTerm && isPidAlive(pid)) {
      await sleep(150);
    }
    if (process.platform === "win32" && isPidAlive(pid)) {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    }
  } else if (existsSync(PID_FILE)) {
    try {
      unlinkSync(PID_FILE);
    } catch {
      /* ignore */
    }
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const check = await hubFetch("/healthz");
    if (check.offline) {
      if (existsSync(PID_FILE) && (!pid || !isPidAlive(pid))) {
        try {
          unlinkSync(PID_FILE);
        } catch {
          /* ignore cleanup */
        }
      }
      clearHubRestartRequired();
      return { ok: true, stopped: true };
    }
    await sleep(250);
  }

  // PID 缺失或无效时兜底按监听端口释放残留进程
  const hubPort = getHubPort(loadConfig());
  const freeRes = await freePort(hubPort, { label: "中台 Hub" });
  if (freeRes.ok) {
    if (existsSync(PID_FILE)) {
      try {
        unlinkSync(PID_FILE);
      } catch {
        /* ignore cleanup */
      }
    }
    clearHubRestartRequired();
    return { ok: true, stopped: true, freedPort: freeRes.freed };
  }
  return { ok: false, error: freeRes.error || "停止中台超时，端口仍在响应，请检查后台进程" };
}

export async function restartHub() {
  const stopRes = await stopHub();
  if (!stopRes.ok) return stopRes;
  await sleep(300);
  const startRes = await startHub();
  if (startRes.ok) clearHubRestartRequired();
  return startRes;
}

export function readLogs(maxLines = 200) {
  if (!existsSync(LOG_FILE)) {
    return { exists: false, path: LOG_FILE, lines: [], text: "暂无日志文件（首次从看板或服务启动中台后生成）" };
  }
  const content = readFileSync(LOG_FILE, "utf8");
  const allLines = content.split(/\r?\n/);
  if (allLines.length && allLines[allLines.length - 1] === "") allLines.pop();
  const sliced = allLines.slice(-Math.max(1, Math.min(maxLines, 1000)));
  return { exists: true, path: LOG_FILE, totalLines: allLines.length, text: sliced.join("\n") };
}

export function getFeishuStatus() {
  const whichCmd = process.platform === "win32" ? "where.exe" : "which";
  const cliProbe = spawnSync(whichCmd, ["lark-cli"], { encoding: "utf8", windowsHide: true });
  const larkCliInstalled = cliProbe.status === 0;
  const larkCliPath = larkCliInstalled ? (cliProbe.stdout || "").trim().split(/\r?\n/)[0] : null;

  const cfg = loadConfig();
  let rules = {};
  try {
    rules = loadRulesObj();
  } catch {
    rules = {};
  }
  const cfgFeishu = cfg?.channels?.feishu;
  const ruleFeishu = rules?.channels?.feishu;
  const defaultChannels = Array.isArray(rules?.defaultChannels) ? rules.defaultChannels : null;

  return {
    larkCliInstalled,
    larkCliPath,
    configured: Boolean(cfgFeishu?.key && ruleFeishu),
    openId: cfgFeishu?.user || ruleFeishu?.answerers?.[0] || "",
    hasKey: Boolean(cfgFeishu?.key),
    inRules: Boolean(ruleFeishu),
    isDefaultChannel: Boolean(defaultChannels?.includes("feishu")),
    defaultChannels,
  };
}

export async function setupFeishu({ openId, setDefault = true, autoRestart = true }) {
  const cleanId = String(openId || "").trim();
  if (!cleanId) {
    return { ok: false, error: "请填写你的飞书 open_id（通常以 ou_ 开头）" };
  }
  const cfg = loadConfig();
  if (!cfg) return { ok: false, error: `找不到配置文件：${CONFIG_FILE}` };

  let key = cfg.channels?.feishu?.key;
  if (!key) {
    const res = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", BIN_TS, "key", "new", "channel", "feishu"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, AGENT_AUTOLOOP_HOME: HOME },
      },
    );
    if (res.status !== 0) {
      return { ok: false, error: `生成飞书密钥失败：${(res.stderr || res.stdout || "").trim()}` };
    }
    const lines = (res.stdout || "").trim().split(/\r?\n/).filter(Boolean);
    key = lines[lines.length - 1]?.trim();
    if (!key) return { ok: false, error: "生成飞书密钥后未获取到输出" };
  }

  const rules = loadRulesObj();
  rules.channels = {
    ...(rules.channels || {}),
    feishu: { name: "飞书", answerers: [cleanId] },
  };
  if (setDefault) {
    rules.defaultChannels = ["feishu"];
  }
  const savedRules = validateAndSaveRules(rules);
  if (!savedRules.ok) return savedRules;

  cfg.channels = {
    ...(cfg.channels || {}),
    feishu: { key, user: cleanId },
  };
  saveConfigAtomic(cfg);

  let restarted = false;
  if (autoRestart) {
    const probe = await hubFetch("/healthz");
    if (probe.ok) {
      const r = await restartHub();
      if (!r.ok) return { ok: false, error: `飞书配置已保存，但重启中台失败：${r.error}` };
      restarted = true;
    }
  } else {
    markHubRestartRequired("飞书通道绑定");
  }
  return {
    ok: true,
    restarted,
    message: restarted ? "飞书通道已绑定并自动重启中台" : "飞书通道已绑定，启动/重启中台后生效",
  };
}

export async function removeFeishu({ autoRestart = true } = {}) {
  const cfg = loadConfig();
  if (!cfg) return { ok: false, error: `找不到配置文件：${CONFIG_FILE}` };
  const rules = loadRulesObj();
  if (rules.channels?.feishu) delete rules.channels.feishu;
  if (Array.isArray(rules.defaultChannels)) {
    const rest = rules.defaultChannels.filter((ch) => ch !== "feishu");
    if (rest.length) rules.defaultChannels = rest;
    else delete rules.defaultChannels;
  }
  if (Array.isArray(rules.rules)) {
    for (const rule of rules.rules) {
      if (Array.isArray(rule.channels)) {
        const rest = rule.channels.filter((ch) => ch !== "feishu");
        if (rest.length) rule.channels = rest;
        else delete rule.channels;
      }
    }
  }
  const saved = validateAndSaveRules(rules);
  if (!saved.ok) return saved;

  if (cfg.channels?.feishu) {
    delete cfg.channels.feishu;
    saveConfigAtomic(cfg);
  }
  let restarted = false;
  if (autoRestart) {
    const probe = await hubFetch("/healthz");
    if (probe.ok) {
      const r = await restartHub();
      if (r.ok) restarted = true;
    }
  } else {
    markHubRestartRequired("飞书通道移除");
  }
  return { ok: true, restarted, message: "已移除飞书通道配置" };
}

function sanitizeSubject(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9#._:/@-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || `task-${Date.now()}`).slice(0, 100);
}

export async function dispatchTask({ mode = "direct", agentId, cwd, title, task, subject }) {
  const cleanTask = String(task || "").trim();
  const cleanCwd = String(cwd || "").trim();
  if (!cleanTask) return { ok: false, status: 400, error: "请填写任务说明" };

  const probe = await hubFetch("/healthz");
  if (!probe.ok) {
    return { ok: false, status: 503, error: "中台当前未运行，请先点击「立即启动中台」" };
  }

  const rules = loadRulesObj();
  const cleanSubject = sanitizeSubject(subject || title || `task-${Date.now()}`);
  const summary = String(title || cleanTask.split(/\r?\n/)[0] || cleanTask)
    .trim()
    .slice(0, 180);
  const detail = cleanTask.slice(0, 3800);

  if (mode === "team") {
    const teamRule = (rules.rules || []).find((r) => r.name === "团队总控-派活");
    if (!teamRule) {
      return {
        ok: false,
        status: 400,
        error: "尚未创建主从团队规则，请先到「团队与 Agent」标签页一键搭建团队",
      };
    }
    let updated = false;
    if (cleanCwd && teamRule.cwd !== cleanCwd) {
      for (const r of rules.rules || []) {
        if (["团队总控-派活", "团队开发-执行", "团队调研-执行", "团队总控-汇总"].includes(r.name)) {
          r.cwd = cleanCwd;
        }
      }
      const saved = validateAndSaveRules(rules);
      if (!saved.ok) return { ok: false, status: 400, error: saved.error };
      updated = true;
      await sleep(1200);
    }
    const payload = { id: `mission-${Date.now()}`, type: "team.mission", subject: cleanSubject, summary, detail };
    let res = await hubFetch("/v1/events", { method: "POST", body: JSON.stringify(payload) }, "source");
    if (updated && res.ok && (!res.data?.routed || !res.data.routed.length)) {
      await sleep(900);
      res = await hubFetch(
        "/v1/events",
        { method: "POST", body: JSON.stringify({ ...payload, id: `mission-${Date.now()}-r` }) },
        "source",
      );
    }
    return { ok: res.ok, status: res.status, data: res.data, error: res.data?.error };
  }

  // mode === "direct"
  if (!agentId || !rules.agents?.[agentId]) {
    return { ok: false, status: 400, error: `找不到指定的 Agent：${agentId || "(未选择)"}` };
  }
  if (!cleanCwd) return { ok: false, status: 400, error: "请填写任务工作目录（cwd）" };

  rules.sources = { local: { name: "本机" }, ...(rules.sources || {}) };
  rules.rules = Array.isArray(rules.rules) ? rules.rules : [];
  const existing = rules.rules.find((r) => r.name === "直接派活");
  const needsUpdate =
    !existing ||
    existing.to !== agentId ||
    existing.cwd !== cleanCwd ||
    existing.when?.source !== "local" ||
    !existing.when?.types?.includes("manual.dispatch");

  if (needsUpdate) {
    const directRule = {
      name: "直接派活",
      when: { source: "local", types: ["manual.dispatch"] },
      to: agentId,
      cwd: cleanCwd,
      parallel: 3,
      tell: "always",
      prompt:
        "阅读资料文件（context）中的事件 summary 与 detail，按用户要求在当前工作目录完成任务；如涉及高风险操作或需要用户拍板，按协议发出 ask 卡片。",
    };
    const idx = rules.rules.findIndex((r) => r.name === "直接派活");
    if (idx >= 0) rules.rules[idx] = directRule;
    else rules.rules.push(directRule);

    const saved = validateAndSaveRules(rules);
    if (!saved.ok) return { ok: false, status: 400, error: saved.error };
    await sleep(1200);
  }

  const payload = { id: `manual-${Date.now()}`, type: "manual.dispatch", subject: cleanSubject, summary, detail };
  let res = await hubFetch("/v1/events", { method: "POST", body: JSON.stringify(payload) }, "source");
  if (needsUpdate && res.ok && (!res.data?.routed || !res.data.routed.length)) {
    await sleep(900);
    res = await hubFetch(
      "/v1/events",
      { method: "POST", body: JSON.stringify({ ...payload, id: `manual-${Date.now()}-r` }) },
      "source",
    );
  }
  return { ok: res.ok, status: res.status, data: res.data, error: res.data?.error };
}

/* ==================== 飞书双向连通测试 ==================== */

async function readCardDelivery(cardId, channel = "feishu") {
  if (!existsSync(HUB_DB_FILE)) return null;
  let db;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(HUB_DB_FILE, { readOnly: true });
    const row = db
      .prepare("SELECT data FROM projections WHERE collection = 'deliveries' AND key = ?")
      .get(`${cardId}:${channel}`);
    if (!row?.data) return null;
    const parsed = JSON.parse(String(row.data));
    return {
      channel,
      version: parsed.version ?? 0,
      ref: parsed.ref ?? null,
      tries: parsed.tries ?? 0,
      error: parsed.error ?? null,
      givenUp: Boolean(parsed.given_up),
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }
}

export async function sendFeishuTestCard({ mode = "notice" } = {}) {
  const probe = await hubFetch("/healthz");
  if (!probe.ok) {
    return { ok: false, status: 503, error: "中台当前未运行，请先启动中台后再测试飞书通道" };
  }
  const status = getFeishuStatus();
  if (!status.configured) {
    return { ok: false, status: 400, error: "尚未完成飞书通道绑定，请先填写 open_id 并绑定" };
  }

  const key = `feishu-test-${Date.now()}`;
  const text =
    mode === "notice"
      ? "【飞书双向连通测试】来自 Agent Autoloop 控制台的测试通知卡片。如你在飞书收到此卡片并点击「标记已处理」，看板将实时确认双向通道正常！"
      : "【飞书双向连通测试】来自 Agent Autoloop 控制台的测试消息，收到即说明推送通道正常。";

  const res = await hubFetch("/v1/tell", { method: "POST", body: JSON.stringify({ key, text }) }, "source");
  if (!res.ok) {
    return {
      ok: false,
      status: res.status || 500,
      error: res.data?.error || "发送飞书测试卡片失败",
    };
  }

  const cardId = Number(res.data?.card || 0);
  return {
    ok: true,
    status: 200,
    cardId,
    card: cardId,
    duplicate: Boolean(res.data?.duplicate),
    key,
    mode,
    message: `测试卡片 #${cardId} 已发出，正在监听飞书送达与回调状态...`,
  };
}

export async function getFeishuTestStatus(cardId) {
  const id = Number(cardId);
  if (!Number.isInteger(id) || id <= 0) {
    return { ok: false, status: 400, error: "无效的卡片编号" };
  }

  const stateRes = await hubFetch("/v1/state");
  if (!stateRes.ok) {
    return {
      ok: false,
      status: stateRes.status || 503,
      offline: Boolean(stateRes.offline),
      error: stateRes.data?.error || "无法获取中台状态",
    };
  }

  const state = stateRes.data || {};
  const openCard = (state.cards || []).find((c) => Number(c.id) === id);
  const recentCard = (state.recentCards || []).find((c) => Number(c.id) === id);
  const card = openCard || recentCard || null;
  const feishuChannel = (state.channels || []).find((ch) => ch.id === "feishu") || null;
  const delivery = await readCardDelivery(id, "feishu");

  const channelError =
    delivery?.error ||
    (feishuChannel?.lastFailure && Number(feishuChannel.lastFailure.card) === id
      ? feishuChannel.lastFailure.error
      : null);
  const delivered = Boolean(delivery?.ref);
  const givenUp = Boolean(
    delivery?.givenUp ||
      (feishuChannel?.lastFailure && Number(feishuChannel.lastFailure.card) === id && feishuChannel.lastFailure.givenUp),
  );
  const answered = Boolean(
    card &&
      (card.state === "decided" ||
        card.state === "done" ||
        (card.state === "closed" && (card.by || card.answer || card.result))),
  );
  const failed = Boolean(channelError && !delivered);

  let phase = "pending";
  let statusText = "等待飞书通道拉取并投递卡片...";
  if (answered) {
    phase = "confirmed";
    statusText = `已在飞书确认（处理人：${card.by || "本人"}），双向通道完全通畅！`;
  } else if (delivered) {
    phase = "delivered";
    statusText = "飞书已成功送达卡片！可在飞书查看或回复确认。";
  } else if (givenUp) {
    phase = "failed";
    statusText = `飞书投递已放弃：${channelError || "请检查 lark-cli 登录状态与权限"}`;
  } else if (failed) {
    phase = "retrying";
    statusText = `飞书投递遇到错误（重试中）：${channelError}`;
  } else if (feishuChannel && !feishuChannel.online) {
    statusText = "卡片已排队，但飞书通道当前未在线（请检查中台日志与 lark-cli）";
  }

  const deliveries = delivery
    ? [
        {
          ...delivery,
          status: delivery.ref ? "delivered" : delivery.error ? "failed" : "pending",
          ok: Boolean(delivery.ref),
        },
      ]
    : [];
  const effectiveCard = card
    ? {
        ...card,
        rawState: card.state,
        // /v1/tell 的 fyi 卡片创建时底层即标记 closed；未收到用户回调前对外呈现真实投递态，避免误判已点击确认
        state: answered ? card.state : delivered ? "delivered" : "open",
      }
    : null;

  return {
    ok: true,
    cardId: id,
    phase,
    statusText,
    delivered,
    answered,
    confirmed: answered,
    failed,
    givenUp,
    error: channelError,
    deliveryError: channelError,
    card: effectiveCard,
    delivery,
    deliveries,
    channel: feishuChannel,
  };
}

/* ==================== 长期授权记忆（decisions.md & askFirst） ==================== */

const DECISIONS_HEADER = [
  "# Agent Autoloop 长期授权记忆（decisions.md）",
  "",
  "以下决策由用户明确确认并持久化，所有 Agent 执行任务时应优先遵守，避免对同类事项重复弹窗询问。",
  "",
].join("\n");

function parseDecisionsMarkdown(content) {
  const items = [];
  const lineRe = /^- \[([A-Za-z0-9_-]+)\]\s*\(([^)]*)\)\s*(.+)$/;
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = lineRe.exec(line);
    if (!m) continue;
    const [, id, metaStr, text] = m;
    const parts = metaStr.split("|").map((s) => s.trim()).filter(Boolean);
    let createdAt = "";
    let scope = "全局";
    let cardId = null;
    let projectCwd = null;
    for (const part of parts) {
      if (part.startsWith("范围:")) scope = part.slice("范围:".length).trim() || "全局";
      else if (part.startsWith("卡片:")) {
        const num = Number(part.slice("卡片:".length).trim().replace(/^#/, ""));
        if (Number.isInteger(num) && num > 0) cardId = num;
      } else if (part.startsWith("目录:")) {
        projectCwd = part.slice("目录:".length).trim() || null;
      } else if (!createdAt) {
        createdAt = part;
      }
    }
    items.push({
      id,
      createdAt: createdAt || new Date().toISOString().slice(0, 10),
      scope,
      ...(cardId ? { cardId } : {}),
      ...(projectCwd ? { projectCwd } : {}),
      text: text.trim(),
    });
  }
  return items;
}

function serializeDecisionsMarkdown(items) {
  const lines = items.map((item) => {
    const meta = [item.createdAt || new Date().toISOString().slice(0, 10), `范围: ${item.scope || "全局"}`];
    if (item.cardId) meta.push(`卡片: #${item.cardId}`);
    if (item.projectCwd) meta.push(`目录: ${item.projectCwd}`);
    const singleLineText = String(item.text || "").replace(/\r?\n+/g, " ").trim();
    return `- [${item.id}] (${meta.join(" | ")}) ${singleLineText}`;
  });
  return `${DECISIONS_HEADER}${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

export function readDecisions() {
  const raw = existsSync(DECISIONS_FILE) ? readFileSync(DECISIONS_FILE, "utf8") : "";
  const decisions = parseDecisionsMarkdown(raw);
  let askFirst = [...DEFAULT_ASK_FIRST];
  try {
    const rules = loadRulesObj();
    if (Array.isArray(rules?.askFirst)) askFirst = rules.askFirst;
  } catch {
    /* use default askFirst */
  }
  return {
    ok: true,
    path: DECISIONS_FILE,
    decisions,
    askFirst,
  };
}

export function addDecision({ text, scope = "全局", cardId = null, projectCwd = null } = {}) {
  const cleanText = String(text || "").replace(/\r?\n+/g, " ").trim();
  if (!cleanText) {
    return { ok: false, status: 400, error: "请填写决策规则内容" };
  }
  const cleanScope = String(scope || "全局").replace(/[|()]/g, "").trim() || "全局";
  const cleanCardId = Number.isInteger(Number(cardId)) && Number(cardId) > 0 ? Number(cardId) : null;
  const cleanCwd = typeof projectCwd === "string" && projectCwd.trim() ? projectCwd.trim() : null;

  const current = readDecisions().decisions;
  const item = {
    id: `dec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString().slice(0, 10),
    scope: cleanScope,
    ...(cleanCardId ? { cardId: cleanCardId } : {}),
    ...(cleanCwd ? { projectCwd: cleanCwd } : {}),
    text: cleanText,
  };
  const next = [item, ...current];
  writeTextAtomic(DECISIONS_FILE, serializeDecisionsMarkdown(next));

  return {
    ok: true,
    item,
    decisions: next,
    path: DECISIONS_FILE,
    message: "已写入长期授权记忆（decisions.md）",
  };
}

export function deleteDecision(id) {
  const target = String(id || "").trim();
  if (!target) return { ok: false, status: 400, error: "缺少决策 ID" };
  const current = readDecisions().decisions;
  const next = current.filter((item) => item.id !== target);
  if (next.length === current.length) {
    return { ok: false, status: 404, error: `找不到决策记录：${target}` };
  }
  writeTextAtomic(DECISIONS_FILE, serializeDecisionsMarkdown(next));
  return {
    ok: true,
    deleted: target,
    decisions: next,
    message: "已删除该条长期记忆",
  };
}

export function updateAskFirst(list) {
  if (!Array.isArray(list)) {
    return { ok: false, status: 400, error: "askFirst 必须是字符串数组" };
  }
  const cleaned = [...new Set(list.map((s) => String(s || "").trim()).filter(Boolean))];
  const rules = loadRulesObj();
  rules.askFirst = cleaned;
  const saved = validateAndSaveRules(rules);
  if (!saved.ok) return { ok: false, status: 400, error: saved.error };
  return {
    ok: true,
    askFirst: cleaned,
    message: "先问清单（askFirst）已校验并保存，中台将自动热加载",
  };
}

/* ==================== 事件中心、来源与 Webhook 密钥 ==================== */

function readSecretKeys() {
  const keys = new Set();
  if (!existsSync(SECRETS_FILE)) return keys;
  const raw = readFileSync(SECRETS_FILE, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (k && v) keys.add(k);
    }
  }
  return keys;
}

export function getEventsMeta() {
  const cfg = loadConfig();
  let rules = {};
  try {
    rules = loadRulesObj();
  } catch {
    rules = {};
  }
  const baseUrl = String(cfg?.hub?.publicUrl || cfg?.url || "http://127.0.0.1:3350").replace(/\/$/, "");
  const secretKeys = readSecretKeys();

  const sources = Object.entries(rules.sources || {}).map(([id, src]) => {
    const envKey = `AGENT_AUTOLOOP_SECRET_${id.toUpperCase().replaceAll("-", "_")}`;
    return {
      id,
      name: src?.name || id,
      adapter: src?.adapter || null,
      webhookUrl: src?.adapter ? `${baseUrl}/v1/in/${id}` : null,
      secretEnvKey: envKey,
      hasSecret: secretKeys.has(envKey),
      builtin: id === "local" || id === "team",
    };
  });

  return {
    ok: true,
    baseUrl,
    secretsFile: SECRETS_FILE,
    adapters: [
      { id: "", name: "内部/本机事件源（不使用 Webhook）" },
      { id: "github", name: "GitHub Webhook" },
      { id: "gitlab", name: "GitLab Webhook" },
    ],
    sources,
  };
}

export function upsertSource({ id, name, adapter } = {}) {
  const cleanId = String(id || "").trim();
  const cleanName = String(name || "").trim();
  const cleanAdapter = String(adapter || "").trim();
  if (!ID_RE.test(cleanId)) {
    return { ok: false, status: 400, error: "来源编号只能用小写字母开头，含小写字母、数字和短横线（-）" };
  }
  if (cleanId === "schedule") {
    return { ok: false, status: 400, error: "schedule 是系统保留定时来源名称" };
  }
  if (!cleanName) {
    return { ok: false, status: 400, error: "请填写来源名称" };
  }
  if (cleanAdapter && !ID_RE.test(cleanAdapter)) {
    return { ok: false, status: 400, error: "adapter 格式不正确" };
  }

  const rules = loadRulesObj();
  rules.sources = rules.sources || {};
  rules.sources[cleanId] = cleanAdapter ? { name: cleanName, adapter: cleanAdapter } : { name: cleanName };
  const saved = validateAndSaveRules(rules);
  if (!saved.ok) return { ok: false, status: 400, error: saved.error };
  return {
    ok: true,
    source: { id: cleanId, ...rules.sources[cleanId] },
    message: `事件来源「${cleanName}」已保存并生效`,
  };
}

export function deleteSource(id) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return { ok: false, status: 400, error: "缺少来源编号" };
  if (cleanId === "local") {
    return { ok: false, status: 400, error: "local 是内置本机来源，不可删除" };
  }

  const rules = loadRulesObj();
  if (!rules.sources?.[cleanId]) {
    return { ok: false, status: 404, error: `找不到事件来源：${cleanId}` };
  }

  const usedBy = [];
  for (const r of rules.rules || []) {
    if (r?.when?.source === cleanId || r?.emits?.source === cleanId) usedBy.push(r.name);
  }
  for (const t of rules.elsewhere || []) {
    if (t?.source === cleanId) usedBy.push(t.name);
  }
  if (usedBy.length) {
    return {
      ok: false,
      status: 400,
      error: `来源「${cleanId}」仍被以下规则引用，请先修改或删除对应规则：${usedBy.join("、")}`,
    };
  }

  delete rules.sources[cleanId];
  const saved = validateAndSaveRules(rules);
  if (!saved.ok) return { ok: false, status: 400, error: saved.error };
  return { ok: true, deleted: cleanId, message: `已删除事件来源「${cleanId}」` };
}

export function saveWebhookSecret(sourceId, secret) {
  const cleanId = String(sourceId || "").trim();
  const cleanSecret = String(secret || "").trim();
  if (!ID_RE.test(cleanId)) {
    return { ok: false, status: 400, error: "来源编号格式不正确" };
  }
  if (!cleanSecret || /[\r\n]/.test(cleanSecret)) {
    return { ok: false, status: 400, error: "密钥不能为空且不能包含换行符" };
  }

  const envKey = `AGENT_AUTOLOOP_SECRET_${cleanId.toUpperCase().replaceAll("-", "_")}`;
  const existingLines = existsSync(SECRETS_FILE) ? readFileSync(SECRETS_FILE, "utf8").split(/\r?\n/) : [];
  let replaced = false;
  const nextLines = [];
  for (const line of existingLines) {
    if (line.trim().startsWith(`${envKey}=`)) {
      if (!replaced) {
        nextLines.push(`${envKey}=${cleanSecret}`);
        replaced = true;
      }
    } else if (line !== "" || nextLines.length > 0) {
      nextLines.push(line);
    }
  }
  while (nextLines.length && nextLines[nextLines.length - 1] === "") nextLines.pop();
  if (!replaced) nextLines.push(`${envKey}=${cleanSecret}`);

  writeTextAtomic(SECRETS_FILE, `${nextLines.join("\n")}\n`);
  markHubRestartRequired(`Webhook 密钥 (${envKey})`);
  return {
    ok: true,
    sourceId: cleanId,
    envKey,
    hasSecret: true,
    message: `已安全写入 ${envKey} 到 secrets.env（重启中台后加载新密钥）`,
  };
}

export async function emitCustomEvent({ type, subject, summary, detail, link } = {}) {
  const cleanType = String(type || "").trim();
  const cleanSummary = String(summary || "").trim();
  if (!EVENT_TYPE_RE.test(cleanType)) {
    return {
      ok: false,
      status: 400,
      error: "事件类型格式不正确（需小写字母开头，仅含小写字母、数字、下划线、点或短横线）",
    };
  }
  if (!cleanSummary) {
    return { ok: false, status: 400, error: "请填写事件摘要（summary）" };
  }
  const probe = await hubFetch("/healthz");
  if (!probe.ok) {
    return { ok: false, status: 503, error: "中台当前未运行，请先启动中台" };
  }

  const payload = {
    id: `evt-${Date.now()}`,
    type: cleanType,
    subject: sanitizeSubject(subject || cleanType),
    summary: cleanSummary.slice(0, 200),
    ...(detail && String(detail).trim() ? { detail: String(detail).trim().slice(0, 3800) } : {}),
    ...(link && String(link).trim() ? { link: String(link).trim().slice(0, 500) } : {}),
  };

  const res = await hubFetch("/v1/events", { method: "POST", body: JSON.stringify(payload) }, "source");
  return {
    ok: res.ok,
    status: res.status,
    data: res.data,
    event: payload,
    error: res.data?.error,
  };
}

/* ==================== Bot 卡片 & 画布主节点派活 ==================== */

export async function dispatchBotTask({ mode = "bot", botId, leaderId, cwd, title, task, subject } = {}) {
  const cleanTask = String(task || "").trim();
  const cleanCwd = String(cwd || "").trim();
  if (!cleanTask) return { ok: false, status: 400, error: "请填写任务说明" };

  const probe = await hubFetch("/healthz");
  if (!probe.ok) {
    return { ok: false, status: 503, error: "中台当前未运行，请先点击「立即启动中台」" };
  }

  const rules = loadRulesObj();
  rules.sources = { local: { name: "本机" }, ...(rules.sources || {}) };
  rules.rules = Array.isArray(rules.rules) ? rules.rules : [];

  const cleanSubject = sanitizeSubject(subject || title || `task-${Date.now()}`);
  const summary = String(title || cleanTask.split(/\r?\n/)[0] || cleanTask)
    .trim()
    .slice(0, 180);
  const detail = cleanTask.slice(0, 3800);

  let eventType = "";
  let updated = false;

  if (mode === "canvas-team" || mode === "team") {
    const parseLeaderName = (name) => {
      const m = /^canvas:leader:([a-z0-9-]+)(?::s\d+)?$/.exec(String(name || ""));
      return m ? m[1] : "";
    };
    let targetLeader = String(leaderId || botId || "").trim();
    if (!targetLeader) {
      const firstLeader = rules.rules.find((r) => parseLeaderName(r?.name));
      if (firstLeader) targetLeader = parseLeaderName(firstLeader.name);
    }
    const leaderRule = rules.rules.find((r) => parseLeaderName(r?.name) === targetLeader);
    if (!leaderRule) {
      return {
        ok: false,
        status: 400,
        error: `尚未编译主节点「${targetLeader || "未选择"}」的画布团队规则，请先到「无限画布团队」点击「校验并应用到中台」`,
      };
    }
    eventType = `canvas.mission.${targetLeader}`;
    if (cleanCwd && leaderRule.cwd !== cleanCwd) {
      leaderRule.cwd = cleanCwd;
      const reportRule = rules.rules.find((r) => r.name === `canvas:report:${targetLeader}`);
      if (reportRule) reportRule.cwd = cleanCwd;
      const saved = validateAndSaveRules(rules);
      if (!saved.ok) return { ok: false, status: 400, error: saved.error };
      updated = true;
      await sleep(1200);
    }
  } else {
    const targetBot = String(botId || "").trim();
    if (!targetBot || !rules.agents?.[targetBot]) {
      return { ok: false, status: 400, error: `找不到指定的 Bot：${targetBot || "(未选择)"}` };
    }
    const ruleName = `bot:${targetBot}`;
    eventType = `bot.${targetBot}`;
    let botRule = rules.rules.find((r) => r.name === ruleName);
    if (!botRule) {
      const targetCwd = cleanCwd || join(HOME, "try");
      botRule = {
        name: ruleName,
        when: { source: "local", types: [eventType] },
        to: targetBot,
        cwd: targetCwd,
        parallel: 3,
        tell: "always",
        prompt:
          `请阅读资料文件（context）中的事件 summary 与 detail，按用户要求在当前工作目录完成任务。` +
          `执行前如存在全局长期记忆 ${DECISIONS_FILE} 或当前目录 docs/decisions.md，请先阅读并遵守其中决策；如遇高风险或需用户拍板事项，按协议发 ask 卡片。`,
      };
      rules.rules.push(botRule);
      const saved = validateAndSaveRules(rules);
      if (!saved.ok) return { ok: false, status: 400, error: saved.error };
      updated = true;
      await sleep(1200);
    } else if (cleanCwd && botRule.cwd !== cleanCwd) {
      botRule.cwd = cleanCwd;
      const saved = validateAndSaveRules(rules);
      if (!saved.ok) return { ok: false, status: 400, error: saved.error };
      updated = true;
      await sleep(1200);
    }
  }

  const payload = { id: `bot-${Date.now()}`, type: eventType, subject: cleanSubject, summary, detail };
  let res = await hubFetch("/v1/events", { method: "POST", body: JSON.stringify(payload) }, "source");
  if (updated && res.ok && (!res.data?.routed || !res.data.routed.length)) {
    await sleep(900);
    res = await hubFetch(
      "/v1/events",
      { method: "POST", body: JSON.stringify({ ...payload, id: `bot-${Date.now()}-r` }) },
      "source",
    );
  }
  return { ok: res.ok, status: res.status, data: res.data, eventType, error: res.data?.error };
}

/* ==================== 只读小组会议室记录与触发 ==================== */

export function listMeetings(limit = 30) {
  if (!existsSync(MEETINGS_DIR)) return [];
  const files = readdirSync(MEETINGS_DIR).filter((f) => f.endsWith(".json"));
  const items = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(join(MEETINGS_DIR, file), "utf8"));
      items.push({
        id: raw.id,
        groupId: raw.groupId,
        groupName: raw.groupName,
        leaderId: raw.leaderId,
        leaderName: raw.leaderName,
        visibilityMode: raw.visibilityMode,
        maxRounds: raw.maxRounds,
        roundsCount: Array.isArray(raw.rounds) ? raw.rounds.length : 0,
        topic: raw.topic,
        status: raw.status,
        startedAt: raw.startedAt,
        endedAt: raw.endedAt,
        finalConclusion: raw.finalConclusion || "",
        reportToMainLeader: Boolean(raw.reportToMainLeader),
        reportTarget: raw.reportTarget || null,
        members: Array.isArray(raw.members) ? raw.members : [],
      });
    } catch {
      /* ignore corrupt file */
    }
  }
  items.sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")));
  return items.slice(0, Math.max(1, Math.min(limit, 100)));
}

export function getMeeting(id) {
  const cleanId = String(id || "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(cleanId)) {
    return { ok: false, status: 400, error: "会议编号格式不正确" };
  }
  const file = join(MEETINGS_DIR, `${cleanId}.json`);
  if (!existsSync(file)) {
    return { ok: false, status: 404, error: "找不到这场会议记录" };
  }
  try {
    return { ok: true, meeting: JSON.parse(readFileSync(file, "utf8")) };
  } catch (err) {
    return { ok: false, status: 500, error: `读取会议记录失败：${err.message}` };
  }
}

export async function startGroupMeeting({ groupId, topic, detail, subject } = {}) {
  const cleanGroup = String(groupId || "").trim();
  const cleanTopic = String(topic || "").trim();
  if (!cleanGroup) return { ok: false, status: 400, error: "请选择要开会的小组" };
  if (!cleanTopic) return { ok: false, status: 400, error: "请填写会议议题" };

  const probe = await hubFetch("/healthz");
  if (!probe.ok) {
    return { ok: false, status: 503, error: "中台当前未运行，请先启动中台" };
  }

  const rules = loadRulesObj();
  const meetingRule = (rules.rules || []).find((r) => {
    if (r?.when?.source !== "local") return false;
    const t = Array.isArray(r.when?.types) ? r.when.types[0] : "";
    if (typeof t !== "string" || !t.startsWith("meeting.")) return false;
    const cmd = rules.agents?.[r.to]?.command;
    return Array.isArray(cmd) && cmd.length >= 2 && cmd[cmd.length - 2] === "--group" && cmd[cmd.length - 1] === cleanGroup;
  });

  if (!meetingRule) {
    return {
      ok: false,
      status: 400,
      error: "该小组尚未编译到中台（请先开启「组内互相沟通」并确保小组内有 ≥2 个成员，然后点击「校验并应用到中台」）",
    };
  }

  const eventType = meetingRule.when.types[0];
  const cleanSubject = sanitizeSubject(subject || `meeting-${cleanGroup}-${Date.now()}`);
  const payload = {
    id: `mtg-ev-${Date.now()}`,
    type: eventType,
    subject: cleanSubject,
    summary: cleanTopic.slice(0, 180),
    detail: String(detail || "").trim().slice(0, 3800),
  };
  const res = await hubFetch("/v1/events", { method: "POST", body: JSON.stringify(payload) }, "source");
  return { ok: res.ok, status: res.status, data: res.data, eventType, error: res.data?.error };
}

