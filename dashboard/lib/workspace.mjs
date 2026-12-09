/**
 * Bot 卡片工作区与无限画布团队拓扑持久化及规则编译模块。
 * 核心职责：
 * 1. 读写与原子保存 .autoloop/workspace.json（Bot 卡片清单 + 画布节点/连线/协作分组），首次缺失时从现有 rules.json 自动引导。
 * 2. 将 workspace.json 编译为严格符合 protocol/rules.ts 规范的 rules.json（不向 agents 注入未定义字段，保留用户独立规则）；为 DSH / Claude / Codex / ACP Bot 按需生成 --patch、隔离插件 profile 与独立网络代理包装器。
 * 3. 编译方案 A 三层统一会话架构（统一走 local 来源）：顶层总控连续对话兼同上下文验收与二级请示裁决（支持 /new 切换会话代次 s1/s2...）；中间层组长按任务 subject 隔离续接且遇不确定删改先请示总控；叶子下属单次独立会话；只读小组会议室单跳执行。保存前通过 agent-autoloop check 强校验。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeProxyConfig } from "./bot-env-runner.mjs";
import {
  BOT_ENV_RUNNER_PATH,
  DSH_WRAPPER_PATH,
  ensureDshBotWrapper,
  ensureGenericEnvBotWrapper,
  removeDshBotWrapper,
  removeGenericEnvBotWrapper,
} from "./cli-discovery.mjs";
import {
  DECISIONS_FILE,
  HOME,
  loadConfig,
  loadRulesObj,
  REPO_ROOT,
  validateAndSaveRules,
  writeTextAtomic,
} from "./hub.mjs";

export const WORKSPACE_FILE = join(HOME, "workspace.json");

const ID_RE = /^[a-z][a-z0-9-]*$/;
const PKG_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;
const ACCESS_SET = new Set(["read", "edit", "full"]);
const VISIBILITY_SET = new Set(["leader-summary", "full-shared", "blind-only"]);

function defaultCwd() {
  return join(HOME, "try");
}

function defaultRolePrompt(name) {
  return `你是「${name}」，请按任务要求在指定工作目录高质量完成开发、调研或排查工作，并在结束前核验结果。`;
}

function clamp(num, min, max) {
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function sanitizeGroupSeg(rawId, usedSet) {
  let seg = String(rawId || "grp")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!seg || !/^[a-z]/.test(seg)) seg = `g${seg ? `-${seg}` : ""}`;
  seg = seg.slice(0, 16).replace(/-+$/, "") || "g";
  let candidate = seg;
  let n = 2;
  while (usedSet.has(candidate)) {
    const suffix = `-${n++}`;
    candidate = `${seg.slice(0, 16 - suffix.length)}${suffix}`;
  }
  usedSet.add(candidate);
  return candidate;
}

/** 从已有 rules.json 引导初始化 workspace.json，确保原有 Agent 立即以 Bot 卡片呈现。 */
export function bootstrapWorkspaceFromRules() {
  let rules = {};
  try {
    rules = loadRulesObj();
  } catch {
    rules = {};
  }
  const agents = rules?.agents && typeof rules.agents === "object" ? rules.agents : {};
  const rulesList = Array.isArray(rules?.rules) ? rules.rules : [];

  const bots = Object.entries(agents).map(([id, agent]) => {
    const matchedRule = rulesList.find((r) => r?.to === id && typeof r?.cwd === "string" && r.cwd.trim());
    const cwd = matchedRule?.cwd || defaultCwd();
    const bot = {
      id,
      name: String(agent?.name || id).trim() || id,
      use: String(agent?.use || "acp").trim() || "acp",
      cwd,
      rolePrompt: defaultRolePrompt(agent?.name || id),
      access: ACCESS_SET.has(agent?.access) ? agent.access : "edit",
    };
    if (Array.isArray(agent?.command) && agent.command.length) bot.command = [...agent.command];
    if (typeof agent?.program === "string" && agent.program.trim()) bot.program = agent.program.trim();
    if (typeof agent?.model === "string" && agent.model.trim()) bot.model = agent.model.trim();
    if (typeof agent?.effort === "string" && agent.effort.trim()) bot.effort = agent.effort.trim();
    if (Number.isInteger(agent?.maxActive) && agent.maxActive > 0) bot.maxActive = agent.maxActive;
    if (typeof agent?.fallback === "string" && agent.fallback.trim()) bot.fallback = agent.fallback.trim();
    return bot;
  });

  const ws = {
    bots,
    canvas: {
      viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [],
      edges: [],
      groups: [],
    },
  };
  saveWorkspaceAtomic(ws);
  return ws;
}

