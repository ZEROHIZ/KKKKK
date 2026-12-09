/**
 * 飞书长连接（im.message.receive_v1）反向收消息与自动派活模块。
 * 核心职责：
 * 1. 基于官方 lark-cli 本地共享事件总线消费 im.message.receive_v1 事件（无需公网 IP，与中台卡片回调长连接平滑共存）。
 * 2. 管理 .autoloop/feishu-inbound.json 配置与严格白名单校验（默认仅接受已绑定 owner open_id 的私聊指令，可选群聊 @ 触发）。
 * 3. 解析普通消息与快捷指令（@botId、/bot、/team、/meeting、/status、/help），默认派发给画布主节点，并把派发回执直接回复到飞书会话。
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { findOnPath } from "./cli-discovery.mjs";
import {
  HOME,
  dispatchBotTask,
  hubFetch,
  loadConfig,
  loadRulesObj,
  startGroupMeeting,
  writeTextAtomic,
} from "./hub.mjs";
import { compileAndApplyWorkspace, loadOrBootstrapWorkspace } from "./workspace.mjs";

export const FEISHU_INBOUND_FILE = join(HOME, "feishu-inbound.json");
const MAX_RECENT = 30;
const MAX_SEEN_IDS = 500;
const POWERSHELL = join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

const seenMessageIds = new Set();
const recentMessages = [];

const runtime = {
  wantRunning: false,
  running: false,
  connected: false,
  pid: null,
  startedAt: null,
  lastEventAt: null,
  lastError: null,
  child: null,
  reconnectTimer: null,
  stoppingPromise: null,
};

function recordMessage(entry) {
  recentMessages.unshift({
    at: new Date().toISOString(),
    ...entry,
  });
  if (recentMessages.length > MAX_RECENT) recentMessages.length = MAX_RECENT;
}

function trackSeenMessage(messageId) {
  if (!messageId) return false;
  if (seenMessageIds.has(messageId)) return true;
  seenMessageIds.add(messageId);
  if (seenMessageIds.size > MAX_SEEN_IDS) {
    const oldest = seenMessageIds.values().next().value;
    if (oldest) seenMessageIds.delete(oldest);
  }
  return false;
}

function resolveLarkCommand(args = []) {
  const larkPath = findOnPath("lark-cli") || "lark-cli";
  if (process.platform === "win32" && /\.cmd$/i.test(larkPath) && existsSync(larkPath)) {
    try {
      const shim = readFileSync(larkPath, "utf8");
      const entry = /"%(?:dp0%|~dp0)\\?([^"\r\n]+\.(?:[cm]?js|exe))"\s+%\*/i.exec(shim);
      if (entry) {
        if (/\.exe$/i.test(entry[1])) {
          return [resolve(dirname(larkPath), entry[1]), args];
        }
        const adjNode = join(dirname(larkPath), "node.exe");
        return [existsSync(adjNode) ? adjNode : process.execPath, [resolve(dirname(larkPath), entry[1]), ...args]];
      }
    } catch {
      /* fallback below */
    }
  }
  if (process.platform === "win32" && /\.ps1$/i.test(larkPath)) {
    return [POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", larkPath, ...args]];
  }
  return [larkPath, args];
}

function normalizeSenderList(raw, fallbackOwner) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\s,，;；\r\n]+/)
      : [];
  const cleaned = [...new Set(items.map((s) => String(s || "").trim()).filter(Boolean))];
  if (!cleaned.length && fallbackOwner) cleaned.push(fallbackOwner);
  return cleaned;
}

export function loadFeishuInboundConfig() {
  const hubCfg = loadConfig();
  const ownerUser = String(hubCfg?.channels?.feishu?.user || "").trim();
  const feishuBound = Boolean(ownerUser);

  const defaults = {
    enabled: feishuBound,
    allowSenders: ownerUser ? [ownerUser] : [],
    allowGroup: false,
    defaultTargetType: "canvas-leader",
    defaultTargetId: "",
    replyAck: true,
    continuousChat: true,
    chatEpoch: 1,
  };

  if (!existsSync(FEISHU_INBOUND_FILE)) return defaults;
  try {
    const raw = JSON.parse(readFileSync(FEISHU_INBOUND_FILE, "utf8"));
    const epoch = Number(raw.chatEpoch);
    return {
      enabled: raw.enabled === undefined ? defaults.enabled : Boolean(raw.enabled),
      allowSenders: normalizeSenderList(raw.allowSenders, ownerUser),
      allowGroup: Boolean(raw.allowGroup),
      defaultTargetType: raw.defaultTargetType === "bot" ? "bot" : "canvas-leader",
      defaultTargetId: typeof raw.defaultTargetId === "string" ? raw.defaultTargetId.trim() : "",
      replyAck: raw.replyAck === undefined ? true : Boolean(raw.replyAck),
      continuousChat: raw.continuousChat === undefined ? true : Boolean(raw.continuousChat),
      chatEpoch: Number.isInteger(epoch) && epoch >= 1 ? epoch : 1,
    };
  } catch {
    return defaults;
  }
}

