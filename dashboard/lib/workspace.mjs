/**
 * Bot 卡片工作区与无限画布团队拓扑持久化及规则编译模块。
 * 核心职责：
 * 1. 读写与原子保存 .autoloop/workspace.json（Bot 卡片清单 + 画布节点/连线/协作分组），首次缺失时从现有 rules.json 自动引导。
 * 2. 将 workspace.json 编译为严格符合 protocol/rules.ts 规范的 rules.json（不向 agents 注入未定义字段，保留用户独立规则）。
 * 3. 自动生成单 Bot 直派规则（bot:<id>）、画布主节点派活/汇总规则（canvas:leader/report）、子任务规则（canvas:task）及组内互聊规则（canvas:peer，内置 MAX_HOPS=8 护栏），保存前通过 agent-autoloop check 强校验。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DECISIONS_FILE,
  HOME,
  loadConfig,
  loadRulesObj,
  validateAndSaveRules,
  writeTextAtomic,
} from "./hub.mjs";

export const WORKSPACE_FILE = join(HOME, "workspace.json");

const ID_RE = /^[a-z][a-z0-9-]*$/;
const ACCESS_SET = new Set(["read", "edit", "full"]);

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
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  if (!seg || !/^[a-z]/.test(seg)) seg = `g${seg ? `-${seg}` : ""}`;
  seg = seg.slice(0, 18).replace(/[-_]+$/, "") || "g";
  let candidate = seg;
  let n = 2;
  while (usedSet.has(candidate)) {
    const suffix = `-${n++}`;
    candidate = `${seg.slice(0, 18 - suffix.length)}${suffix}`;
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
    groups.push({
      id,
      name: String(g.name || `协作小组 ${groups.length + 1}`).trim() || `协作小组 ${groups.length + 1}`,
      x: Number.isFinite(Number(g.x)) ? Math.round(Number(g.x)) : 0,
      y: Number.isFinite(Number(g.y)) ? Math.round(Number(g.y)) : 0,
      width: Number.isFinite(Number(g.width)) ? Math.max(160, Math.round(Number(g.width))) : 360,
      height: Number.isFinite(Number(g.height)) ? Math.max(120, Math.round(Number(g.height))) : 240,
      botIds,
      peerChat: Boolean(g.peerChat),
      maxPeerRounds: Math.round(clamp(Number(g.maxPeerRounds ?? 2), 1, 4)),
    });
  }

  return {
    bots,
    canvas: { viewport, nodes, edges, groups },
  };
}

function buildStrictAgentEntry(bot, workerName, allBotIds) {
  // 严格遵循 protocol/rules.ts 允许的字段列表，绝不写入 cwd / rolePrompt 等非标准字段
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
  if (bot.program) agent.program = bot.program;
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
    `（若当前工作目录存在 docs/decisions.md 也一并阅读遵守）。若遇到高风险操作或需要用户拍板，按协议发出 ask 卡片。`
  );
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
      prompt: `${bot.rolePrompt}\n${decisionsGuidance()}`,
    });
  }

  // 2. 编译无限画布拓扑规则
  const { nodes, edges, groups } = ws.canvas;
  const nodeMap = new Map(nodes.map((n) => [n.botId, n]));
  const delegateEdges = edges.filter((e) => e.kind === "delegate");
  const reportEdges = edges.filter((e) => e.kind === "report");

  // 为每个有效 peerChat 分组分配安全且唯一的事件类型段
  const usedGroupSegs = new Set();
  const activePeerGroups = groups
    .filter((g) => g.peerChat && g.botIds.filter((id) => botMap.has(id)).length >= 2)
    .map((g) => ({
      ...g,
      seg: sanitizeGroupSeg(g.id, usedGroupSegs),
      members: g.botIds.filter((id) => botMap.has(id)),
    }));

  const leaderIds = new Set();
  for (const node of nodes) {
    if (node.role === "leader") leaderIds.add(node.botId);
  }
  for (const edge of delegateEdges) {
    if (nodeMap.has(edge.from)) leaderIds.add(edge.from);
  }

  const reportReceivers = new Set();
  for (const edge of reportEdges) {
    if (nodeMap.has(edge.to)) reportReceivers.add(edge.to);
  }
  for (const lid of leaderIds) {
    if (delegateEdges.some((e) => e.from === lid)) reportReceivers.add(lid);
  }

  // 2a. 主节点派活规则 canvas:leader:<id>
  for (const leaderId of leaderIds) {
    const leaderBot = botMap.get(leaderId);
    if (!leaderBot) continue;
    const targets = [...new Set(delegateEdges.filter((e) => e.from === leaderId).map((e) => e.to))];
    const targetLines = targets.map((tid) => {
      const tb = botMap.get(tid);
      const grpNames = activePeerGroups.filter((g) => g.members.includes(tid)).map((g) => g.name);
      const grpHint = grpNames.length ? `（位于互聊小组：${grpNames.join("、")}）` : "";
      return `- 「${tb?.name || tid}」(${tid})${grpHint}：事件类型填 \`task.${tid}\`，职责：${tb?.rolePrompt || "执行子任务"}`;
    });

    const targetPrompt = targetLines.length
      ? `你在画布中下游连接的子 Agent 如下，请按任务拆解并通过回执 events（source 自动为 team，沿用本次 subject）派发：\n${targetLines.join("\n")}`
      : "你当前在画布中尚未连接下游子 Agent，可直接完成任务并输出结论。";

    generatedRules.push({
      name: `canvas:leader:${leaderId}`,
      when: { source: "local", types: [`canvas.mission.${leaderId}`] },
      to: leaderId,
      cwd: leaderBot.cwd,
      emits: { source: "team", types: ["task.*", "group.*"] },
      tell: "always",
      prompt:
        `${leaderBot.rolePrompt}\n` +
        `你是画布团队主节点（Leader）。${decisionsGuidance()}\n` +
        `${targetPrompt}\n` +
        `每条派发事件务必写清目标要求、验收标准并沿用相同 subject；派发完成后简述分工，等待子 Agent 汇报（report.to.${leaderId}）。`,
    });
  }

  // 2b. 汇报汇总规则 canvas:report:<leaderId>
  for (const leaderId of reportReceivers) {
    const leaderBot = botMap.get(leaderId);
    if (!leaderBot) continue;
    generatedRules.push({
      name: `canvas:report:${leaderId}`,
      when: { source: "team", types: [`report.to.${leaderId}`] },
      to: leaderId,
      cwd: leaderBot.cwd,
      resume: true,
      tell: "always",
      prompt:
        `${leaderBot.rolePrompt}\n` +
        `你是团队主节点。阅读资料文件（context）中子 Agent 发回的 \`report.to.${leaderId}\` 汇报，核对产出、改动路径与验证结果。` +
        `如子任务已全部达成目标，在第一行给出清晰完整的汇总结论通知用户；如有缺漏或需用户决策，说明进展并按需发 ask 卡片。`,
    });
  }

  // 2c. 子任务执行规则 canvas:task:<to>
  const delegateTargets = [...new Set(delegateEdges.map((e) => e.to))];
  for (const targetId of delegateTargets) {
    const targetBot = botMap.get(targetId);
    if (!targetBot) continue;

    const myLeaders = [
      ...new Set([
        ...reportEdges.filter((e) => e.from === targetId).map((e) => e.to),
        ...delegateEdges.filter((e) => e.to === targetId).map((e) => e.from),
      ]),
    ];
    const reportTypes = myLeaders.map((lid) => `report.to.${lid}`);
    const myPeerGroups = activePeerGroups.filter((g) => g.members.includes(targetId));
    const peerEmitTypes = myPeerGroups.map((g) => `group.${g.seg}.*`);
    const allowedTypes = [...new Set([...reportTypes, ...peerEmitTypes])];

    const reportHint = reportTypes.length
      ? `完成后务必在回执 events 中发送 \`${reportTypes[0]}\`（保留原 subject，summary 写结论，detail 写关键路径与验证输出）向主节点汇报。`
      : "完成后在结论中清晰汇报结果与验证情况。";

    const peerHint = myPeerGroups.length
      ? myPeerGroups
          .map((g) => {
            const peers = g.members.filter((id) => id !== targetId);
            return `你属于可互聊小组「${g.name}」（同组成员：${peers.join("、")}），如需对接接口或协同核对，可发 \`group.${g.seg}.to.<成员id>\` 或 \`group.${g.seg}.all\`（最多互聊 ${g.maxPeerRounds} 轮，严格遵守中台 MAX_HOPS=8 上限）。`;
          })
          .join("\n")
      : "";

    generatedRules.push({
      name: `canvas:task:${targetId}`,
      when: { source: "team", types: [`task.${targetId}`] },
      to: targetId,
      cwd: targetBot.cwd,
      parallel: 2,
      ...(allowedTypes.length ? { emits: { source: "team", types: allowedTypes } } : {}),
      prompt: `${targetBot.rolePrompt}\n${decisionsGuidance()}\n${reportHint}${peerHint ? `\n${peerHint}` : ""}`,
    });
  }

  // 2d. 组内互聊规则 canvas:peer:<groupSeg>:<memberId>
  for (const group of activePeerGroups) {
    for (const memberId of group.members) {
      const memberBot = botMap.get(memberId);
      if (!memberBot) continue;

      const peers = group.members.filter((id) => id !== memberId);
      const memberLeaders = [
        ...new Set([
          ...reportEdges.filter((e) => e.from === memberId).map((e) => e.to),
          ...delegateEdges.filter((e) => e.to === memberId).map((e) => e.from),
        ]),
      ];
      const fallbackLeaders = memberLeaders.length ? memberLeaders : [...leaderIds];
      const leaderReportTypes = fallbackLeaders.map((lid) => `report.to.${lid}`);
      const emitTypes = [...new Set([`group.${group.seg}.*`, ...leaderReportTypes])];

      const reportTargetText = leaderReportTypes.length
        ? `发送 \`${leaderReportTypes[0]}\` 向主节点汇报最终结论`
        : "直接输出最终结论";

      generatedRules.push({
        name: `canvas:peer:${group.seg}:${memberId}`,
        when: {
          source: "team",
          types: [`group.${group.seg}.to.${memberId}`, `group.${group.seg}.all`],
        },
        to: memberId,
        cwd: memberBot.cwd,
        parallel: 2,
        resume: true,
        emits: { source: "team", types: emitTypes },
        prompt:
          `${memberBot.rolePrompt}\n` +
          `你正在小组「${group.name}」内与同伴（${peers.join("、")}）进行 Peer 协作沟通。${decisionsGuidance()}\n` +
          `【防死循环护栏（务必严格遵守）】中台内核限制事件链最多 MAX_HOPS=8 跳，且本小组约定最多进行 ${group.maxPeerRounds} 轮互聊。` +
          `请检查 context.events 中的 hops 字段与历史往来：仅在确需同伴补充信息时再发 \`group.${group.seg}.to.<成员id>\`（绝不无意义寒暄或重复确认）；` +
          `一旦达成共识、或已达到 ${group.maxPeerRounds} 轮、或 hops >= 6，立刻停止组内互聊并${reportTargetText}！`,
      });
    }
  }

  next.rules = [...preservedRules, ...generatedRules];

  return {
    rules: next,
    summary: {
      botsCount: ws.bots.length,
      preservedRulesCount: preservedRules.length,
      generatedRulesCount: generatedRules.length,
      totalRulesCount: next.rules.length,
      leaders: [...leaderIds],
      workers: delegateTargets,
      peerGroups: activePeerGroups.map((g) => ({
        id: g.id,
        name: g.name,
        members: g.members,
        maxPeerRounds: g.maxPeerRounds,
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