export function loadOrBootstrapWorkspace() {
  if (!existsSync(WORKSPACE_FILE)) {
    return bootstrapWorkspaceFromRules();
  }
  try {
    const raw = JSON.parse(readFileSync(WORKSPACE_FILE, "utf8"));
    return normalizeWorkspace(raw);
  } catch {
    return bootstrapWorkspaceFromRules();
  }
}

export function saveWorkspaceAtomic(workspace) {
  const normalized = normalizeWorkspace(workspace);
  writeTextAtomic(WORKSPACE_FILE, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

export function normalizeWorkspace(input) {
  const raw = input && typeof input === "object" ? input : {};
  const rawBots = Array.isArray(raw.bots) ? raw.bots : [];
  const seenBotIds = new Set();
  const bots = [];

  for (const item of rawBots) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "").trim();
    if (!ID_RE.test(id)) {
      throw new Error(`Bot 编号「${id || "(空)"}」无效：只能用小写字母开头，含小写字母、数字和短横线（-）`);
    }
    if (seenBotIds.has(id)) {
      throw new Error(`Bot 编号「${id}」重复`);
    }
    seenBotIds.add(id);

    const name = String(item.name || id).trim() || id;
    const use = String(item.use || "acp").trim();
    if (!ID_RE.test(use)) {
      throw new Error(`Bot「${id}」的引擎类型 use「${use}」格式不正确`);
    }
    const cwd = String(item.cwd || "").trim() || defaultCwd();
    const rolePrompt = typeof item.rolePrompt === "string" ? item.rolePrompt.trim() : "";

    const bot = {
      id,
      name,
      use,
      cwd,
      rolePrompt: rolePrompt || defaultRolePrompt(name),
      access: ACCESS_SET.has(item.access) ? item.access : "edit",
    };

    if (Array.isArray(item.command)) {
      const cmd = item.command.map((s) => String(s ?? "").trim()).filter(Boolean);
      if (cmd.length) bot.command = cmd;
    } else if (typeof item.command === "string" && item.command.trim()) {
      const cmd = item.command.trim().split(/\s+/).filter(Boolean);
      if (cmd.length) bot.command = cmd;
    }
    if (use === "command" && (!bot.command || !bot.command.length)) {
      throw new Error(`Bot「${id}」使用 command 引擎时必须填写命令行（command）`);
    }

    if (typeof item.program === "string" && item.program.trim()) {
      bot.program = item.program.trim();
    }
    if (typeof item.model === "string" && item.model.trim()) {
      bot.model = item.model.trim();
    }
    if (typeof item.effort === "string" && item.effort.trim()) {
      bot.effort = item.effort.trim();
    }
    if (item.maxActive !== undefined && item.maxActive !== null && item.maxActive !== "") {
      const num = Number(item.maxActive);
      if (!Number.isInteger(num) || num <= 0) {
        throw new Error(`Bot「${id}」的 maxActive 必须是正整数`);
      }
      bot.maxActive = num;
    }
    if (typeof item.fallback === "string" && item.fallback.trim()) {
      bot.fallback = item.fallback.trim();
    }
    if (use === "dsh" && Array.isArray(item.dshPlugins)) {
      const cleanPlugs = [
        ...new Set(
          item.dshPlugins
            .map((p) => String(p || "").trim())
            .filter((p) => p && PKG_RE.test(p)),
        ),
      ];
      if (cleanPlugs.length) bot.dshPlugins = cleanPlugs;
    }
    const { proxyMode, proxyUrl } = normalizeProxyConfig({
      proxyMode: item.proxyMode,
      proxyUrl: item.proxyUrl,
    });
    if (proxyMode !== "inherit") {
      bot.proxyMode = proxyMode;
      if (proxyMode === "custom" && proxyUrl) bot.proxyUrl = proxyUrl;
    }
    bots.push(bot);
  }

  // 清理无效 fallback（指向不存在或自身）
  for (const bot of bots) {
    if (bot.fallback && (bot.fallback === bot.id || !seenBotIds.has(bot.fallback))) {
      delete bot.fallback;
    }
  }

  const rawCanvas = raw.canvas && typeof raw.canvas === "object" ? raw.canvas : {};
  const rawVp = rawCanvas.viewport && typeof rawCanvas.viewport === "object" ? rawCanvas.viewport : {};
  const viewport = {
    x: Number.isFinite(Number(rawVp.x)) ? Math.round(Number(rawVp.x)) : 0,
    y: Number.isFinite(Number(rawVp.y)) ? Math.round(Number(rawVp.y)) : 0,
    zoom: Number(clamp(Number(rawVp.zoom || 1), 0.25, 3).toFixed(3)),
  };

  const nodeById = new Map();
  for (const n of Array.isArray(rawCanvas.nodes) ? rawCanvas.nodes : []) {
    if (!n || typeof n !== "object") continue;
    const botId = String(n.botId || "").trim();
    if (!seenBotIds.has(botId) || nodeById.has(botId)) continue;
    nodeById.set(botId, {
      botId,
      x: Number.isFinite(Number(n.x)) ? Math.round(Number(n.x)) : 0,
      y: Number.isFinite(Number(n.y)) ? Math.round(Number(n.y)) : 0,
      role: n.role === "leader" ? "leader" : "worker",
    });
  }
  const nodes = [...nodeById.values()];

  const seenEdgeKeys = new Set();
  const edges = [];
  for (const e of Array.isArray(rawCanvas.edges) ? rawCanvas.edges : []) {
    if (!e || typeof e !== "object") continue;
    const from = String(e.from || "").trim();
    const to = String(e.to || "").trim();
    const kind = e.kind === "report" ? "report" : "delegate";
    if (!from || !to || from === to || !nodeById.has(from) || !nodeById.has(to)) continue;
    const dedupeKey = `${from}->${to}:${kind}`;
    if (seenEdgeKeys.has(dedupeKey)) continue;
    seenEdgeKeys.add(dedupeKey);
    edges.push({
      id: String(e.id || `edge-${from}-${to}-${kind}`),
      from,
      to,
      kind,
    });
  }

  const groups = [];
  const seenGroupIds = new Set();
  for (const g of Array.isArray(rawCanvas.groups) ? rawCanvas.groups : []) {
    if (!g || typeof g !== "object") continue;
    let id = String(g.id || `grp-${groups.length + 1}`).trim() || `grp-${groups.length + 1}`;
    while (seenGroupIds.has(id)) id = `${id}-${groups.length + 1}`;
    seenGroupIds.add(id);

    const botIds = [
      ...new Set(
        (Array.isArray(g.botIds) ? g.botIds : [])
          .map((bid) => String(bid || "").trim())
          .filter((bid) => nodeById.has(bid)),
      ),
    ];
    const peerChat = Boolean(g.peerChat);
    const rawLeader = typeof g.groupLeaderId === "string" ? g.groupLeaderId.trim() : "";
    const groupLeaderId = botIds.includes(rawLeader) ? rawLeader : peerChat && botIds.length > 0 ? botIds[0] : "";
    const visibilityMode = VISIBILITY_SET.has(g.visibilityMode) ? g.visibilityMode : "leader-summary";
    groups.push({
      id,
      name: String(g.name || `协作小组 ${groups.length + 1}`).trim() || `协作小组 ${groups.length + 1}`,
      x: Number.isFinite(Number(g.x)) ? Math.round(Number(g.x)) : 0,
      y: Number.isFinite(Number(g.y)) ? Math.round(Number(g.y)) : 0,
      width: Number.isFinite(Number(g.width)) ? Math.max(160, Math.round(Number(g.width))) : 360,
      height: Number.isFinite(Number(g.height)) ? Math.max(120, Math.round(Number(g.height))) : 240,
      botIds,
      peerChat,
      groupLeaderId,
      visibilityMode,
      maxPeerRounds: Math.round(clamp(Number(g.maxPeerRounds ?? 3), 1, 10)),
    });
  }

  return {
    bots,
    canvas: { viewport, nodes, edges, groups },
  };
}

