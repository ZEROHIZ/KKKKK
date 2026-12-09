/**
 * Agent Autoloop 本地 Web 控制台后端服务（零依赖 Node.js HTTP 服务器）。
 * 核心职责：
 * 1. 提供控制台静态资源（index.html、styles.css、app.js、canvas.js）。
 * 2. 代理中台实时状态（/v1/state）、SSE 事件流（/v1/stream）、卡片/轮次/规则操作，且绝不向浏览器暴露任何明文密钥。
 * 3. 提供 CLI 扫描与 DSH Desktop 包装器/按需插件接口、Bot 卡片与无限画布工作区编译、Bot/画布派活、只读小组会议室触发与回放、多 CLI 模型探测、事件与 Webhook 来源、飞书双向测试与反向收消息派活、长期授权记忆及中台启停日志接口。
 */

import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDshWrapper, discoverClis, listDshDesktopPlugins } from "./lib/cli-discovery.mjs";
import {
  getFeishuInboundStatus,
  loadFeishuInboundConfig,
  restartFeishuInbound,
  saveFeishuInboundConfig,
  startFeishuInbound,
  startNewChiefSession,
  stopFeishuInbound,
} from "./lib/feishu-inbound.mjs";
import {
  HOME,
  RULES_FILE,
  addDecision,
  deleteDecision,
  deleteSource,
  dispatchBotTask,
  dispatchTask,
  emitCustomEvent,
  getConfigSummary,
  getEventsMeta,
  getFeishuStatus,
  getFeishuTestStatus,
  getMeeting,
  getRestartRequiredStatus,
  hubFetch,
  listMeetings,
  loadConfig,
  loadRulesObj,
  loadRulesRaw,
  proxyStream,
  readDecisions,
  readLogs,
  removeFeishu,
  restartHub,
  saveWebhookSecret,
  sendFeishuTestCard,
  setupFeishu,
  startGroupMeeting,
  startHub,
  stopHub,
  updateAskFirst,
  updateWorkerCapacity,
  upsertSource,
  validateAndSaveRules,
} from "./lib/hub.mjs";
import { mergePresetRule, mergeTeamTemplate, probeAgyModels, probeCliModels } from "./lib/probe.mjs";
import {
  compileAndApplyWorkspace,
  loadOrBootstrapWorkspace,
  saveWorkspaceAndMaybeCompile,
} from "./lib/workspace.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.DASHBOARD_PORT || 3360);
const HOST = "127.0.0.1";

const STATIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "application/javascript; charset=utf-8" },
  "/canvas.js": { file: "canvas.js", type: "application/javascript; charset=utf-8" },
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error("请求体过大（上限 2MB）");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    const e = new Error(`请求体不是有效 JSON：${err.message}`);
    e.statusCode = 400;
    throw e;
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const { pathname } = url;
  const method = req.method || "GET";

  try {
    /* ==================== 静态资源 ==================== */
    if (method === "GET" && pathname === "/favicon.ico") {
      res.writeHead(204, { "cache-control": "public, max-age=86400" });
      res.end();
      return;
    }

    if (method === "GET" && Object.hasOwn(STATIC_FILES, pathname)) {
      const meta = STATIC_FILES[pathname];
      const fullPath = join(__dirname, meta.file);
      if (!existsSync(fullPath)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end(`文件不存在：${meta.file}`);
        return;
      }
      res.writeHead(200, {
        "content-type": meta.type,
        "cache-control": "no-store",
      });
      res.end(readFileSync(fullPath, "utf8"));
      return;
    }

    /* ==================== 中台状态、流与生命周期 ==================== */
    if (method === "GET" && pathname === "/api/state") {
      const cfg = loadConfig();
      const result = await hubFetch("/v1/state");
      const restartRequired = getRestartRequiredStatus();
      if (result.offline) {
        return sendJson(res, 200, {
          offline: true,
          hubUrl: cfg?.url || "http://127.0.0.1:3350",
          homeDir: HOME,
          restartRequired: { needed: false, reasons: [] },
          error: result.data.error,
        });
      }
      return sendJson(res, result.status, {
        ...result.data,
        offline: false,
        hubUrl: cfg?.url,
        homeDir: HOME,
        restartRequired,
      });
    }

    if (method === "GET" && pathname === "/api/stream") {
      const after = url.searchParams.get("after") || "0";
      return await proxyStream(req, res, after);
    }

    if (method === "GET" && pathname === "/api/config/summary") {
      return sendJson(res, 200, getConfigSummary());
    }

    if (method === "PUT" && pathname === "/api/config/worker") {
      const body = await readJsonBody(req);
      const result = updateWorkerCapacity(body.capacity);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (method === "POST" && pathname === "/api/hub/start") {
      const result = await startHub();
      return sendJson(res, result.ok ? 200 : 500, result);
    }

    if (method === "POST" && pathname === "/api/hub/stop") {
      const result = await stopHub();
      return sendJson(res, result.ok ? 200 : 500, result);
    }

    if (method === "POST" && pathname === "/api/hub/restart") {
      const result = await restartHub();
      return sendJson(res, result.ok ? 200 : 500, result);
    }

    if (method === "GET" && pathname === "/api/hub/logs") {
      const lines = Number(url.searchParams.get("lines") || 200);
      return sendJson(res, 200, readLogs(lines));
    }

    /* ==================== CLI 扫描与 DSH 包装器 ==================== */
    if (method === "GET" && pathname === "/api/clis") {
      return sendJson(res, 200, discoverClis());
    }

    if (method === "POST" && pathname === "/api/clis/dsh-wrapper") {
      const result = createDshWrapper();
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (method === "GET" && pathname === "/api/clis/dsh-plugins") {
      return sendJson(res, 200, listDshDesktopPlugins());
    }

    if (method === "GET" && pathname === "/api/probe/agy") {
      const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("force") === "1";
      const result = await probeAgyModels({ force });
      return sendJson(res, result.ok ? 200 : 500, result);
    }

    if (method === "GET" && pathname === "/api/probe/models") {
      const preset = url.searchParams.get("preset") || "agy";
      const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("force") === "1";
      const result = await probeCliModels({ preset, force });
      return sendJson(res, result.ok ? 200 : 500, result);
    }

    if (method === "POST" && pathname === "/api/probe/models") {
      const body = await readJsonBody(req);
      const result = await probeCliModels({
        preset: body.preset || "agy",
        command: body.command,
        cwd: body.cwd,
        force: Boolean(body.refresh),
        proxyMode: body.proxyMode,
        proxyUrl: body.proxyUrl,
      });
      return sendJson(res, result.ok ? 200 : 500, result);
    }

    /* ==================== Bot 卡片与无限画布工作区 ==================== */
    if (method === "GET" && pathname === "/api/workspace") {
      const workspace = loadOrBootstrapWorkspace();
      return sendJson(res, 200, { ok: true, workspace });
    }

    if (method === "PUT" && pathname === "/api/workspace") {
      const body = await readJsonBody(req);
      const wsPayload = body.workspace && typeof body.workspace === "object" ? body.workspace : body;
      const compile = Boolean(body.compile);
      const result = saveWorkspaceAndMaybeCompile(wsPayload, { compile });
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    if (method === "POST" && pathname === "/api/workspace/compile") {
      const body = await readJsonBody(req);
      const wsPayload = body.workspace && typeof body.workspace === "object" ? body.workspace : null;
      const result = compileAndApplyWorkspace(wsPayload);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    /* ==================== 派活与试跑 ==================== */
    if (method === "POST" && pathname === "/api/dispatch/bot") {
      const body = await readJsonBody(req);
      const result = await dispatchBotTask(body);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    if (method === "POST" && pathname === "/api/dispatch") {
      const body = await readJsonBody(req);
      const result = await dispatchTask(body);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    if (method === "POST" && pathname === "/api/try") {
      const payload = {
        id: `try-${Date.now()}`,
        type: "try.start",
        subject: "try",
        summary: "看板触发试跑",
      };
      const result = await hubFetch("/v1/events", { method: "POST", body: JSON.stringify(payload) }, "source");
      return sendJson(res, result.status, result.data);
    }

    /* ==================== 事件中心、来源与 Webhook 密钥 ==================== */
    if (method === "GET" && pathname === "/api/events/meta") {
      return sendJson(res, 200, getEventsMeta());
    }

    if (method === "PUT" && pathname === "/api/sources") {
      const body = await readJsonBody(req);
      const result = upsertSource(body);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    const sourceDelMatch = /^\/api\/sources\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && sourceDelMatch) {
      const id = decodeURIComponent(sourceDelMatch[1]);
      const result = deleteSource(id);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    if (method === "PUT" && pathname === "/api/secrets") {
      const body = await readJsonBody(req);
      const result = saveWebhookSecret(body.sourceId, body.secret);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    if (method === "POST" && pathname === "/api/events/emit") {
      const body = await readJsonBody(req);
      const result = await emitCustomEvent(body);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    /* ==================== 飞书通道配置与双向连通测试 ==================== */
    if (method === "GET" && pathname === "/api/feishu/status") {
      return sendJson(res, 200, getFeishuStatus());
    }

    if (method === "POST" && pathname === "/api/feishu/setup") {
      const body = await readJsonBody(req);
      const result = await setupFeishu(body);
      if (result.ok && loadFeishuInboundConfig().enabled) startFeishuInbound();
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (method === "DELETE" && pathname === "/api/feishu") {
      await stopFeishuInbound();
      const result = await removeFeishu({ autoRestart: true });
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (method === "GET" && pathname === "/api/feishu/inbound") {
      return sendJson(res, 200, getFeishuInboundStatus());
    }

    if (method === "PUT" && pathname === "/api/feishu/inbound") {
      const body = await readJsonBody(req);
      const prev = loadFeishuInboundConfig();
      const next = saveFeishuInboundConfig(body);
      if (prev.continuousChat !== next.continuousChat) {
        compileAndApplyWorkspace();
      }
      await restartFeishuInbound();
      return sendJson(res, 200, { ...getFeishuInboundStatus(), message: "飞书反向派任务配置已保存" });
    }

    if (method === "POST" && pathname === "/api/feishu/inbound/toggle") {
      const body = await readJsonBody(req);
      const current = loadFeishuInboundConfig();
      const nextEnabled = body.enabled !== undefined ? Boolean(body.enabled) : !current.enabled;
      saveFeishuInboundConfig({ enabled: nextEnabled });
      await restartFeishuInbound();
      return sendJson(res, 200, {
        ...getFeishuInboundStatus(),
        message: nextEnabled ? "已开启飞书反向派任务监听" : "已暂停飞书反向派任务监听",
      });
    }

    if (method === "POST" && pathname === "/api/feishu/inbound/new-session") {
      const result = startNewChiefSession();
      if (!result.ok) return sendJson(res, 400, result);
      return sendJson(res, 200, {
        ...getFeishuInboundStatus(),
        chatEpoch: result.chatEpoch,
        message: result.message,
      });
    }

    if (method === "POST" && pathname === "/api/feishu/test") {
      const body = await readJsonBody(req);
      const result = await sendFeishuTestCard(body);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    const feishuTestMatch = /^\/api\/feishu\/test\/([1-9][0-9]*)$/.exec(pathname);
    if (method === "GET" && feishuTestMatch) {
      const result = await getFeishuTestStatus(Number(feishuTestMatch[1]));
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    /* ==================== 长期授权记忆与先问清单 ==================== */
    if (method === "GET" && pathname === "/api/decisions") {
      return sendJson(res, 200, readDecisions());
    }

    if (method === "POST" && pathname === "/api/decisions") {
      const body = await readJsonBody(req);
      const result = addDecision(body);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    const decisionDelMatch = /^\/api\/decisions\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && decisionDelMatch) {
      const id = decodeURIComponent(decisionDelMatch[1]);
      const result = deleteDecision(id);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    if (method === "PUT" && pathname === "/api/ask-first") {
      const body = await readJsonBody(req);
      const list = Array.isArray(body) ? body : (body.askFirst ?? body.list);
      const result = updateAskFirst(list);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    /* ==================== 只读小组会议室与纪要回放 ==================== */
    if (method === "GET" && pathname === "/api/meetings") {
      const limit = Number(url.searchParams.get("limit") || 30);
      return sendJson(res, 200, { ok: true, meetings: listMeetings(limit) });
    }

    if (method === "POST" && pathname === "/api/meetings/start") {
      const body = await readJsonBody(req);
      const result = await startGroupMeeting(body);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    const meetingMatch = /^\/api\/meetings\/([^/]+)$/.exec(pathname);
    if (method === "GET" && meetingMatch) {
      const id = decodeURIComponent(meetingMatch[1]);
      const result = getMeeting(id);
      return sendJson(res, result.ok ? 200 : result.status || 400, result);
    }

    /* ==================== 规则读写、模板与中台透传操作 ==================== */
    if (method === "GET" && pathname === "/api/rules") {
      const content = loadRulesRaw();
      let parsed = null;
      try {
        parsed = JSON.parse(content);
      } catch {
        parsed = null;
      }
      return sendJson(res, 200, { path: RULES_FILE, content, parsed });
    }

    if (method === "PUT" && pathname === "/api/rules") {
      const body = await readJsonBody(req);
      const input = body.rules !== undefined ? body.rules : body.content || "";
      const result = validateAndSaveRules(input);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (method === "POST" && pathname === "/api/templates/team") {
      const body = await readJsonBody(req);
      const cfg = loadConfig();
      const worker = cfg?.worker?.name || "this-machine";
      const merged = mergeTeamTemplate(loadRulesObj(), { ...body, worker });
      const result = validateAndSaveRules(merged);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (method === "POST" && pathname === "/api/templates/rule") {
      const body = await readJsonBody(req);
      const merged = mergePresetRule(loadRulesObj(), body);
      const result = validateAndSaveRules(merged);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    const cardMatch = /^\/api\/cards\/([1-9][0-9]*)\/(answer|resolve)$/.exec(pathname);
    if (method === "POST" && cardMatch) {
      const raw = await readBody(req);
      const result = await hubFetch(`/v1/cards/${cardMatch[1]}/${cardMatch[2]}`, {
        method: "POST",
        body: raw || "{}",
      });
      return sendJson(res, result.status, result.data);
    }

    const runMatch = /^\/api\/runs\/([1-9][0-9]*)\/(cancel|why)$/.exec(pathname);
    if (runMatch) {
      const [, id, action] = runMatch;
      if (method === "GET" && action === "why") {
        const result = await hubFetch(`/v1/runs/${id}/why`);
        return sendJson(res, result.status, result.data);
      }
      if (method === "POST" && action === "cancel") {
        const result = await hubFetch(`/v1/runs/${id}/cancel`, { method: "POST" });
        return sendJson(res, result.status, result.data);
      }
    }

    const ruleMatch = /^\/api\/rules\/([^/]+)\/(run|pause|resume)$/.exec(pathname);
    if (method === "POST" && ruleMatch) {
      const raw = await readBody(req);
      const result = await hubFetch(`/v1/rules/${ruleMatch[1]}/${ruleMatch[2]}`, {
        method: "POST",
        body: raw || "{}",
      });
      return sendJson(res, result.status, result.data);
    }

    sendJson(res, 404, { error: "未知接口" });
  } catch (err) {
    sendJson(res, err.statusCode || 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Agent Autoloop 控制台已启动：http://${HOST}:${PORT}`);
  console.log(`数据目录：${HOME}`);
  if (loadFeishuInboundConfig().enabled && loadConfig()?.channels?.feishu?.user) {
    startFeishuInbound();
  }
});

let shuttingDown = false;
async function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopFeishuInbound().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on("SIGINT", () => void gracefulShutdown());
process.on("SIGTERM", () => void gracefulShutdown());