export function saveFeishuInboundConfig(patch = {}) {
  const current = loadFeishuInboundConfig();
  const hubCfg = loadConfig();
  const ownerUser = String(hubCfg?.channels?.feishu?.user || "").trim();
  const nextEpoch = patch.chatEpoch === undefined ? current.chatEpoch : Number(patch.chatEpoch);

  const next = {
    enabled: patch.enabled === undefined ? current.enabled : Boolean(patch.enabled),
    allowSenders:
      patch.allowSenders === undefined
        ? current.allowSenders
        : normalizeSenderList(patch.allowSenders, ownerUser),
    allowGroup: patch.allowGroup === undefined ? current.allowGroup : Boolean(patch.allowGroup),
    defaultTargetType:
      patch.defaultTargetType === undefined
        ? current.defaultTargetType
        : patch.defaultTargetType === "bot"
          ? "bot"
          : "canvas-leader",
    defaultTargetId:
      patch.defaultTargetId === undefined
        ? current.defaultTargetId
        : String(patch.defaultTargetId || "").trim(),
    replyAck: patch.replyAck === undefined ? current.replyAck : Boolean(patch.replyAck),
    continuousChat: patch.continuousChat === undefined ? current.continuousChat : Boolean(patch.continuousChat),
    chatEpoch: Number.isInteger(nextEpoch) && nextEpoch >= 1 ? nextEpoch : current.chatEpoch || 1,
  };
  writeTextAtomic(FEISHU_INBOUND_FILE, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function parseCanvasLeaderRuleId(ruleName) {
  const m = /^canvas:leader:([a-z0-9-]+)(?::s\d+)?$/.exec(String(ruleName || ""));
  return m ? m[1] : null;
}

/** 递增总控会话序号并重编 rules.json，使主 Agent 立即进入全新上下文对话。 */
export function startNewChiefSession() {
  const cur = loadFeishuInboundConfig();
  const nextEpoch = (cur.chatEpoch || 1) + 1;
  const saved = saveFeishuInboundConfig({ chatEpoch: nextEpoch });
  const compiled = compileAndApplyWorkspace();
  if (!compiled.ok) {
    return { ok: false, error: compiled.error || "开启新会话后重编规则失败" };
  }
  return {
    ok: true,
    chatEpoch: saved.chatEpoch,
    message: `已开启总控新会话 (#s${saved.chatEpoch})，后续飞书对话将在全新上下文中执行`,
  };
}

function collectRoutingTargets() {
  let ws = { bots: [], canvas: { nodes: [], groups: [] } };
  try {
    ws = loadOrBootstrapWorkspace();
  } catch {
    /* ignore */
  }
  let rules = {};
  try {
    rules = loadRulesObj();
  } catch {
    rules = {};
  }

  const compiledLeaders = [
    ...new Set(
      (rules.rules || [])
        .map((r) => parseCanvasLeaderRuleId(r?.name))
        .filter(Boolean),
    ),
  ];

  const botMap = new Map((ws.bots || []).map((b) => [b.id, b]));
  const leaders = compiledLeaders.map((id) => ({
    id,
    name: botMap.get(id)?.name || rules.agents?.[id]?.name || id,
  }));
  const bots = (ws.bots || []).map((b) => ({
    id: b.id,
    name: b.name || b.id,
    cwd: b.cwd || "",
  }));
  const groups = (ws.canvas?.groups || [])
    .filter((g) => g.peerChat && Array.isArray(g.botIds) && g.botIds.length >= 2)
    .map((g) => ({
      id: g.id,
      name: g.name || g.id,
    }));

  return { leaders, bots, groups };
}

export function getFeishuInboundStatus() {
  const hubCfg = loadConfig();
  const feishuBound = Boolean(hubCfg?.channels?.feishu?.user);
  const config = loadFeishuInboundConfig();
  return {
    ok: true,
    feishuBound,
    ownerUser: hubCfg?.channels?.feishu?.user || null,
    larkInstalled: Boolean(findOnPath("lark-cli")),
    config,
    status: {
      wantRunning: runtime.wantRunning,
      running: runtime.running,
      connected: runtime.connected,
      pid: runtime.pid,
      startedAt: runtime.startedAt,
      lastEventAt: runtime.lastEventAt,
      lastError: runtime.lastError,
    },
    targets: collectRoutingTargets(),
    recentMessages: [...recentMessages],
  };
}

function runLarkJson(args) {
  return new Promise((resolveRun, rejectRun) => {
    const [cmd, cmdArgs] = resolveLarkCommand(args);
    execFile(cmd, cmdArgs, { encoding: "utf8", timeout: 25_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        rejectRun(new Error((stderr || stdout || err.message || "lark-cli 调用失败").trim().slice(0, 300)));
        return;
      }
      try {
        const parsed = stdout ? JSON.parse(stdout) : { ok: true };
        if (parsed?.ok === false || parsed?.error) {
          rejectRun(new Error(parsed?.error?.message || parsed?.message || "飞书返回错误"));
          return;
        }
        resolveRun(parsed);
      } catch {
        resolveRun({ ok: true, raw: stdout });
      }
    });
  });
}

async function sendFeishuReply(event, text) {
  const cleanText = String(text || "").trim().slice(0, 2000);
  if (!cleanText) return;
  const suffix = String(event.message_id || "").slice(-12).replace(/[^a-zA-Z0-9]/g, "");
  const idemKey = `al-in-${Date.now().toString(36)}-${suffix}`.slice(0, 48);

  if (event.message_id) {
    try {
      await runLarkJson([
        "im",
        "+messages-reply",
        "--message-id",
        event.message_id,
        "--as",
        "bot",
        "--idempotency-key",
        idemKey,
        "--text",
        cleanText,
      ]);
      return;
    } catch {
      /* 回退到 chat_id 或 sender_id 直发 */
    }
  }
  if (event.chat_id) {
    await runLarkJson([
      "im",
      "+messages-send",
      "--chat-id",
      event.chat_id,
      "--as",
      "bot",
      "--idempotency-key",
      `${idemKey}-c`.slice(0, 48),
      "--text",
      cleanText,
    ]);
  }
}

function buildHelpText(targets, config) {
  const defaultTargetDesc =
    config.defaultTargetType === "bot" && config.defaultTargetId
      ? `指定 Bot（${config.defaultTargetId}）`
      : targets.leaders.length
        ? `画布主节点（${config.defaultTargetId || targets.leaders[0].name}）`
        : targets.bots.length
          ? `首个 Bot（${targets.bots[0].name}，当前尚未编译画布主节点）`
          : "暂无可用 Bot";

  const lines = [
    `【Autoloop 飞书派活指南】（当前总控会话 #s${config.chatEpoch || 1}）`,
    `• 当前默认路由：${defaultTargetDesc}`,
    "• 直接发送任务文本：默认交由上述目标执行",
    "• /new（或「新对话」）：清空总控历史包袱，开启全新对话上下文",
    "• @Bot标识 任务内容 或 /bot Bot标识 任务内容：直派给指定 Bot",
    "• /team 任务内容：显式派发给画布主节点拆解协作",
    "• /meeting 小组名或ID 议题：召开只读小组会议室",
    "• /status（或「状态」）：查看中台在线、运行中任务与待处理卡片",
    "• /help（或「帮助」）：查看本说明与可用对象",
  ];
  if (targets.leaders.length) {
    lines.push(`可用画布主节点：${targets.leaders.map((l) => `${l.name}(${l.id})`).join("、")}`);
  }
  if (targets.bots.length) {
    lines.push(`可用 Bot：${targets.bots.map((b) => `${b.name}(${b.id})`).join("、")}`);
  }
  if (targets.groups.length) {
    lines.push(`可用互聊小组：${targets.groups.map((g) => `${g.name}(${g.id})`).join("、")}`);
  }
  return lines.join("\n");
}

/**
 * 解析并执行一条飞书 im.message.receive_v1 消息。
 * 支持 { dryRun: true } 用于离线单测验证路由与门禁逻辑，不实际投递任务或外发飞书。
 */
export async function handleInboundEvent(ev, { dryRun = false } = {}) {
  if (!ev || typeof ev !== "object") return { ok: false, action: "invalid" };
  runtime.lastEventAt = new Date().toISOString();

  if (ev.sender_type === "bot") {
    return { ok: true, action: "ignored", reason: "sender-is-bot" };
  }
  const messageId = String(ev.message_id || ev.id || "").trim();
  if (!messageId) return { ok: true, action: "ignored", reason: "missing-message-id" };
  if (trackSeenMessage(messageId)) {
    return { ok: true, action: "ignored", reason: "duplicate" };
  }

  const config = loadFeishuInboundConfig();
  const hubCfg = loadConfig();
  const ownerUser = String(hubCfg?.channels?.feishu?.user || "").trim();
  const allowList = config.allowSenders.length ? config.allowSenders : ownerUser ? [ownerUser] : [];

  const senderId = String(ev.sender_id || "").trim();
  const rawContent = String(ev.content || "").trim();

  if (!senderId || !allowList.includes(senderId)) {
    recordMessage({
      messageId,
      senderId: senderId || "-",
      chatType: ev.chat_type || "p2p",
      text: rawContent.slice(0, 120),
      status: "ignored",
      detail: "拦截：非白名单发送者",
    });
    return { ok: true, action: "ignored", reason: "whitelist" };
  }

  if (ev.chat_type === "group") {
    if (!config.allowGroup) {
      recordMessage({
        messageId,
        senderId,
        chatType: "group",
        text: rawContent.slice(0, 120),
        status: "ignored",
        detail: "忽略：未开启群聊派活",
      });
      return { ok: true, action: "ignored", reason: "group-disabled" };
    }
    const hasMention = Array.isArray(ev.mentions) && ev.mentions.length > 0;
    const hasCommandPrefix = /^[@/]/.test(rawContent);
    if (!hasMention && !hasCommandPrefix) {
      recordMessage({
        messageId,
        senderId,
        chatType: "group",
        text: rawContent.slice(0, 120),
        status: "ignored",
        detail: "忽略：群消息未 @ 机器人或使用 / 指令",
      });
      return { ok: true, action: "ignored", reason: "group-no-trigger" };
    }
  }

  const text = rawContent.replace(/@_user_\d+\s*/g, "").trim();
  if (!text) {
    return { ok: true, action: "ignored", reason: "empty-text" };
  }

  const targets = collectRoutingTargets();
  const replyMaybe = async (replyText) => {
    if (!config.replyAck || dryRun) return;
    try {
      await sendFeishuReply(ev, replyText);
    } catch (err) {
      runtime.lastError = `回复飞书确认失败：${err.message}`;
    }
  };

  // 1. 内置帮助指令
  if (/^(?:\/help|帮助|\?)$/i.test(text)) {
    const helpMsg = buildHelpText(targets, config);
    await replyMaybe(helpMsg);
    recordMessage({
      messageId,
      senderId,
      chatType: ev.chat_type || "p2p",
      text: text.slice(0, 120),
      status: "replied",
      target: "help",
      detail: "已返回使用说明与可用目标列表",
    });
    return { ok: true, action: "help", replyText: helpMsg };
  }

  // 1b. 开启总控新会话指令 (/new)
  if (/^(?:\/new|新对话|开启新会话)$/i.test(text)) {
    const newRes = dryRun
      ? { ok: true, chatEpoch: (config.chatEpoch || 1) + 1 }
      : startNewChiefSession();
    const replyText = newRes.ok
      ? `✅ 已开启总控新对话（会话 #s${newRes.chatEpoch}），后续指令将在全新上下文中交流。`
      : `开启新会话失败：${newRes.error || "未知错误"}`;
    await replyMaybe(replyText);
    recordMessage({
      messageId,
      senderId,
      chatType: ev.chat_type || "p2p",
      text: text.slice(0, 120),
      status: newRes.ok ? "replied" : "error",
      target: `session:s${newRes.chatEpoch || config.chatEpoch || 1}`,
      detail: replyText,
    });
    return { ok: newRes.ok, action: "new-session", chatEpoch: newRes.chatEpoch, replyText };
  }

  // 2. 内置状态查询指令
  if (/^(?:\/status|状态)$/i.test(text)) {
    let statusMsg = "中台当前离线或未启动。";
    if (!dryRun) {
      const stateRes = await hubFetch("/v1/state");
      if (stateRes.ok && stateRes.data) {
        const s = stateRes.data;
        const activeRuns = (s.runs || []).filter((r) => r.state === "running" || r.state === "waiting").length;
        const openCards = (s.cards || []).filter((c) => c.state === "open").length;
        const onlineAgents = (s.agents || []).filter((a) => a.online).length;
        statusMsg = `【中台运行状态】\n• 在线节点：${onlineAgents} 个\n• 进行中/等待拍板任务：${activeRuns} 条\n• 待处理卡片：${openCards} 张`;
      }
    } else {
      statusMsg = "【dry-run】状态查询成功";
    }
    await replyMaybe(statusMsg);
    recordMessage({
      messageId,
      senderId,
      chatType: ev.chat_type || "p2p",
      text: text.slice(0, 120),
      status: "replied",
      target: "status",
      detail: statusMsg.replace(/\s+/g, " ").slice(0, 120),
    });
    return { ok: true, action: "status", replyText: statusMsg };
  }

  // 3. /meeting <小组ID或名称> <议题>
  const mtgMatch = /^\/meeting(?:\s+([^\s]+)(?:\s+([\s\S]+))?)?$/i.exec(text);
  if (mtgMatch) {
    const groupQuery = (mtgMatch[1] || "").trim();
    const topic = (mtgMatch[2] || "").trim();
    const matchedGroup = targets.groups.find(
      (g) => g.id.toLowerCase() === groupQuery.toLowerCase() || g.name.toLowerCase() === groupQuery.toLowerCase(),
    );
    if (!matchedGroup || !topic) {
      const errMsg = !targets.groups.length
        ? "当前尚未在画布编译开启「组内互相沟通」的小组。"
        : `用法：/meeting <小组ID或名称> <会议议题>\n可选小组：${targets.groups.map((g) => `${g.name}(${g.id})`).join("、")}`;
      await replyMaybe(errMsg);
      recordMessage({
        messageId,
        senderId,
        chatType: ev.chat_type || "p2p",
        text: text.slice(0, 120),
        status: "error",
        target: "meeting",
        detail: errMsg,
      });
      return { ok: false, action: "meeting", error: errMsg };
    }
    if (dryRun) {
      return { ok: true, action: "meeting", groupId: matchedGroup.id, topic };
    }
    const res = await startGroupMeeting({ groupId: matchedGroup.id, topic });
    const reply = res.ok
      ? `已召集只读小组「${matchedGroup.name}」开会（${res.eventType}）\n议题：${topic.slice(0, 120)}`
      : `发起小组会议失败：${res.error || "未知错误"}`;
    await replyMaybe(reply);
    recordMessage({
      messageId,
      senderId,
      chatType: ev.chat_type || "p2p",
      text: text.slice(0, 120),
      status: res.ok ? "dispatched" : "error",
      target: `meeting:${matchedGroup.id}`,
      detail: reply.replace(/\s+/g, " ").slice(0, 140),
    });
    return { ok: res.ok, action: "meeting", groupId: matchedGroup.id, result: res };
  }

  // 4. @botId <任务> 或 /bot <botId> <任务>
  const botMatch = /^@([a-z0-9-]+)\s+([\s\S]+)$/i.exec(text) || /^\/bot\s+([a-z0-9-]+)\s+([\s\S]+)$/i.exec(text);
  if (botMatch) {
    const reqBotId = botMatch[1].trim().toLowerCase();
    const taskText = botMatch[2].trim();
    const bot = targets.bots.find((b) => b.id.toLowerCase() === reqBotId);
    if (!bot) {
      const errMsg = `找不到 Bot「${reqBotId}」。当前可用：${targets.bots.map((b) => `${b.name}(${b.id})`).join("、") || "无"}`;
      await replyMaybe(errMsg);
      recordMessage({
        messageId,
        senderId,
        chatType: ev.chat_type || "p2p",
        text: text.slice(0, 120),
        status: "error",
        target: reqBotId,
        detail: errMsg,
      });
      return { ok: false, action: "bot", error: errMsg };
    }
    if (dryRun) {
      return { ok: true, action: "bot", botId: bot.id, task: taskText };
    }
    const res = await dispatchBotTask({
      mode: "bot",
      botId: bot.id,
      cwd: bot.cwd,
      title: `飞书派活：${taskText.split(/\r?\n/)[0].slice(0, 40)}`,
      task: taskText,
    });
    const reply = res.ok
      ? `已派发给 Bot「${bot.name}」(${bot.id}) 处理。\n工作目录：${bot.cwd || "默认"}\n关键决策将通过飞书卡片通知你。`
      : `派发失败：${res.error || "未知错误"}`;
    await replyMaybe(reply);
    recordMessage({
      messageId,
      senderId,
      chatType: ev.chat_type || "p2p",
      text: text.slice(0, 120),
      status: res.ok ? "dispatched" : "error",
      target: `bot:${bot.id}`,
      detail: reply.replace(/\s+/g, " ").slice(0, 140),
    });
    return { ok: res.ok, action: "bot", botId: bot.id, result: res };
  }

  // 5. /team <任务> 或 普通消息按默认路由派发
  const teamCmd = /^\/team\s+([\s\S]+)$/i.exec(text);
  const taskBody = teamCmd ? teamCmd[1].trim() : text;
  const forceTeam = Boolean(teamCmd);

  let mode = "canvas-team";
  let targetBotId = "";
  let targetLeaderId = "";
  let targetLabel = "";
  let targetCwd = "";

  if (!forceTeam && config.defaultTargetType === "bot") {
    const pickedBot =
      targets.bots.find((b) => b.id === config.defaultTargetId) || targets.bots[0] || null;
    if (pickedBot) {
      mode = "bot";
      targetBotId = pickedBot.id;
      targetLabel = `Bot「${pickedBot.name}」(${pickedBot.id})`;
      targetCwd = pickedBot.cwd;
    }
  } else {
    const pickedLeader =
      targets.leaders.find((l) => l.id === config.defaultTargetId) || targets.leaders[0] || null;
    if (pickedLeader) {
      mode = "canvas-team";
      targetLeaderId = pickedLeader.id;
      targetLabel = `画布主节点「${pickedLeader.name}」(${pickedLeader.id})`;
    } else if (!forceTeam && targets.bots.length > 0) {
      const fallbackBot = targets.bots[0];
      mode = "bot";
      targetBotId = fallbackBot.id;
      targetLabel = `Bot「${fallbackBot.name}」(${fallbackBot.id})`;
      targetCwd = fallbackBot.cwd;
    }
  }

  if (!targetBotId && !targetLeaderId) {
    const errMsg = forceTeam
      ? "尚未在画布中连接并编译主节点（Leader），请先在控制台「无限画布团队」保存并编译团队规则。"
      : "当前还没有创建任何可用 Bot，请先在控制台创建一个 Bot 卡片。";
    await replyMaybe(errMsg);
    recordMessage({
      messageId,
      senderId,
      chatType: ev.chat_type || "p2p",
      text: text.slice(0, 120),
      status: "error",
      target: forceTeam ? "team" : "default",
      detail: errMsg,
    });
    return { ok: false, action: "default", error: errMsg };
  }

  if (dryRun) {
    return {
      ok: true,
      action: mode,
      botId: targetBotId || undefined,
      leaderId: targetLeaderId || undefined,
      task: taskBody,
    };
  }

  const res = await dispatchBotTask({
    mode,
    botId: targetBotId || undefined,
    leaderId: targetLeaderId || undefined,
    cwd: targetCwd || undefined,
    subject: mode === "canvas-team" && config.continuousChat ? `feishu-chat-s${config.chatEpoch || 1}` : undefined,
    title: `飞书派活：${taskBody.split(/\r?\n/)[0].slice(0, 40)}`,
    task: taskBody,
  });
  const reply = res.ok
    ? `已接收飞书指令，派发给 ${targetLabel} 处理。\n完成后或遇到需拍板事项将通过飞书卡片通知你。`
    : `派发失败：${res.error || "未知错误"}`;
  await replyMaybe(reply);
  recordMessage({
    messageId,
    senderId,
    chatType: ev.chat_type || "p2p",
    text: text.slice(0, 120),
    status: res.ok ? "dispatched" : "error",
    target: targetLeaderId ? `leader:${targetLeaderId}` : `bot:${targetBotId}`,
    detail: reply.replace(/\s+/g, " ").slice(0, 140),
  });
  return { ok: res.ok, action: mode, result: res };
}

function attachLineReader(stream, onLine) {
  let buf = "";
  stream.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) onLine(trimmed);
    }
  });
}