function buildStrictAgentEntry(bot, workerName, allBotIds) {
  // 严格遵循 protocol/rules.ts 允许的字段列表，绝不写入 cwd / rolePrompt / proxyMode 等非标准字段
  const agent = {
    name: bot.name,
    worker: workerName,
    use: bot.use,
  };
  if (Array.isArray(bot.command) && bot.command.length) {
    agent.command = [...bot.command];
  } else if (bot.use === "acp") {
    agent.command = ["agy", "acp"];
  }

  const hasCustomProxy = bot.proxyMode === "direct" || bot.proxyMode === "custom";
  if (bot.use === "dsh") {
    removeGenericEnvBotWrapper(bot.id);
    const hasCustomPlugins = Array.isArray(bot.dshPlugins) && bot.dshPlugins.length > 0;
    if (bot.model || bot.effort || hasCustomPlugins || hasCustomProxy) {
      const { wrapperPath } = ensureDshBotWrapper({
        botId: bot.id,
        model: bot.model,
        effort: bot.effort,
        plugins: bot.dshPlugins,
        proxyMode: bot.proxyMode,
        proxyUrl: bot.proxyUrl,
        baseProgram: bot.program,
      });
      agent.program = wrapperPath;
    } else {
      removeDshBotWrapper(bot.id);
      if (bot.program) agent.program = bot.program;
      else if (existsSync(DSH_WRAPPER_PATH)) agent.program = DSH_WRAPPER_PATH;
    }
  } else if (bot.use === "claude" || bot.use === "codex") {
    removeDshBotWrapper(bot.id);
    if (hasCustomProxy) {
      const { wrapperPath } = ensureGenericEnvBotWrapper({
        botId: bot.id,
        defaultBin: bot.use,
        baseProgram: bot.program,
        proxyMode: bot.proxyMode,
        proxyUrl: bot.proxyUrl,
      });
      agent.program = wrapperPath;
    } else {
      removeGenericEnvBotWrapper(bot.id);
      if (bot.program) agent.program = bot.program;
    }
  } else {
    removeDshBotWrapper(bot.id);
    removeGenericEnvBotWrapper(bot.id);
    if (hasCustomProxy && Array.isArray(agent.command) && agent.command.length) {
      agent.command = [
        process.execPath,
        BOT_ENV_RUNNER_PATH,
        "--mode",
        bot.proxyMode,
        ...(bot.proxyMode === "custom" && bot.proxyUrl ? ["--url", bot.proxyUrl] : []),
        "--",
        ...agent.command,
      ];
    }
    if (bot.program) agent.program = bot.program;
  }
  if (bot.model) agent.model = bot.model;
  if (bot.effort) agent.effort = bot.effort;
  if (bot.access && ACCESS_SET.has(bot.access)) agent.access = bot.access;
  if (Number.isInteger(bot.maxActive) && bot.maxActive > 0) agent.maxActive = bot.maxActive;
  if (bot.fallback && bot.fallback !== bot.id && allBotIds.has(bot.fallback)) {
    agent.fallback = bot.fallback;
  }
  return agent;
}