function spawnConsumerLoop() {
  if (!runtime.wantRunning || runtime.child) return;

  const [cmd, cmdArgs] = resolveLarkCommand(["event", "consume", "im.message.receive_v1", "--as", "bot"]);
  let child;
  try {
    child = spawn(cmd, cmdArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    runtime.running = false;
    runtime.connected = false;
    runtime.lastError = `启动飞书消息监听失败：${err.message}`;
    scheduleReconnect(15_000);
    return;
  }

  runtime.child = child;
  runtime.running = true;
  runtime.connected = false;
  runtime.pid = child.pid || null;
  runtime.startedAt = new Date().toISOString();
  runtime.lastError = null;

  let conflict = false;

  attachLineReader(child.stderr, (line) => {
    if (/ready event_key=im\.message\.receive_v1/i.test(line) || /feishu-websocket:\s*connected/i.test(line)) {
      runtime.connected = true;
      runtime.lastError = null;
    } else if (/another event bus is already connected/i.test(line)) {
      conflict = true;
      runtime.connected = false;
      runtime.lastError = "检测到另一条同应用事件总线占线，等待 60 秒后重连";
    } else if (/error|failed|denied|scope|unauthorized/i.test(line)) {
      runtime.lastError = line.slice(0, 240);
    }
  });

  attachLineReader(child.stdout, (line) => {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    void handleInboundEvent(ev).catch((err) => {
      runtime.lastError = `处理飞书消息异常：${err.message}`;
    });
  });

  child.on("error", (err) => {
    runtime.lastError = `飞书监听进程错误：${err.message}`;
  });

  child.on("close", () => {
    if (runtime.child === child) runtime.child = null;
    runtime.running = false;
    runtime.connected = false;
    runtime.pid = null;
    if (runtime.wantRunning) {
      scheduleReconnect(conflict ? 60_000 : 8_000);
    }
  });
}

function scheduleReconnect(delayMs) {
  if (runtime.reconnectTimer) clearTimeout(runtime.reconnectTimer);
  runtime.reconnectTimer = setTimeout(() => {
    runtime.reconnectTimer = null;
    if (runtime.wantRunning) spawnConsumerLoop();
  }, delayMs);
}

export function startFeishuInbound() {
  const hubCfg = loadConfig();
  if (!hubCfg?.channels?.feishu?.user) {
    return { ok: false, error: "尚未在控制台绑定飞书通道，无法启动飞书收消息监听" };
  }
  if (!findOnPath("lark-cli")) {
    runtime.lastError = "本机 PATH 未找到 lark-cli";
    return { ok: false, error: "本机 PATH 未找到 lark-cli" };
  }
  if (runtime.reconnectTimer) {
    clearTimeout(runtime.reconnectTimer);
    runtime.reconnectTimer = null;
  }
  runtime.wantRunning = true;
  if (!runtime.child) {
    spawnConsumerLoop();
  }
  return { ok: true, status: getFeishuInboundStatus().status };
}

export async function stopFeishuInbound() {
  runtime.wantRunning = false;
  if (runtime.reconnectTimer) {
    clearTimeout(runtime.reconnectTimer);
    runtime.reconnectTimer = null;
  }
  const child = runtime.child;
  if (!child) {
    runtime.running = false;
    runtime.connected = false;
    runtime.pid = null;
    return { ok: true };
  }
  if (runtime.stoppingPromise) return runtime.stoppingPromise;

  runtime.stoppingPromise = new Promise((resolveStop) => {
    const forceTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolveStop({ ok: true });
    }, 2200);

    child.once("close", () => {
      clearTimeout(forceTimer);
      resolveStop({ ok: true });
    });

    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }).finally(() => {
    runtime.stoppingPromise = null;
  });

  return runtime.stoppingPromise;
}

export async function restartFeishuInbound() {
  await stopFeishuInbound();
  const cfg = loadFeishuInboundConfig();
  if (!cfg.enabled) {
    return { ok: true, status: getFeishuInboundStatus().status };
  }
  return startFeishuInbound();
}