function decisionsGuidance() {
  return (
    `执行前先阅读资料文件（context）中的事件 summary 与 detail，并优先查阅全局长期授权记忆 ${DECISIONS_FILE}` +
    `（若当前工作目录存在 docs/decisions.md 也一并阅读遵守）。`
  );
}

function readSessionPrefs() {
  const file = join(HOME, "feishu-inbound.json");
  if (!existsSync(file)) return { continuousChat: true, chatEpoch: 1 };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const epoch = Number(raw?.chatEpoch);
    return {
      continuousChat: raw?.continuousChat === undefined ? true : Boolean(raw.continuousChat),
      chatEpoch: Number.isInteger(epoch) && epoch >= 1 ? epoch : 1,
    };
  } catch {
    return { continuousChat: true, chatEpoch: 1 };
  }
}

/**
 * 将工作区（Bot 卡片 + 无限画布拓扑）编译为 rules.json 对象。
 * 保留所有用户独立规则（非 bot:* / canvas:* 前缀）。
 */
export function compileWorkspaceToRules(workspace, existingRules, workerName) {
  const ws = normalizeWorkspace(workspace);
  const next = structuredClone(existingRules && typeof existingRules === "object" ? existingRules : {});
  const resolvedWorker =
    String(workerName || "").trim() ||
    loadConfig()?.worker?.name ||
    Object.values(next.agents || {})[0]?.worker ||
    "this-machine";

  next.sources = {
    local: { name: "本机" },
    ...(next.sources || {}),
    team: { name: "团队协作" },
  };
  next.channels = next.channels && typeof next.channels === "object" ? next.channels : {};
  next.elsewhere = Array.isArray(next.elsewhere) ? next.elsewhere : [];

  const existingRulesList = Array.isArray(next.rules) ? next.rules : [];
  const preservedRules = existingRulesList.filter(
    (r) => typeof r?.name === "string" && !r.name.startsWith("bot:") && !r.name.startsWith("canvas:"),
  );

  // 收集被保留规则及 elsewhere 引用的旧 Agent（避免删除 Bot 时误伤已有独立规则）
  const referencedOldAgents = new Set();
  for (const r of preservedRules) {
    if (typeof r?.to === "string") referencedOldAgents.add(r.to);
  }
  for (const t of next.elsewhere) {
    if (typeof t?.to === "string") referencedOldAgents.add(t.to);
  }
  // 顺带保留 fallback 链
  const oldAgents = next.agents && typeof next.agents === "object" ? next.agents : {};
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const id of [...referencedOldAgents]) {
      const fb = oldAgents[id]?.fallback;
      if (fb && oldAgents[fb] && !referencedOldAgents.has(fb)) {
        referencedOldAgents.add(fb);
        expanded = true;
      }
    }
  }

  const nextAgents = {};
  for (const id of referencedOldAgents) {
    if (oldAgents[id]) nextAgents[id] = structuredClone(oldAgents[id]);
  }
  const botIdSet = new Set(ws.bots.map((b) => b.id));
  const botMap = new Map(ws.bots.map((b) => [b.id, b]));
  for (const bot of ws.bots) {
    nextAgents[bot.id] = buildStrictAgentEntry(bot, resolvedWorker, botIdSet);
  }
  // 清理已移除 Bot 遗留的 wrapper / autoloop-<id> profile
  const binDir = join(HOME, "bin");
  if (existsSync(binDir)) {
    for (const file of readdirSync(binDir)) {
      const m = /^dsh-bot-([a-z0-9-]+)\.ps1$/i.exec(file);
      if (m && (!botIdSet.has(m[1]) || botMap.get(m[1])?.use !== "dsh")) {
        removeDshBotWrapper(m[1]);
      }
      const gm = /^env-bot-([a-z0-9-]+)\.ps1$/i.exec(file);
      if (gm && (!botIdSet.has(gm[1]) || !["claude", "codex"].includes(botMap.get(gm[1])?.use || ""))) {
        removeGenericEnvBotWrapper(gm[1]);
      }
    }
  }
  next.agents = nextAgents;

  const generatedRules = [];

  // 1. 为每张 Bot 卡片生成单 Bot 直派规则 bot:<id>
  for (const bot of ws.bots) {
    generatedRules.push({
      name: `bot:${bot.id}`,
      when: { source: "local", types: [`bot.${bot.id}`] },
      to: bot.id,
      cwd: bot.cwd,
      parallel: 3,
      tell: "always",
      prompt: `${bot.rolePrompt}\n${decisionsGuidance()}若遇到高风险操作或需要用户拍板，按协议发出 ask 卡片。`,
    });
  }

  // 2. 编译无限画布三层统一会话与二级请示架构（统一 source: "local"）
  const { continuousChat, chatEpoch } = readSessionPrefs();
  const { nodes, edges, groups } = ws.canvas;
  const nodeMap = new Map(nodes.map((n) => [n.botId, n]));
  const delegateEdges = edges.filter((e) => e.kind === "delegate");
  const reportEdges = edges.filter((e) => e.kind === "report");

  const usedGroupSegs = new Set();
  const activePeerGroups = groups
    .filter((g) => g.peerChat && g.botIds.filter((id) => botMap.has(id)).length >= 2)
    .map((g) => {
      const members = g.botIds.filter((id) => botMap.has(id));
      const groupLeaderId = members.includes(g.groupLeaderId) ? g.groupLeaderId : members[0];
      return {
        ...g,
        seg: sanitizeGroupSeg(g.id, usedGroupSegs),
        members,
        groupLeaderId,
      };
    });

  const inboundDelegateSet = new Set(delegateEdges.map((e) => e.to));
  const outboundDelegateSet = new Set(delegateEdges.map((e) => e.from));

  const topLeaders = new Set();
  for (const node of nodes) {
    const isTopCandidate = node.role === "leader" || outboundDelegateSet.has(node.botId);
    if (isTopCandidate && !inboundDelegateSet.has(node.botId)) {
      topLeaders.add(node.botId);
    }
  }
  if (!topLeaders.size) {
    for (const node of nodes) {
      if (node.role === "leader") topLeaders.add(node.botId);
    }
  }

  const middleLeaders = new Set();
  const leafWorkers = new Set();
  for (const edge of delegateEdges) {
    const tid = edge.to;
    if (!nodeMap.has(tid) || topLeaders.has(tid)) continue;
    if (outboundDelegateSet.has(tid)) middleLeaders.add(tid);
    else leafWorkers.add(tid);
  }

  // 2a. 顶层总控主节点（单一合并规则：接飞书/UI任务 + 审下级请示 + 验收汇报；连续对话不设 parallel）
  for (const leaderId of topLeaders) {
    const leaderBot = botMap.get(leaderId);
    if (!leaderBot) continue;
    const targets = [...new Set(delegateEdges.filter((e) => e.from === leaderId).map((e) => e.to))];
    const targetLines = targets.map((tid) => {
      const tb = botMap.get(tid);
      const grpNames = activePeerGroups.filter((g) => g.members.includes(tid)).map((g) => g.name);
      const grpHint = grpNames.length ? `（位于互聊小组：${grpNames.join("、")}）` : "";
      const roleHint = middleLeaders.has(tid) ? "【项目组长】" : "【直属成员】";
      return `- ${roleHint}「${tb?.name || tid}」(${tid}) · 目录 \`${tb?.cwd || "-"}\`${grpHint}：派活事件填 \`task.${tid}\`，批复请示填 \`decision.to.${tid}\`，职责：${tb?.rolePrompt || "执行任务"}`;
    });

    const emitTypes = targets.length
      ? [...targets.flatMap((tid) => [`task.${tid}`, `decision.to.${tid}`]), "meeting.*"]
      : ["task.*", "decision.to.*", "meeting.*"];

    const targetPrompt = targetLines.length
      ? `你的直属下级如下（仅向直属下级派活或批复）：\n${targetLines.join("\n")}`
      : "你当前在画布中尚未连接下游子 Agent，可直接完成任务并输出结论。";

    const ruleName = chatEpoch > 1 ? `canvas:leader:${leaderId}:s${chatEpoch}` : `canvas:leader:${leaderId}`;
    generatedRules.push({
      name: ruleName,
      when: {
        source: "local",
        types: [`canvas.mission.${leaderId}`, `report.to.${leaderId}`, `escalate.to.${leaderId}`],
      },
      to: leaderId,
      cwd: leaderBot.cwd,
      ...(continuousChat ? { resume: true } : {}),
      emits: { source: "local", types: emitTypes },
      tell: "always",
      prompt:
        `${leaderBot.rolePrompt}\n` +
        `你是画布团队总控主节点（全局统筹 + 用户代言人）。${decisionsGuidance()}\n` +
        `${targetPrompt}\n` +
        `请按资料文件（context）中的事件类型分别处理：\n` +
        `1. 收到任务（canvas.mission.${leaderId}）：若自己能直接搞定且不需分工则直接完成；若需下级分担，为每个新任务生成简短唯一的 subject（如 t-01、proj-auth，仅含字母数字和短横线），通过回执 events 派发 \`task.<下级id>\`，写清目标与验收标准。\n` +
        `2. 收到请示（escalate.to.${leaderId}）或卡片回答（answers）：先结合你和用户的聊天前文与长期决策库判断——若你能自主拍板，直接在回执发 \`decision.to.<下级id>\`（沿用该请示的 subject，summary 写明确批复）放行或调整方案，**不打扰用户**；若确实拿不定主意或涉及 askFirst 高风险红线，按协议发 ask 卡片问用户，等用户回答后再发 \`decision.to.<下级id>\`。\n` +
        `3. 收到汇报（report.to.${leaderId}）：核对产出与验证结论；全部达标时在第一行给出完整清晰的总汇报通知用户；若发现缺漏可直接发 \`task.<下级id>\` 返工。`,
    });
  }

  // 2b. 中间层项目组长（按 subject 独立任务会话：parallel:4 + resume:true + tell:"needed"）
  for (const midId of middleLeaders) {
    const midBot = botMap.get(midId);
    if (!midBot) continue;

    const myUppers = [
      ...new Set([
        ...reportEdges.filter((e) => e.from === midId).map((e) => e.to),
        ...delegateEdges.filter((e) => e.to === midId).map((e) => e.from),
      ]),
    ];
    const directChildren = [...new Set(delegateEdges.filter((e) => e.from === midId).map((e) => e.to))];
    const myPeerGroups = activePeerGroups.filter((g) => g.members.includes(midId));

    const childLines = directChildren.map((cid) => {
      const cb = botMap.get(cid);
      const grpNames = activePeerGroups.filter((g) => g.members.includes(cid)).map((g) => g.name);
      const grpHint = grpNames.length ? `（互聊小组：${grpNames.join("、")}）` : "";
      return `- 「${cb?.name || cid}」(${cid}) · 目录 \`${cb?.cwd || "-"}\`${grpHint}：派活填 \`task.${cid}\`，批复填 \`decision.to.${cid}\`，职责：${cb?.rolePrompt || "执行子任务"}`;
    });

    const allowedTypes = [
      ...new Set([
        ...directChildren.flatMap((cid) => [`task.${cid}`, `decision.to.${cid}`]),
        ...myUppers.flatMap((uid) => [`report.to.${uid}`, `escalate.to.${uid}`]),
        ...myPeerGroups.map((g) => `meeting.${g.seg}`),
      ]),
    ];
    const primaryUpper = myUppers[0] || "";

    const peerHint = myPeerGroups.length
      ? "\n" +
        myPeerGroups
          .map(
            (g) =>
              `你同时属于只读讨论小组「${g.name}」（组长：${g.groupLeaderId}），必要评审可在回执发送 \`meeting.${g.seg}\`（单跳只读讨论）。`,
          )
          .join("\n")
      : "";

    generatedRules.push({
      name: `canvas:task:${midId}`,
      when: {
        source: "local",
        types: [`task.${midId}`, `report.to.${midId}`, `escalate.to.${midId}`, `decision.to.${midId}`],
      },
      to: midId,
      cwd: midBot.cwd,
      parallel: 4,
      resume: true,
      tell: "needed",
      ...(allowedTypes.length ? { emits: { source: "local", types: allowedTypes } } : {}),
      prompt:
        `${midBot.rolePrompt}\n` +
        `你是项目组长（负责目录：${midBot.cwd}），按当前任务上下文推进（不要直接弹 ask 卡片打扰用户，不确定请示上级总控）。${decisionsGuidance()}\n` +
        `你的直属下属如下（仅可派给直属下属）：\n${childLines.join("\n")}\n` +
        `请按事件类型处理（回执务必沿用当前 subject）：\n` +
        `1. 收到新任务（task.${midId}）：先审视是否存在不确定的删除或高风险变更——若有，**在派工前一次集中发送 \`escalate.to.${primaryUpper}\` 向总控请示**并等待批复（控制跳数）；确定后拆解派发 \`task.<下属id>\`。\n` +
        `2. 收到总控批复（decision.to.${midId}）：严格按批复意见继续拆解或调整下属执行。\n` +
        `3. 收到下属请示（escalate.to.${midId}）：你能决断就直接发 \`decision.to.<下属id>\`；拿不准就转请总控 \`escalate.to.${primaryUpper}\`。\n` +
        `4. 收到下属汇报（report.to.${midId}）：核对全部子任务均达标后，发送 \`report.to.${primaryUpper}\` 向总控汇报总结；有缺漏则发 \`task.<下属id>\` 返工。${peerHint}`,
    });
  }

  // 2c. 叶子执行成员（用完即抛的干净单次会话：不开 resume）
  for (const targetId of leafWorkers) {
    const targetBot = botMap.get(targetId);
    if (!targetBot) continue;

    const myLeaders = [
      ...new Set([
        ...reportEdges.filter((e) => e.from === targetId).map((e) => e.to),
        ...delegateEdges.filter((e) => e.to === targetId).map((e) => e.from),
      ]),
    ];
    const reportTypes = myLeaders.map((lid) => `report.to.${lid}`);
    const escalateTypes = myLeaders.map((lid) => `escalate.to.${lid}`);
    const myPeerGroups = activePeerGroups.filter((g) => g.members.includes(targetId));
    const peerEmitTypes = myPeerGroups.map((g) => `meeting.${g.seg}`);
    const allowedTypes = [...new Set([...reportTypes, ...escalateTypes, ...peerEmitTypes])];

    const primaryLeader = myLeaders[0] || "";
    const reportHint = primaryLeader
      ? `遇不确定的删改或高风险方案不要擅自拍板也不要直接弹用户，可在回执发 \`escalate.to.${primaryLeader}\`（保留原 subject）向上级请示并停下等待 \`decision.to.${targetId}\` 批复；全部完成并核验后务必发送 \`report.to.${primaryLeader}\`（保留原 subject，summary 写结论，detail 写文件路径与验证输出）向上级汇报。`
      : "完成后在结论中清晰汇报结果与验证情况。";

    const peerHint = myPeerGroups.length
      ? myPeerGroups
          .map((g) => {
            const peers = g.members.filter((id) => id !== targetId);
            return (
              `你属于只读讨论小组「${g.name}」（组长：${g.groupLeaderId}，同组成员：${peers.join("、")}）。` +
              `平时独立能直接做完的任务照常完成并按连线汇报；` +
              `若判断需要召开小组评审或跨角色讨论，请在回执 events 中发送 \`meeting.${g.seg}\`（保留原 subject，summary 写会议议题，detail 写背景资料）。` +
              `系统将在只读会议室内完成多轮讨论（仅占 1 跳且严禁改文件），散会后由组长自主决定是否上报上级节点。`
            );
          })
          .join("\n")
      : "";

    generatedRules.push({
      name: `canvas:task:${targetId}`,
      when: { source: "local", types: [`task.${targetId}`, `decision.to.${targetId}`] },
      to: targetId,
      cwd: targetBot.cwd,
      parallel: 2,
      ...(allowedTypes.length ? { emits: { source: "local", types: allowedTypes } } : {}),
      prompt: `${targetBot.rolePrompt}\n${decisionsGuidance()}\n${reportHint}${peerHint ? `\n${peerHint}` : ""}`,
    });
  }

  // 2d. 仅收额外 report 连线但既非顶层总控也非中间组长的兼容兜底规则
  const coveredReceivers = new Set([...topLeaders, ...middleLeaders]);
  for (const edge of reportEdges) {
    const lid = edge.to;
    if (!nodeMap.has(lid) || coveredReceivers.has(lid)) continue;
    const lb = botMap.get(lid);
    if (!lb) continue;
    coveredReceivers.add(lid);
    generatedRules.push({
      name: `canvas:report:${lid}`,
      when: { source: "local", types: [`report.to.${lid}`, `escalate.to.${lid}`] },
      to: lid,
      cwd: lb.cwd,
      resume: true,
      tell: "always",
      prompt: `${lb.rolePrompt}\n请阅读下级汇报并给出总结。`,
    });
  }

  // 2e. 只读小组会议室规则（统一 source: "local"，整场多轮讨论在中台只占 1 跳，强制只读不改文件）
  const meetingRunnerPath = join(REPO_ROOT, "dashboard", "lib", "meeting-runner.mjs");
  for (const group of activePeerGroups) {
    const leaderBot = botMap.get(group.groupLeaderId) || botMap.get(group.members[0]);
    if (!leaderBot) continue;

    const meetingAgentId = `meeting-${group.seg}`;
    next.agents[meetingAgentId] = {
      name: `会议室：${group.name}`,
      worker: resolvedWorker,
      use: "command",
      command: [process.execPath, meetingRunnerPath, "--group", group.id],
    };

    const groupLeaders = [
      ...new Set([
        ...reportEdges.filter((e) => group.members.includes(e.from)).map((e) => e.to),
        ...delegateEdges.filter((e) => group.members.includes(e.to)).map((e) => e.from),
      ]),
    ];
    const fallbackLeaders = groupLeaders.length ? groupLeaders : [...topLeaders];
    const leaderReportTypes = fallbackLeaders.map((lid) => `report.to.${lid}`);
    const emitsBlock = leaderReportTypes.length ? { emits: { source: "local", types: leaderReportTypes } } : {};

    generatedRules.push({
      name: `canvas:meeting:${group.seg}`,
      when: { source: "local", types: [`meeting.${group.seg}`] },
      to: meetingAgentId,
      cwd: leaderBot.cwd,
      tell: leaderReportTypes.length ? "needed" : "always",
      ...emitsBlock,
    });
  }

  next.rules = [...preservedRules, ...generatedRules];

  return {
    rules: next,
    summary: {
      botsCount: ws.bots.length,
      preservedRulesCount: preservedRules.length,
      generatedRulesCount: generatedRules.length,
      totalRulesCount: next.rules.length,
      leaders: [...topLeaders],
      middleLeaders: [...middleLeaders],
      workers: [...leafWorkers],
      chatEpoch,
      continuousChat,
      peerGroups: activePeerGroups.map((g) => ({
        id: g.id,
        name: g.name,
        members: g.members,
        groupLeaderId: g.groupLeaderId,
        visibilityMode: g.visibilityMode,
        maxPeerRounds: g.maxPeerRounds,
        meetingEvent: `meeting.${g.seg}`,
      })),
    },
  };
}

/** 保存工作区，按需编译并经由 agent-autoloop check 校验后原子写入 rules.json。 */
export function saveWorkspaceAndMaybeCompile(rawWorkspace, { compile = false } = {}) {
  let normalized;
  try {
    normalized = normalizeWorkspace(rawWorkspace);
  } catch (err) {
    return { ok: false, status: 400, error: err.message };
  }

  if (!compile) {
    saveWorkspaceAtomic(normalized);
    return {
      ok: true,
      compiled: false,
      workspace: normalized,
      path: WORKSPACE_FILE,
      message: "工作区已保存",
    };
  }

  return compileAndApplyWorkspace(normalized);
}

export function compileAndApplyWorkspace(optionalWorkspace) {
  let ws;
  try {
    ws = optionalWorkspace ? normalizeWorkspace(optionalWorkspace) : loadOrBootstrapWorkspace();
  } catch (err) {
    return { ok: false, status: 400, error: err.message };
  }

  const existingRules = loadRulesObj();
  const cfg = loadConfig();
  const { rules, summary } = compileWorkspaceToRules(ws, existingRules, cfg?.worker?.name);
  const validated = validateAndSaveRules(rules);
  if (!validated.ok) {
    return { ok: false, status: 400, error: validated.error };
  }

  saveWorkspaceAtomic(ws);
  return {
    ok: true,
    compiled: true,
    workspace: ws,
    rules: validated.rules,
    summary,
    path: WORKSPACE_FILE,
    message: `已编译 ${summary.botsCount} 个 Bot 与 ${summary.generatedRulesCount} 条路由规则，通过校验并写入 rules.json`,
  };
}
