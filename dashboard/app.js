/**
 * Agent Autoloop 本地 Web 控制台前端交互脚本（零外部依赖 ES Module）。
 * 核心职责：
 * 1. 管理 6 大功能页签：总览与派活、Bot 卡片工坊、无限画布团队、定时与事件中心、飞书与授权记忆、中台与日志。
 * 2. 维护 SSE 实时状态流、Workspace（Bot 卡片与画布拓扑）、本地 CLI 扫描、DSH Desktop 包装器与按需插件多选配置。
 * 3. 集成 /canvas.js 无限画布编排器（含只读小组会议室触发与会议纪要聊天回放），提供可视化 Cron 构建、Webhook 来源/密钥管理、飞书双向测试/反向长连接派活控制与长期决策记忆。
 */

import { createInfiniteCanvas } from "/canvas.js";

const ASK_FIRST_PRESETS = [
  "发送对外邮件或公开消息",
  "推送代码到远程仓库 (git push)",
  "删除文件或数据库记录",
  "部署或重启生产环境服务",
  "修改支付、密钥或权限配置",
  "执行付费外部 API 调用",
];

const CLI_PRESET_MAP = {
  agy: { use: "acp", command: ["agy", "acp"], label: "Antigravity (ACP)" },
  dsh: { use: "dsh", label: "DSH Desktop" },
  claude: { use: "claude", label: "Claude Code" },
  codex: { use: "codex", label: "Codex" },
  gemini: { use: "acp", command: ["gemini", "--acp"], label: "Gemini CLI (ACP)" },
  opencode: { use: "acp", command: ["opencode", "acp"], label: "OpenCode (ACP)" },
  command: { use: "command", command: [], label: "自定义命令" },
};

let currentState = null;
let currentRules = null;
let currentConfig = null;
let currentWorkspace = normalizeWorkspace(null);
let currentClis = null;
let currentDshPlugins = null;
let currentFeishuInbound = null;
let currentEventsMeta = null;
const probeByPreset = {};
let currentDecisions = [];
let currentAskFirst = [];
let currentMeetings = [];
let activeMeetingTargetGroup = null;
let selectedMeetingId = null;
let meetingPollTimer = null;

let canvasCtrl = null;
let activeTab = "overview";
let streamSource = null;
let lastSeq = 0;
let dispatchMode = "bot";
let editingBotId = null;
let editingCronIndex = -1;
let editingRuleIndex = -1;
let editingSourceId = null;
let secretTargetSourceId = null;
let feishuTestTimer = null;
let logTimer = null;
let autoEventRulesExpanded = false;

const $ = (id) => document.getElementById(id);

function showToast(msg, type = "ok") {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.className = `toast show ${type}`;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => {
    el.className = "toast";
  }, 3800);
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTime(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function fmtSpend(s) {
  if (!s || !s.rounds) return "0 轮";
  const tok = s.missingTokens === s.rounds ? "Token 未报" : `${(s.tokens || 0).toLocaleString()} Token`;
  const cost = s.missingCost === s.rounds ? "费用未报" : `$${(s.cost || 0).toFixed(2)}`;
  return `${s.rounds} 轮 · ${tok} · ${cost}`;
}

function normalizeWorkspace(raw) {
  const ws = raw?.workspace || raw || {};
  const canvas = ws.canvas || {};
  return {
    bots: Array.isArray(ws.bots) ? ws.bots : [],
    canvas: {
      viewport: {
        x: Number.isFinite(canvas.viewport?.x) ? canvas.viewport.x : 0,
        y: Number.isFinite(canvas.viewport?.y) ? canvas.viewport.y : 0,
        zoom: Number.isFinite(canvas.viewport?.zoom) ? canvas.viewport.zoom : 1,
      },
      nodes: Array.isArray(canvas.nodes) ? canvas.nodes : [],
      edges: Array.isArray(canvas.edges) ? canvas.edges : [],
      groups: Array.isArray(canvas.groups) ? canvas.groups : [],
    },
  };
}

function getDefaultCwd() {
  const firstBot = currentWorkspace.bots.find((b) => b.cwd);
  if (firstBot?.cwd) return firstBot.cwd;
  const firstRule = (currentRules?.rules || []).find((r) => r.cwd);
  if (firstRule?.cwd) return firstRule.cwd;
  return currentConfig?.homeDir ? `${currentConfig.homeDir}\\try` : "";
}

function getCliLabel(bot) {
  if (!bot) return "-";
  const cmd = Array.isArray(bot.command) ? bot.command.join(" ") : "";
  if (bot.use === "acp") {
    if (cmd.includes("agy")) return "Antigravity";
    if (cmd.includes("gemini")) return "Gemini ACP";
    if (cmd.includes("opencode")) return "OpenCode ACP";
    return "ACP";
  }
  if (bot.use === "dsh") return "DSH Desktop";
  if (bot.use === "claude") return "Claude Code";
  if (bot.use === "codex") return "Codex";
  return bot.use || "command";
}

function detectPresetFromBot(bot) {
  if (!bot) return "agy";
  const cmd = Array.isArray(bot.command) ? bot.command.join(" ").toLowerCase() : "";
  if (bot.use === "acp") {
    if (cmd.includes("gemini")) return "gemini";
    if (cmd.includes("opencode")) return "opencode";
    return "agy";
  }
  if (["dsh", "claude", "codex", "command"].includes(bot.use)) return bot.use;
  return "command";
}

function getCanvasLeaders(ws) {
  const nodes = ws?.canvas?.nodes || [];
  const edges = ws?.canvas?.edges || [];
  const botMap = new Map((ws?.bots || []).map((b) => [b.id, b]));
  const leaderIds = new Set();
  for (const n of nodes) {
    if (n.role === "leader") leaderIds.add(n.botId);
  }
  for (const e of edges) {
    if (e.kind === "delegate" && e.from) leaderIds.add(e.from);
  }
  return [...leaderIds]
    .map((id) => botMap.get(id))
    .filter(Boolean);
}

function getDshInfo() {
  const raw = currentClis;
  if (!raw) return { detected: false, wrapperExists: false, wrapperPath: "" };
  const list = Array.isArray(raw) ? raw : raw.clis || raw.items || [];
  const dshItem = list.find((c) => c.id === "dsh" || c.id === "dsh-desktop" || c.name?.toLowerCase().includes("dsh"));
  const desk = raw.dshDesktop || dshItem?.dshDesktop || dshItem?.desktop || null;
  const detected = Boolean(
    desk?.detected ??
      desk?.installed ??
      dshItem?.desktopDetected ??
      dshItem?.dshDesktopDetected ??
      false,
  );
  const wrapperExists = Boolean(
    desk?.wrapperExists ??
      dshItem?.wrapperExists ??
      false,
  );
  const wrapperPath =
    desk?.wrapperPath ||
    dshItem?.wrapperPath ||
    (currentConfig?.homeDir ? `${currentConfig.homeDir}\\bin\\dsh.ps1` : "");
  return { detected, wrapperExists, wrapperPath };
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

async function saveRulesObject(rulesObj, okMsg = "配置已校验并保存") {
  const res = await api("/api/rules", {
    method: "PUT",
    body: JSON.stringify({ rules: rulesObj }),
  });
  showToast(res.message || okMsg, "ok");
  await loadRulesAndConfig();
  setTimeout(loadState, 1200);
}

async function saveWorkspaceObject(nextWs, compile = true, okMsg = "工作区已保存") {
  const res = await api("/api/workspace", {
    method: "PUT",
    body: JSON.stringify({ workspace: nextWs, compile }),
  });
  currentWorkspace = normalizeWorkspace(res.workspace || nextWs);
  canvasCtrl?.setWorkspace(currentWorkspace);
  populateDispatchControls();
  renderBotGrid();
  if (okMsg) showToast(res.message || okMsg, "ok");
  if (compile) {
    await loadRulesAndConfig();
    setTimeout(loadState, 1200);
  }
  return currentWorkspace;
}

/* ==================== 数据加载与 SSE ==================== */

async function loadState() {
  try {
    const s = await api("/api/state");
    renderState(s);
  } catch (err) {
    showToast(err.message, "err");
  }
}

async function loadWorkspace() {
  try {
    const res = await api("/api/workspace");
    currentWorkspace = normalizeWorkspace(res);
    canvasCtrl?.setWorkspace(currentWorkspace);
    populateDispatchControls();
    renderBotGrid();
  } catch (err) {
    showToast(`读取工作区失败：${err.message}`, "err");
  }
}

async function loadRulesAndConfig() {
  try {
    const [rulesRes, cfgRes] = await Promise.all([api("/api/rules"), api("/api/config/summary")]);
    currentConfig = cfgRes;
    currentRules = rulesRes.parsed || {};
    $("rulesPath").textContent = rulesRes.path || "-";
    $("rulesEditor").value = rulesRes.content || "{}";
    $("cfgUrl").textContent = cfgRes.url || "-";
    $("cfgHome").textContent = cfgRes.homeDir || "-";
    $("workerCapacity").value = cfgRes.worker?.capacity ?? 2;

    if (Array.isArray(currentRules.askFirst)) {
      currentAskFirst = [...currentRules.askFirst];
      renderAskFirstEditor();
    }

    populateDispatchControls();
    renderCronRulesList();
    renderEventRulesList();
    if (currentEventsMeta) renderSourcesList();
  } catch (err) {
    showToast(err.message, "err");
  }
}

async function loadClis(showFeedback = false) {
  try {
    const res = await api("/api/clis");
    currentClis = res;
    renderCliDiscovery();
    if (showFeedback) showToast("本机 CLI 扫描完成", "ok");
  } catch (err) {
    $("cliBadges").innerHTML = `<span class="badge red">扫描失败：${esc(err.message)}</span>`;
    if (showFeedback) showToast(err.message, "err");
  }
}

async function loadEventsMeta() {
  try {
    const res = await api("/api/events/meta");
    currentEventsMeta = res;
    renderSourcesList();
  } catch (err) {
    showToast(`读取事件来源失败：${err.message}`, "err");
  }
}

async function loadDecisions() {
  try {
    const res = await api("/api/decisions");
    currentDecisions = Array.isArray(res) ? res : res.decisions || res.items || [];
    if (Array.isArray(res?.askFirst)) {
      currentAskFirst = [...res.askFirst];
    } else if (Array.isArray(currentRules?.askFirst)) {
      currentAskFirst = [...currentRules.askFirst];
    }
    renderAskFirstEditor();
    renderDecisionsList();
  } catch (err) {
    showToast(`读取授权记忆失败：${err.message}`, "err");
  }
}

function ensureStream() {
  if (streamSource || !currentState || currentState.offline) return;
  streamSource = new EventSource(`/api/stream?after=${lastSeq}`);
  streamSource.onmessage = () => loadState();
  streamSource.addEventListener("change", () => loadState());
  streamSource.onerror = () => {
    if (streamSource) {
      streamSource.close();
      streamSource = null;
    }
    setTimeout(() => {
      if (!streamSource) loadState();
    }, 3000);
  };
}

/* ==================== 页签切换与画布初始化 ==================== */

function initCanvas() {
  if (canvasCtrl) return;
  const host = $("canvasHost");
  if (!host) return;
  canvasCtrl = createInfiniteCanvas({
    container: host,
    getWorkspace: () => currentWorkspace,
    getState: () => currentState,
    onChange: async (nextWs, compile = false) => {
      try {
        await saveWorkspaceObject(nextWs, Boolean(compile), compile ? "画布拓扑已保存并编译" : "");
      } catch (err) {
        showToast(`保存画布失败：${err.message}`, "err");
      }
    },
    onCompile: async () => {
      try {
        const res = await api("/api/workspace/compile", { method: "POST", body: "{}" });
        showToast(res.message || "画布已校验并编译应用到中台", "ok");
        await loadRulesAndConfig();
        setTimeout(loadState, 1200);
      } catch (err) {
        showToast(`编译失败：${err.message}`, "err");
      }
    },
    onDispatchLeader: (leaderId) => {
      switchTab("overview");
      setDispatchMode("canvas-team");
      if (leaderId) {
        const sel = $("dispatchLeader");
        if ([...sel.options].some((o) => o.value === leaderId)) {
          sel.value = leaderId;
          syncDispatchCwdFromSelection(true);
        }
      }
      $("dispatchTask").focus();
      showToast(`已切换到主节点「${leaderId || ""}」派活模式`, "ok");
    },
    onInspectBot: (botId) => openBotDialog(botId),
    onStartMeeting: (group) => openStartMeetingDialog(group),
    onOpenMeetings: () => openMeetingReplayDialog(),
    onToast: showToast,
  });
}

/* ==================== 只读小组会议室与回放 ==================== */

async function loadMeetings() {
  try {
    const res = await api("/api/meetings?limit=30");
    currentMeetings = Array.isArray(res.meetings) ? res.meetings : [];
    renderMeetingsSummary();
    if ($("meetingReplayDialog").open) {
      renderMeetingReplaySidebar();
    }
  } catch {
    /* ignore */
  }
}

function renderMeetingsSummary() {
  const el = $("meetingsSummaryList");
  if (!el) return;
  if (!currentMeetings.length) {
    el.innerHTML = `<div class="empty">暂无只读小组会议记录（可在无限画布框选子 Agent 开启「组内互相沟通」后点「开会」）</div>`;
    return;
  }
  el.innerHTML = currentMeetings
    .slice(0, 6)
    .map((m) => {
      const statusBadge =
        m.status === "running"
          ? `<span class="badge accent">开会中</span>`
          : `<span class="badge green">已散会 · ${m.roundsCount}轮</span>`;
      const reportBadge = m.reportToMainLeader
        ? `<span class="badge yellow">已上报 ${esc(m.reportTarget || "主节点")}</span>`
        : m.status === "done"
          ? `<span class="badge">组内闭环</span>`
          : "";
      return `
        <div class="list-row">
          <div class="row-main">
            <div class="row-title">
              ${statusBadge}
              <strong>${esc(m.groupName)}</strong>
              <span class="badge purple">组长：${esc(m.leaderName || m.leaderId)}</span>
              ${reportBadge}
              <span class="row-sub">${fmtTime(m.startedAt)}</span>
            </div>
            <div class="row-sub">议题：${esc(m.topic)}${m.finalConclusion ? ` · 结论：${esc(m.finalConclusion.slice(0, 100))}` : ""}</div>
          </div>
          <div class="actions">
            <button type="button" class="small" data-meeting-replay="${esc(m.id)}">查看纪要回放</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function openStartMeetingDialog(group) {
  activeMeetingTargetGroup = group;
  const visName =
    group.visibilityMode === "full-shared"
      ? "全员原文"
      : group.visibilityMode === "blind-only"
        ? "仅组长可见"
        : "摘要共享(推荐)";
  $("startMeetingTitle").textContent = `召开只读会议：${group.name}`;
  $("startMeetingMeta").innerHTML = `
    小组 ID：<code>${esc(group.id)}</code> · 组长：<code>${esc(group.groupLeaderId || group.botIds?.[0] || "")}</code> · 成员数：${(group.botIds || []).length} 人<br />
    讨论模式：<strong>首轮并行盲说</strong> + 第2轮起 <strong>${visName}</strong> · 上限 ${group.maxPeerRounds || 3} 轮（强制只读，整场仅占 1 跳）
  `;
  $("meetingTopicInput").value = "";
  $("meetingDetailInput").value = "";
  $("startMeetingDialog").showModal();
}

async function submitStartMeeting() {
  if (!activeMeetingTargetGroup) return;
  const topic = $("meetingTopicInput").value.trim();
  const detail = $("meetingDetailInput").value.trim();
  if (!topic) return showToast("请填写会议议题", "err");

  $("btnSubmitStartMeeting").disabled = true;
  try {
    // 发起会议前确保画布最新小组配置已编译生效
    await api("/api/workspace/compile", { method: "POST", body: "{}" });
    const res = await api("/api/meetings/start", {
      method: "POST",
      body: JSON.stringify({ groupId: activeMeetingTargetGroup.id, topic, detail }),
    });
    showToast(`只读会议已发起（${res.eventType}），小组正在会议室讨论...`, "ok");
    $("startMeetingDialog").close();
    setTimeout(() => {
      loadMeetings();
      loadState();
    }, 1000);
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    $("btnSubmitStartMeeting").disabled = false;
  }
}

function renderMeetingReplaySidebar() {
  const listEl = $("meetingReplayList");
  if (!currentMeetings.length) {
    listEl.innerHTML = `<div class="empty">暂无会议记录</div>`;
    $("meetingReplayDetail").innerHTML = `<div class="empty">请先在「无限画布团队」开启小组讨论并点击「开会」</div>`;
    return;
  }
  if (!selectedMeetingId || !currentMeetings.some((m) => m.id === selectedMeetingId)) {
    selectedMeetingId = currentMeetings[0].id;
  }
  listEl.innerHTML = currentMeetings
    .map(
      (m) => `
    <button type="button" class="meeting-list-item ${m.id === selectedMeetingId ? "active" : ""}" data-pick-meeting="${esc(m.id)}">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <strong style="font-size:13px;">${esc(m.groupName)}</strong>
        <span class="badge ${m.status === "running" ? "accent" : "green"}">${m.status === "running" ? "进行中" : `${m.roundsCount}轮`}</span>
      </div>
      <div class="row-sub" style="margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(m.topic)}</div>
      <div class="row-sub" style="margin:0;font-size:11px;">${fmtTime(m.startedAt)}</div>
    </button>
  `,
    )
    .join("");
  fetchAndRenderMeetingDetail(selectedMeetingId);
}

async function fetchAndRenderMeetingDetail(id) {
  if (!id) return;
  try {
    const res = await api(`/api/meetings/${encodeURIComponent(id)}`);
    const m = res.meeting;
    if (!m) return;
    const visText =
      m.visibilityMode === "full-shared"
        ? "全员原文"
        : m.visibilityMode === "blind-only"
          ? "仅组长可见"
          : "组长摘要共享";
    const roundsHtml = (m.rounds || [])
      .map((r) => {
        const speechesHtml = (r.speeches || [])
          .map(
            (s) => `
          <div class="meeting-speech">
            <div class="meeting-speech-head">
              <span>${esc(s.botName)} (${esc(s.botId)})</span>
              ${s.error ? `<span class="badge red">失败</span>` : `<span class="badge green">只读发言</span>`}
            </div>
            <div class="meeting-speech-body">${esc(s.error || s.text)}</div>
          </div>
        `,
          )
          .join("");
        const dec = r.leaderDecision;
        const leaderHtml = dec
          ? `
          <div class="meeting-leader-box">
            <strong>组长中场裁决（${dec.action === "conclude" ? "散会收尾" : "继续下一轮"}）</strong>
            ${dec.consensus ? `<div style="margin-top:4px;"><strong>共识：</strong>${esc(dec.consensus)}</div>` : ""}
            ${dec.disagreements ? `<div style="margin-top:3px;"><strong>分歧：</strong>${esc(dec.disagreements)}</div>` : ""}
            ${dec.followUpPrompt ? `<div style="margin-top:3px;"><strong>下轮追问：</strong>${esc(dec.followUpPrompt)}</div>` : ""}
          </div>
        `
          : "";
        return `
          <div class="meeting-round-card">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong>第 ${r.round} 轮${r.round === 1 ? "（并行盲说 · 互不可见）" : ""}</strong>
              <span class="row-sub">${esc(r.promptNote || "")}</span>
            </div>
            ${speechesHtml}
            ${leaderHtml}
          </div>
        `;
      })
      .join("");

    const finalHtml = m.finalConclusion
      ? `
      <div class="meeting-final-box">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <strong>最终会议纪要</strong>
          <span class="badge ${m.reportToMainLeader ? "yellow" : "green"}">
            ${m.reportToMainLeader ? `已上报主节点 (${esc(m.reportTarget || "Leader")})` : "组长决定组内闭环，未打扰主节点"}
          </span>
        </div>
        <div style="white-space:pre-wrap;">${esc(m.finalConclusion)}</div>
      </div>
    `
      : "";

    $("meetingReplayDetail").innerHTML = `
      <div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong style="font-size:15px;">${esc(m.groupName)}</strong>
          <span class="badge purple">组长：${esc(m.leaderName)}</span>
          <span class="badge">${visText}</span>
          <span class="badge">${(m.rounds || []).length}/${m.maxRounds} 轮</span>
        </div>
        <div class="row-sub" style="margin-top:4px;">议题：${esc(m.topic)}</div>
      </div>
      ${roundsHtml || `<div class="empty">正在召集成员开会中，请稍候...</div>`}
      ${finalHtml}
    `;

    clearTimeout(meetingPollTimer);
    if (m.status === "running" && $("meetingReplayDialog").open) {
      meetingPollTimer = setTimeout(() => fetchAndRenderMeetingDetail(id), 3000);
    }
  } catch (err) {
    $("meetingReplayDetail").innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

async function openMeetingReplayDialog(meetingId = null) {
  if (meetingId) selectedMeetingId = meetingId;
  await loadMeetings();
  $("meetingReplayDialog").showModal();
  renderMeetingReplaySidebar();
}

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll(".tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  ["overview", "bots", "canvas", "events", "feishu", "logs"].forEach((name) => {
    $(`view-${name}`).classList.toggle("hidden", name !== tab);
  });
  $("mainContainer").classList.toggle("main-canvas-mode", tab === "canvas");

  if (tab === "overview") {
    loadWorkspace();
    loadState();
    loadMeetings();
  } else if (tab === "bots") {
    loadWorkspace();
    loadRulesAndConfig();
    if (!currentClis) loadClis(false);
  } else if (tab === "canvas") {
    initCanvas();
    loadWorkspace().then(() => {
      canvasCtrl?.setWorkspace(currentWorkspace);
      canvasCtrl?.setState(currentState);
      canvasCtrl?.render();
    });
  } else if (tab === "events") {
    loadRulesAndConfig();
    loadEventsMeta();
  } else if (tab === "feishu") {
    loadFeishuStatus();
    loadFeishuInbound();
    loadDecisions();
  } else if (tab === "logs") {
    loadLogs();
  }
}

/* ==================== 1. 总览与派活 ==================== */

function setDispatchMode(mode) {
  dispatchMode = mode === "canvas-team" ? "canvas-team" : "bot";
  document.querySelectorAll("[data-dispatch-mode]").forEach((b) => {
    b.classList.toggle("active", b.dataset.dispatchMode === dispatchMode);
  });
  $("dispatchBotField").classList.toggle("hidden", dispatchMode !== "bot");
  $("dispatchLeaderField").classList.toggle("hidden", dispatchMode !== "canvas-team");
  $("dispatchTeamHint").classList.toggle("hidden", dispatchMode !== "canvas-team");
  updateDispatchBotHint();
  syncDispatchCwdFromSelection(true);
}

function updateDispatchBotHint() {
  const hint = $("dispatchBotHint");
  if (dispatchMode !== "bot") {
    hint.classList.add("hidden");
    return;
  }
  const botId = $("dispatchBot").value;
  const bot = currentWorkspace.bots.find((b) => b.id === botId);
  if (!bot) {
    hint.classList.add("hidden");
    return;
  }
  const parts = [
    `<strong>${esc(bot.name || bot.id)}</strong>`,
    `CLI：<code>${esc(getCliLabel(bot))}</code>`,
    bot.model ? `模型：<code>${esc(bot.model)}</code>` : "模型：默认",
    bot.cwd ? `默认目录：<code>${esc(bot.cwd)}</code>` : "",
  ].filter(Boolean);
  hint.innerHTML = `${parts.join(" · ")}${bot.rolePrompt ? `<div class="row-sub" style="margin-top:4px;">职责：${esc(bot.rolePrompt.slice(0, 120))}</div>` : ""}`;
  hint.classList.remove("hidden");
}

function syncDispatchCwdFromSelection(force = false) {
  const cwdInput = $("dispatchCwd");
  if (!force && cwdInput.value.trim()) return;
  if (dispatchMode === "bot") {
    const bot = currentWorkspace.bots.find((b) => b.id === $("dispatchBot").value);
    if (bot?.cwd) {
      cwdInput.value = bot.cwd;
      return;
    }
  } else {
    const leader = currentWorkspace.bots.find((b) => b.id === $("dispatchLeader").value);
    if (leader?.cwd) {
      cwdInput.value = leader.cwd;
      return;
    }
  }
  if (!cwdInput.value.trim()) {
    cwdInput.value = getDefaultCwd();
  }
}

function populateDispatchControls() {
  const bots = currentWorkspace.bots;
  const botSelect = $("dispatchBot");
  const prevBot = botSelect.value;
  if (bots.length) {
    botSelect.innerHTML = bots
      .map((b) => {
        const meta = [getCliLabel(b), b.model || "默认模型", b.cwd || ""].filter(Boolean).join(" · ");
        return `<option value="${esc(b.id)}">${esc(b.name || b.id)} (${esc(b.id)}) — ${esc(meta)}</option>`;
      })
      .join("");
    if (prevBot && bots.some((b) => b.id === prevBot)) botSelect.value = prevBot;
  } else {
    const fallbackAgents = Object.entries(currentRules?.agents || {});
    botSelect.innerHTML = fallbackAgents.length
      ? fallbackAgents.map(([id, a]) => `<option value="${esc(id)}">${esc(a.name || id)} (${esc(id)})</option>`).join("")
      : `<option value="">暂无 Bot 卡片，请先到「Bot 卡片工坊」新建</option>`;
  }

  const leaders = getCanvasLeaders(currentWorkspace);
  const leaderSelect = $("dispatchLeader");
  const prevLeader = leaderSelect.value;
  leaderSelect.innerHTML = leaders.length
    ? leaders
        .map((b) => {
          const meta = [getCliLabel(b), b.model || "默认模型"].join(" · ");
          return `<option value="${esc(b.id)}">主节点：${esc(b.name || b.id)} (${esc(b.id)}) — ${esc(meta)}</option>`;
        })
        .join("")
    : `<option value="">当前画布暂无主节点</option>`;
  if (prevLeader && leaders.some((b) => b.id === prevLeader)) leaderSelect.value = prevLeader;

  $("canvasTeamNotReadyHint").classList.toggle("hidden", leaders.length > 0);
  updateDispatchBotHint();
  if (!$("dispatchCwd").value.trim()) {
    syncDispatchCwdFromSelection(true);
  }
}

function renderState(s) {
  currentState = s;
  canvasCtrl?.setState(s);

  const offline = Boolean(s.offline);
  $("hubDot").className = `dot ${offline ? "offline" : "online"}`;
  $("hubAddr").textContent = offline ? `未连接 (${s.hubUrl || ""})` : `在线 · ${s.hubUrl || ""}`;
  $("offlineBanner").classList.toggle("hidden", !offline);
  const restartNeed = Boolean(!offline && s.restartRequired?.needed);
  $("restartBanner")?.classList.toggle("hidden", !restartNeed);
  if (restartNeed && $("restartReasons")) {
    const list = (s.restartRequired.reasons || []).join("、");
    $("restartReasons").textContent = `以下改动需重启中台后生效：${list}（重启后自动清除）。`;
  }
  $("btnStartHub").classList.toggle("hidden", !offline);
  $("btnTry").disabled = offline;
  $("btnDispatch").disabled = offline;

  if (offline) {
    $("offlineMsg").textContent = s.error || "中台未启动，点击右侧按钮可直接启动。";
    return;
  }

  const totals = s.totals || {};
  $("statCards").textContent = (s.cards || []).length;
  $("statRunning").textContent = totals.running || 0;
  $("statQueued").textContent = `排队 ${totals.queued || 0}${totals.retrying ? `（重派 ${totals.retrying}）` : ""}`;
  $("statDone").textContent = totals.doneToday || 0;
  $("statSpendToday").textContent = fmtSpend(s.spending?.today);
  $("statWeekRounds").textContent = s.spending?.week?.rounds || 0;
  $("statSpendWeek").textContent = fmtSpend(s.spending?.week);

  const cards = s.cards || [];
  $("cardsSection").classList.toggle("hidden", cards.length === 0);
  $("cardsCount").textContent = cards.length;
  $("cardsList").innerHTML = cards
    .map((card) => {
      const isAsk = card.kind === "ask";
      const optionsHtml = isAsk
        ? `<div class="card-options">
            ${(card.options || [])
              .map(
                (opt, idx) => `
              <button class="${idx === card.recommend ? "primary" : ""}" data-card-answer="${card.id}" data-choice="${idx}">
                ${idx + 1}. ${esc(opt)}${idx === card.recommend ? "（推荐）" : ""}
              </button>`,
              )
              .join("")}
          </div>
          <input id="note-${card.id}" type="text" placeholder="可选：补充一句说明，再点上面选项按钮提交" />`
        : `<div class="card-options">
            <button class="primary" data-card-answer="${card.id}" data-choice="">标记已处理</button>
          </div>
          <input id="note-${card.id}" type="text" placeholder="可选：补充备注（勾选下方记忆时会一并记入长期决策）" />`;
      return `
        <div class="card-item">
          <div class="card-head">
            <div class="card-title">
              <span class="badge ${isAsk ? "yellow" : "purple"}">${isAsk ? "决定" : "留意"}</span>
              #${card.id} ${esc(card.title)}
            </div>
            <span class="badge">${esc(card.rule || "系统")}</span>
          </div>
          <div class="card-text">${esc(card.text || "")}</div>
          ${optionsHtml}
          <label class="check-row card-remember-row">
            <input id="remember-${card.id}" type="checkbox" />
            <span>记住此选择，以后同类任务不再询问（写入 decisions.md）</span>
          </label>
        </div>`;
    })
    .join("");

  const presence = [
    ...(s.agents || []).map((a) => ({ ...a, kind: "Agent", sub: a.worker })),
    ...(s.channels || []).map((c) => ({ ...c, kind: "通道", sub: "通知通道" })),
  ];
  $("onlineCount").textContent = `${presence.filter((p) => p.online).length}/${presence.length}`;
  $("presenceList").innerHTML = presence.length
    ? presence
        .map(
          (p) => `
      <div class="list-row">
        <div class="row-main">
          <div class="row-title">
            <span class="dot ${p.online ? "online" : "offline"}"></span>
            <span>${esc(p.name)}</span>
            <span class="badge">${esc(p.kind)}</span>
            ${p.limited ? `<span class="badge yellow">限流至 ${fmtTime(p.limited.until)}</span>` : ""}
          </div>
          <div class="row-sub">${esc(p.sub)}${p.online ? "" : ` · 最后在线：${p.seenAt ? fmtTime(p.seenAt) : "从未连接"}`}</div>
        </div>
      </div>`,
        )
        .join("")
    : `<div class="empty">暂无 Agent 或通道</div>`;

  const lines = s.lines || [];
  $("rulesCount").textContent = lines.length;
  $("linesList").innerHTML = lines.length
    ? lines
        .map((line) => {
          const paused = Boolean(line.paused);
          const encoded = encodeURIComponent(line.name);
          return `
          <div class="list-row">
            <div class="row-main">
              <div class="row-title">
                <span>${esc(line.name)}</span>
                ${paused ? `<span class="badge yellow">暂停中</span>` : `<span class="badge green">运行中</span>`}
                ${line.every ? `<span class="badge accent">${esc(line.every)}</span>` : ""}
              </div>
              <div class="row-sub">
                ${line.next ? `下次定时：${fmtTime(line.next)}` : "事件触发规则"}
                ${paused && line.paused.reason ? ` · 原因：${esc(line.paused.reason)}` : ""}
              </div>
            </div>
            <div class="actions">
              <button class="small" data-rule-run="${encoded}">立即跑</button>
              ${
                paused
                  ? `<button class="small primary" data-rule-resume="${encoded}">恢复</button>`
                  : `<button class="small" data-rule-pause="${encoded}">暂停</button>`
              }
            </div>
          </div>`;
        })
        .join("")
    : `<div class="empty">暂无规则</div>`;

  const runs = (s.runs || []).slice(0, 20);
  $("runsCount").textContent = runs.length;
  const stateBadge = {
    claimed: ["运行中", "accent"],
    queued: ["排队中", "yellow"],
    done: ["已完成", "green"],
    nothing: ["没事可做", ""],
    cancelled: ["已停止", "yellow"],
    unknown: ["不确定", "red"],
  };
  $("runsList").innerHTML = runs.length
    ? runs
        .map((r) => {
          const [label, cls] = stateBadge[r.state] || [r.state, ""];
          const active = r.state === "claimed" || r.state === "queued";
          return `
          <div class="list-row">
            <div class="row-main">
              <div class="row-title">
                <span class="badge ${cls}">${label}</span>
                <span>#${r.id} ${esc(r.rule)}</span>
                <span class="row-sub">${fmtTime(r.finishedAt || r.claimedAt || r.createdAt)}</span>
              </div>
              <div class="row-sub ${r.error ? "c-red" : ""}">${esc(r.error || r.summary || (r.stopping ? "正在停止..." : ""))}</div>
            </div>
            <div class="actions">
              <button class="small" data-run-why="${r.id}">详情</button>
              ${active ? `<button class="small danger" data-run-cancel="${r.id}">停止</button>` : ""}
            </div>
          </div>`;
        })
        .join("")
    : `<div class="empty">还没有执行记录，可以在上方直接派发任务或点「试跑 (Try)」</div>`;

  const recentCards = (s.recentCards || []).slice(0, 6);
  $("recentCardsSection").classList.toggle("hidden", recentCards.length === 0);
  $("recentCardsList").innerHTML = recentCards
    .map(
      (c) => `
    <div class="list-row">
      <div class="row-main">
        <div class="row-title">
          <span class="badge">${esc(c.state)}</span>
          <span>#${c.id} ${esc(c.title)}</span>
        </div>
        <div class="row-sub">
          ${c.choice !== null && c.choice !== undefined && c.options ? `已选：${esc(c.options[c.choice])} · ` : ""}
          ${esc(c.result || c.answer || c.text || "")}
        </div>
      </div>
    </div>`,
    )
    .join("");

  renderBotGrid();
  renderCronRulesList();
  renderEventRulesList();

  if (typeof s.seq === "number" && s.seq !== lastSeq) lastSeq = s.seq;
  ensureStream();
}

/* ==================== 2. Bot 卡片工坊 ==================== */

function renderCliDiscovery() {
  const raw = currentClis;
  const list = Array.isArray(raw) ? raw : raw?.clis || raw?.items || [];
  const dsh = getDshInfo();

  $("dshWrapperBanner").classList.toggle("hidden", !(dsh.detected && !dsh.wrapperExists));
  if (dsh.detected && !dsh.wrapperExists && dsh.wrapperPath) {
    $("dshWrapperMsg").innerHTML = `检测到 DSH Desktop，一键生成 <code>${esc(dsh.wrapperPath)}</code> 后即可直接在 Bot 卡片中使用 DSH 引擎。`;
  }

  if (!list.length) {
    $("cliBadges").innerHTML = `<span class="badge">暂未扫描到 CLI，点击上方「扫描本机 CLI」</span>`;
    return;
  }

  const badges = list.map((cli) => {
    const installed = Boolean(cli.installed ?? cli.available ?? cli.found);
    const label = cli.label || cli.name || cli.id;
    const ver = cli.version ? ` ${cli.version}` : "";
    const title = cli.path || cli.wrapperPath || (installed ? "可用" : "未在 PATH 找到");
    return `<span class="badge ${installed ? "green" : ""}" title="${esc(title)}">
      <span class="dot ${installed ? "online" : ""}" style="width:7px;height:7px;"></span>
      ${esc(label)}${esc(ver)}
    </span>`;
  });

  if (dsh.detected) {
    const dshTitle = dsh.dshHome
      ? `${dsh.wrapperPath || "DSH Desktop"} · 数据目录：${dsh.dshHome}`
      : dsh.wrapperPath || "DSH Desktop";
    badges.push(
      `<span class="badge ${dsh.wrapperExists ? "green" : "yellow"}" title="${esc(dshTitle)}">
        DSH Desktop ${dsh.wrapperExists ? "已配置包装器" : "待一键配置"}
      </span>`,
    );
  }
  $("cliBadges").innerHTML = badges.join("");
}

function fillSelectWithOptions(selectEl, items, defaultLabel, currentValue = "") {
  const opts = [`<option value="">${esc(defaultLabel)}</option>`];
  for (const item of items) {
    opts.push(`<option value="${esc(item.value)}">${esc(item.name)} (${esc(item.value)})</option>`);
  }
  selectEl.innerHTML = opts.join("");
  if (currentValue) selectEl.value = currentValue;
}

function parseBotCommandInput() {
  const raw = $("botCommand")?.value.trim() || "";
  if (!raw) return undefined;
  try {
    const parsed = raw.startsWith("[") ? JSON.parse(raw) : raw.split(/\s+/);
    return Array.isArray(parsed) && parsed.length ? parsed.map(String) : undefined;
  } catch {
    return undefined;
  }
}

function defaultEffortsForPreset(preset) {
  if (preset === "dsh") {
    return [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ];
  }
  if (preset === "claude") {
    return [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ];
  }
  if (preset === "codex" || preset === "agy") {
    return [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra High" },
    ];
  }
  return [];
}

function refreshBotDialogOptions() {
  const preset = $("botPreset").value;
  const probe = probeByPreset[preset] || null;
  const modelSupported = probe ? probe.supported !== false : true;
  const effortSupported = probe ? probe.supportsEffort !== false : true;

  $("botModelSelect").disabled = !modelSupported;
  $("botModelInput").disabled = !modelSupported;
  $("btnDialogProbe").disabled = !modelSupported;
  $("botEffortSelect").disabled = !effortSupported;
  $("botEffortInput").disabled = !effortSupported;

  if (!modelSupported) {
    $("botModelInput").value = "";
    $("botEffortInput").value = "";
    $("botModelInput").placeholder = "该 CLI 不支持命令行指定模型，将沿用客户端配置";
    $("botEffortInput").placeholder = "该 CLI 不支持命令行指定思考深度";
    fillSelectWithOptions($("botModelSelect"), [], "-- 该 CLI 不支持命令行指定模型 --", "");
    fillSelectWithOptions($("botEffortSelect"), [], "-- 不支持思考深度参数 --", "");
  } else {
    $("botModelInput").placeholder =
      preset === "dsh" ? "留空沿用 DSH headless 默认，或填 provider/model" : "留空表示使用引擎默认模型";
    $("botEffortInput").placeholder =
      preset === "dsh" ? "如 low / medium / high，可留空" : "如 low / medium / high / xhigh，可留空";
    const models = Array.isArray(probe?.models) ? probe.models : [];
    const efforts = Array.isArray(probe?.efforts) && probe.efforts.length ? probe.efforts : defaultEffortsForPreset(preset);
    const modelLabel = models.length
      ? "-- 可选：从探测列表选 --"
      : ["agy", "gemini", "opencode"].includes(preset)
        ? "-- 点击右侧「探测」拉取该 CLI 模型 --"
        : "-- 暂无预设，可留空或手填 --";
    fillSelectWithOptions($("botModelSelect"), models, modelLabel, $("botModelInput").value);
    fillSelectWithOptions(
      $("botEffortSelect"),
      efforts,
      efforts.length ? "-- 可选：选择思考深度 --" : "-- 暂无预设，可留空或手填 --",
      $("botEffortInput").value,
    );
  }

  const hintEl = $("botModelHint");
  if (hintEl) {
    if (probe?.note) {
      hintEl.textContent = probe.note;
    } else if (preset === "dsh") {
      hintEl.textContent = "正在读取 DSH Desktop 本地模型列表，点击「探测」可刷新；留空将沿用 DSH headless 默认模型。";
    } else if (["agy", "gemini", "opencode"].includes(preset)) {
      hintEl.textContent = `当前选择「${CLI_PRESET_MAP[preset]?.label || preset}」，点击「探测」将实时拉取该 CLI 自己的模型列表。`;
    } else {
      hintEl.textContent = "留空则使用该 CLI 的默认模型配置。";
    }
  }
}

async function probeModelsForPreset(preset, { force = false, silent = false } = {}) {
  const targetPreset = preset || $("botPreset").value;
  const info = CLI_PRESET_MAP[targetPreset] || CLI_PRESET_MAP.command;
  const isAcp = info.use === "acp";
  const command = isAcp ? parseBotCommandInput() : undefined;

  $("btnDialogProbe").disabled = true;
  if ($("botModelHint") && isAcp) {
    $("botModelHint").textContent = `正在探测 ${info.label} 可用模型，请稍候...`;
  }
  try {
    const res = await api("/api/probe/models", {
      method: "POST",
      body: JSON.stringify({
        preset: targetPreset,
        command,
        cwd: $("botCwd")?.value.trim() || undefined,
        proxyMode: $("botProxyMode")?.value || "inherit",
        proxyUrl: $("botProxyUrl")?.value.trim() || undefined,
        refresh: force,
      }),
    });
    probeByPreset[targetPreset] = res;
    if ($("botPreset").value === targetPreset) {
      refreshBotDialogOptions();
    }
    if (!silent) {
      if (res.supported === false) {
        showToast(res.note || "该 CLI 不支持命令行指定模型", "ok");
      } else if (res.ok) {
        showToast(`${info.label} 模型列表已更新（${(res.models || []).length} 项）`, "ok");
      } else {
        showToast(res.error || "探测未返回模型列表", "err");
      }
    }
  } catch (err) {
    probeByPreset[targetPreset] = {
      ok: false,
      preset: targetPreset,
      supported: true,
      supportsEffort: true,
      models: [],
      efforts: defaultEffortsForPreset(targetPreset),
      error: err.message,
      note: `探测 ${info.label} 失败：${err.message}`,
    };
    if ($("botPreset").value === targetPreset) {
      refreshBotDialogOptions();
    }
    if (!silent) showToast(err.message, "err");
  } finally {
    if ($("botPreset").value === targetPreset) {
      const probe = probeByPreset[targetPreset];
      $("btnDialogProbe").disabled = probe ? probe.supported === false : false;
    }
  }
}

async function probeAgy(force = false) {
  $("probeStatus").textContent = "正在连接 agy acp 探测可用模型，请稍候...";
  $("btnProbeAgy").disabled = true;
  try {
    const res = await api(`/api/probe/agy${force ? "?refresh=1" : ""}`);
    probeByPreset.agy = {
      ...res,
      preset: "agy",
      supported: true,
      supportsEffort: true,
      note: `已从 agy acp 探测到 ${(res.models || []).length} 个模型${res.tier ? `（${res.tier}）` : ""}。`,
    };
    if ($("botDialog").open && $("botPreset").value === "agy") {
      refreshBotDialogOptions();
    }
    const tierText = res.tier ? ` · 账号档位：${res.tier}` : "";
    $("probeStatus").textContent = `已拉取 ${(res.models || []).length} 个模型、${(res.efforts || []).length} 档思考深度${tierText}`;
    showToast("Antigravity 模型列表探测成功", "ok");
  } catch (err) {
    $("probeStatus").textContent = `探测失败：${err.message}`;
    showToast(err.message, "err");
  } finally {
    $("btnProbeAgy").disabled = false;
  }
}

function renderBotGrid() {
  const container = $("botGrid");
  if (!container) return;
  const bots = currentWorkspace.bots;
  const onlineMap = new Map((currentState?.agents || []).map((a) => [a.id || a.name, a]));

  if (!bots.length) {
    container.innerHTML = `<div class="empty" style="grid-column:1/-1;">暂无 Bot 卡片，点击右上角「+ 新建 Bot 卡片」创建你的第一个 AI 助手</div>`;
    return;
  }

  container.innerHTML = bots
    .map((bot) => {
      const live = onlineMap.get(bot.id) || onlineMap.get(bot.name);
      const isOnline = Boolean(live?.online);
      const cliLabel = getCliLabel(bot);
      return `
      <div class="bot-card">
        <div class="bot-card-head">
          <div class="bot-card-title">
            <span class="dot ${isOnline ? "online" : ""}" title="${isOnline ? "在线" : "未连接或离线"}"></span>
            <span>${esc(bot.name || bot.id)}</span>
          </div>
          <span class="badge accent">${esc(bot.id)}</span>
        </div>

        <div class="bot-card-badges">
          <span class="badge">${esc(cliLabel)}</span>
          ${bot.model ? `<span class="badge purple">${esc(bot.model)}</span>` : `<span class="badge">默认模型</span>`}
          ${bot.effort ? `<span class="badge">${esc(bot.effort)}</span>` : ""}
          ${Array.isArray(bot.dshPlugins) && bot.dshPlugins.length ? `<span class="badge accent" title="${esc(bot.dshPlugins.join("、"))}">插件 ${bot.dshPlugins.length}个</span>` : ""}
          ${bot.proxyMode === "direct" ? `<span class="badge green" title="强制直连（启动时清空代理环境变量）">直连</span>` : bot.proxyMode === "custom" ? `<span class="badge accent" title="独立代理：${esc(bot.proxyUrl || "")}">代理</span>` : ""}
          ${bot.access ? `<span class="badge green">权限 ${esc(bot.access)}</span>` : ""}
          ${bot.maxActive ? `<span class="badge">并发 ${esc(bot.maxActive)}</span>` : ""}
          ${bot.fallback ? `<span class="badge yellow">替补 → ${esc(bot.fallback)}</span>` : ""}
        </div>

        <div class="bot-card-cwd" title="专属默认工作目录">📁 ${esc(bot.cwd || "未设置默认目录")}</div>

        <div class="bot-card-prompt" title="${esc(bot.rolePrompt || "")}">
          ${bot.rolePrompt ? esc(bot.rolePrompt) : "尚未填写角色职责 Prompt，点击「编辑」补充。"}
        </div>

        <div class="bot-card-actions">
          <button class="small primary" data-bot-dispatch="${esc(bot.id)}">派活</button>
          <button class="small" data-bot-edit="${esc(bot.id)}">编辑</button>
          <button class="small" data-bot-clone="${esc(bot.id)}">复制</button>
          <button class="small danger" data-bot-del="${esc(bot.id)}">删除</button>
        </div>
      </div>`;
    })
    .join("");
}

async function loadDshPlugins(force = false) {
  if (currentDshPlugins && !force) return currentDshPlugins;
  try {
    const res = await api("/api/clis/dsh-plugins");
    currentDshPlugins = Array.isArray(res.plugins) ? res.plugins : [];
  } catch (err) {
    currentDshPlugins = [];
    if (force) showToast(`读取 DSH 插件失败：${err.message}`, "err");
  }
  return currentDshPlugins;
}

function getSelectedDshPlugins() {
  return [...document.querySelectorAll("#botDshPluginsGrid input[type='checkbox']:checked")].map((el) => el.value);
}

function renderDshPluginsGrid(selectedIds = []) {
  const grid = $("botDshPluginsGrid");
  if (!grid) return;
  const selected = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  const list = Array.isArray(currentDshPlugins) ? currentDshPlugins : [];
  if (!list.length) {
    grid.innerHTML = `<div class="row-sub" style="grid-column:1/-1;">未检测到已安装的 DSH 桌面端插件（可确认 E:\\缓存\\dsh-desktop\\harness 存在后点击「刷新列表」）。</div>`;
    return;
  }
  grid.innerHTML = list
    .map(
      (p) => `
    <label class="dsh-plugin-item" title="${esc(p.id)}">
      <input type="checkbox" value="${esc(p.id)}" ${selected.has(p.id) ? "checked" : ""} />
      <div class="dsh-plugin-meta">
        <div class="dsh-plugin-title">
          <span>${esc(p.title)}</span>
          ${p.category === "recommended" ? `<span class="badge green">推荐</span>` : `<span class="badge">桌面</span>`}
          ${p.version ? `<span class="row-sub" style="margin:0;">v${esc(p.version)}</span>` : ""}
        </div>
        <div class="dsh-plugin-desc">${esc(p.desc || p.id)}</div>
      </div>
    </label>`,
    )
    .join("");
}

function updateBotProxyUI() {
  const mode = $("botProxyMode")?.value || "inherit";
  const urlEl = $("botProxyUrl");
  if (!urlEl) return;
  const isCustom = mode === "custom";
  urlEl.disabled = !isCustom;
  if (isCustom && !urlEl.value.trim()) {
    urlEl.value = "http://127.0.0.1:7890";
  }
}

function applyBotPresetUI(resetCmd = false) {
  const preset = $("botPreset").value;
  const info = CLI_PRESET_MAP[preset] || CLI_PRESET_MAP.command;
  const needsCmd = info.use === "acp" || info.use === "command";
  const allowsProgram = ["dsh", "claude", "codex"].includes(info.use);

  $("botCommandField").classList.toggle("hidden", !needsCmd);
  $("botProgramField").classList.toggle("hidden", !allowsProgram);
  $("botDshPluginsField").classList.toggle("hidden", preset !== "dsh");

  if (needsCmd && resetCmd) {
    $("botCommand").value = info.command?.length ? JSON.stringify(info.command) : "";
  } else if (needsCmd && !$("botCommand").value.trim()) {
    $("botCommand").value = info.command?.length ? JSON.stringify(info.command) : "";
  }
  if (preset === "dsh" && (resetCmd || !$("botProgram").value.trim())) {
    const dsh = getDshInfo();
    if (dsh.wrapperExists && dsh.wrapperPath) {
      $("botProgram").value = dsh.wrapperPath;
    }
  } else if (resetCmd && preset !== "dsh") {
    $("botProgram").value = "";
  }

  if (resetCmd) {
    $("botModelInput").value = "";
    $("botEffortInput").value = "";
  }
  refreshBotDialogOptions();
  if (["dsh", "claude", "codex", "command"].includes(preset) && !probeByPreset[preset]) {
    probeModelsForPreset(preset, { force: false, silent: true });
  }
  if (preset === "dsh") {
    const keep = resetCmd ? [] : getSelectedDshPlugins();
    loadDshPlugins(false).then(() => {
      if ($("botPreset").value === "dsh") renderDshPluginsGrid(keep);
    });
  }
}

function openBotDialog(botId = null, isClone = false) {
  const existing = botId ? currentWorkspace.bots.find((b) => b.id === botId) : null;
  editingBotId = existing && !isClone ? existing.id : null;

  $("botDialogTitle").textContent = editingBotId
    ? `编辑 Bot 卡片：${editingBotId}`
    : isClone && existing
      ? `复制 Bot 卡片：${existing.name || existing.id}`
      : "新建 Bot 卡片";

  $("botId").value = editingBotId ? existing.id : isClone && existing ? `${existing.id}-copy` : "";
  $("botId").disabled = Boolean(editingBotId);
  $("botName").value = existing ? (isClone ? `${existing.name || existing.id} (副本)` : existing.name || "") : "";
  $("botPreset").value = existing ? detectPresetFromBot(existing) : "agy";
  $("botCommand").value = Array.isArray(existing?.command) ? JSON.stringify(existing.command) : "";
  $("botProgram").value = existing?.program || "";
  $("botModelInput").value = existing?.model || "";
  $("botEffortInput").value = existing?.effort || "";
  $("botProxyMode").value = existing?.proxyMode || "inherit";
  $("botProxyUrl").value = existing?.proxyUrl || "";
  updateBotProxyUI();
  $("botCwd").value = existing?.cwd || getDefaultCwd();
  $("botAccess").value = existing?.access || "";
  $("botMaxActive").value = existing?.maxActive || "";
  $("botRolePrompt").value = existing?.rolePrompt || "";

  const others = currentWorkspace.bots.filter((b) => b.id !== editingBotId);
  $("botFallback").innerHTML = [
    `<option value="">不设置替补</option>`,
    ...others.map((b) => `<option value="${esc(b.id)}">${esc(b.name || b.id)} (${esc(b.id)})</option>`),
  ].join("");
  $("botFallback").value = existing?.fallback || "";

  applyBotPresetUI(!existing);
  refreshBotDialogOptions();
  const activePreset = $("botPreset").value;
  if (!probeByPreset[activePreset] && ["dsh", "claude", "codex", "command"].includes(activePreset)) {
    probeModelsForPreset(activePreset, { force: false, silent: true });
  }
  if (activePreset === "dsh") {
    const initialPlugs = Array.isArray(existing?.dshPlugins) ? existing.dshPlugins : [];
    loadDshPlugins(false).then(() => {
      if ($("botPreset").value === "dsh") renderDshPluginsGrid(initialPlugs);
    });
  }
  $("botDialog").showModal();
}

async function saveBotFromDialog() {
  const id = $("botId").value.trim();
  const name = $("botName").value.trim();
  const preset = $("botPreset").value;
  const info = CLI_PRESET_MAP[preset] || CLI_PRESET_MAP.command;
  const use = info.use;
  const cwd = $("botCwd").value.trim();

  if (!id || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
    return showToast("Bot 标识只能用小写字母、数字和短横线 -", "err");
  }
  if (!name) return showToast("请填写 Bot 显示名称", "err");
  if (!cwd) return showToast("请填写专属工作目录（cwd）", "err");

  if (!editingBotId && currentWorkspace.bots.some((b) => b.id === id)) {
    return showToast(`Bot 标识「${id}」已存在，请换一个标识`, "err");
  }

  const bot = {
    id,
    name,
    use,
    cwd,
    rolePrompt: $("botRolePrompt").value.trim(),
  };

  if (use === "acp" || use === "command") {
    const rawCmd = $("botCommand").value.trim();
    if (!rawCmd) return showToast("请填写启动命令", "err");
    try {
      const parsed = rawCmd.startsWith("[") ? JSON.parse(rawCmd) : rawCmd.split(/\s+/);
      if (!Array.isArray(parsed) || !parsed.length) throw new Error();
      bot.command = parsed;
    } catch {
      return showToast("启动命令格式无效，请写空格分隔命令或 JSON 字符串数组", "err");
    }
  } else {
    const prog = $("botProgram").value.trim();
    if (prog) bot.program = prog;
  }

  const model = $("botModelInput").value.trim();
  const effort = $("botEffortInput").value.trim();
  const access = $("botAccess").value;
  const maxActive = Number($("botMaxActive").value);
  const fallback = $("botFallback").value;
  const supportsModel = probeByPreset[preset]?.supported !== false;
  const supportsEffort = probeByPreset[preset]?.supportsEffort !== false;

  if (supportsModel && model) bot.model = model;
  if (supportsEffort && effort) bot.effort = effort;
  if (preset === "dsh") {
    const selectedPlugs = getSelectedDshPlugins();
    if (selectedPlugs.length) bot.dshPlugins = selectedPlugs;
  }
  const proxyMode = $("botProxyMode").value || "inherit";
  const proxyUrl = $("botProxyUrl").value.trim();
  if (proxyMode === "direct") {
    bot.proxyMode = "direct";
  } else if (proxyMode === "custom") {
    if (!/^(https?|socks5h?|socks4):\/\/[^\s]+$/i.test(proxyUrl)) {
      return showToast("代理地址格式无效，请以 http:// 或 socks5:// 开头，例如 http://127.0.0.1:7890", "err");
    }
    bot.proxyMode = "custom";
    bot.proxyUrl = proxyUrl;
  }
  if (access) bot.access = access;
  if (Number.isInteger(maxActive) && maxActive > 0) bot.maxActive = maxActive;
  if (fallback && fallback !== id) bot.fallback = fallback;

  const nextWs = structuredClone(currentWorkspace);
  const idx = nextWs.bots.findIndex((b) => b.id === id);
  if (idx >= 0) nextWs.bots[idx] = bot;
  else nextWs.bots.push(bot);

  $("btnSaveBot").disabled = true;
  try {
    await saveWorkspaceObject(nextWs, true, `Bot 卡片「${name}」已保存并同步到中台`);
    $("botDialog").close();
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    $("btnSaveBot").disabled = false;
  }
}

async function deleteBot(botId) {
  const bot = currentWorkspace.bots.find((b) => b.id === botId);
  if (!bot) return;
  if (!confirm(`确认删除 Bot 卡片「${bot.name || botId} (${botId})」？同时会从画布中移出对应节点。`)) return;
  const nextWs = structuredClone(currentWorkspace);
  nextWs.bots = nextWs.bots.filter((b) => b.id !== botId);
  nextWs.canvas.nodes = nextWs.canvas.nodes.filter((n) => n.botId !== botId);
  nextWs.canvas.edges = nextWs.canvas.edges.filter((e) => e.from !== botId && e.to !== botId);
  nextWs.canvas.groups = nextWs.canvas.groups.map((g) => ({
    ...g,
    botIds: (g.botIds || []).filter((id) => id !== botId),
  }));
  try {
    await saveWorkspaceObject(nextWs, true, `已删除 Bot「${bot.name || botId}」`);
  } catch (err) {
    showToast(err.message, "err");
  }
}

/* ==================== 4. 定时与事件中心 ==================== */

const WEEKDAY_NAMES = { "0": "周日", "1": "周一", "2": "周二", "3": "周三", "4": "周四", "5": "周五", "6": "周六" };

function describeCronHuman(expr) {
  const parts = String(expr || "").trim().split(/\s+/);
  if (parts.length !== 5) return "需要 5 位 Cron（分 时 日 月 周）";
  const [min, hour, dom, mon, dow] = parts;
  const pad = (v) => String(v).padStart(2, "0");
  if (dom === "*" && mon === "*" && dow === "*" && /^\d+$/.test(min) && /^\d+$/.test(hour)) {
    return `每天 ${pad(hour)}:${pad(min)} 执行`;
  }
  if (dom === "*" && mon === "*" && /^\d+$/.test(min) && /^\*\/(\d+)$/.test(hour) && dow === "*") {
    return `每隔 ${hour.slice(2)} 小时（第 ${pad(min)} 分）执行`;
  }
  if (dom === "*" && mon === "*" && /^\d+$/.test(min) && /^\d+$/.test(hour) && /^[0-6](,[0-6])*$/.test(dow)) {
    const names = dow.split(",").map((d) => WEEKDAY_NAMES[d] || d).join("、");
    return `每${names} ${pad(hour)}:${pad(min)} 执行`;
  }
  return `自定义计划：${expr}`;
}

function buildCronExprFromUI() {
  const freq = $("cronFreq").value;
  $("cronHourField").classList.toggle("hidden", freq === "interval" || freq === "custom");
  $("cronIntervalField").classList.toggle("hidden", freq !== "interval");
  $("cronMinuteField").classList.toggle("hidden", freq === "custom");
  $("cronWeekdaysField").classList.toggle("hidden", freq !== "weekly");

  if (freq !== "custom") {
    const min = Math.max(0, Math.min(59, Number($("cronMinute").value) || 0));
    const hour = Math.max(0, Math.min(23, Number($("cronHour").value) || 0));
    let expr = `${min} ${hour} * * *`;
    if (freq === "weekly") {
      const checked = [...document.querySelectorAll('input[name="cronDow"]:checked')].map((el) => el.value);
      const dow = checked.length ? checked.join(",") : "1";
      expr = `${min} ${hour} * * ${dow}`;
    } else if (freq === "interval") {
      const n = Math.max(1, Math.min(12, Number($("cronInterval").value) || 1));
      expr = `${min} */${n} * * *`;
    }
    $("cronExpr").value = expr;
  }
  $("cronHumanPreview").textContent = describeCronHuman($("cronExpr").value);
}

function parseCronExprToUI(expr) {
  const clean = String(expr || "0 9 * * *").trim();
  const parts = clean.split(/\s+/);
  $("cronExpr").value = clean;
  if (parts.length === 5) {
    const [min, hour, dom, mon, dow] = parts;
    if (dom === "*" && mon === "*" && /^\d+$/.test(min) && /^\d+$/.test(hour) && dow === "*") {
      $("cronFreq").value = "daily";
      $("cronHour").value = hour;
      $("cronMinute").value = min;
      buildCronExprFromUI();
      return;
    }
    if (dom === "*" && mon === "*" && /^\d+$/.test(min) && /^\*\/(\d+)$/.test(hour) && dow === "*") {
      $("cronFreq").value = "interval";
      $("cronInterval").value = hour.slice(2);
      $("cronMinute").value = min;
      buildCronExprFromUI();
      return;
    }
    if (dom === "*" && mon === "*" && /^\d+$/.test(min) && /^\d+$/.test(hour) && /^[0-6](,[0-6])*$/.test(dow)) {
      $("cronFreq").value = "weekly";
      $("cronHour").value = hour;
      $("cronMinute").value = min;
      const set = new Set(dow.split(","));
      document.querySelectorAll('input[name="cronDow"]').forEach((cb) => {
        cb.checked = set.has(cb.value);
      });
      buildCronExprFromUI();
      return;
    }
  }
  $("cronFreq").value = "custom";
  buildCronExprFromUI();
}

function populateBotOrAgentSelect(selectEl, currentVal = "") {
  const items = currentWorkspace.bots.length
    ? currentWorkspace.bots.map((b) => ({ id: b.id, label: `${b.name || b.id} (${b.id})` }))
    : Object.entries(currentRules?.agents || {}).map(([id, a]) => ({ id, label: `${a.name || id} (${id})` }));
  selectEl.innerHTML = items.length
    ? items.map((i) => `<option value="${esc(i.id)}">${esc(i.label)}</option>`).join("")
    : `<option value="">请先创建 Bot 卡片</option>`;
  if (currentVal && items.some((i) => i.id === currentVal)) selectEl.value = currentVal;
}

function renderCronRulesList() {
  const container = $("cronRulesList");
  if (!container) return;
  const rules = currentRules?.rules || [];
  const cronEntries = rules.map((r, idx) => ({ r, idx })).filter(({ r }) => Boolean(r.when?.cron));

  container.innerHTML = cronEntries.length
    ? cronEntries
        .map(({ r, idx }) => {
          const live = (currentState?.lines || []).find((l) => l.name === r.name);
          const paused = Boolean(live?.paused);
          const encoded = encodeURIComponent(r.name);
          return `
          <div class="list-row">
            <div class="row-main">
              <div class="row-title">
                <strong>${esc(r.name)}</strong>
                <span class="badge accent">${esc(r.when.cron)}</span>
                <span class="badge">${esc(describeCronHuman(r.when.cron))}</span>
                <span class="badge purple">交给 ${esc(r.to)}</span>
                ${paused ? `<span class="badge yellow">暂停中</span>` : `<span class="badge green">启用</span>`}
              </div>
              <div class="row-sub">
                ${live?.next ? `下次执行：${fmtTime(live.next)} · ` : ""}目录：<code>${esc(r.cwd)}</code> · ${esc((r.prompt || r.skill || "").slice(0, 80))}
              </div>
            </div>
            <div class="actions">
              <button class="small" data-rule-run="${encoded}">立即跑</button>
              ${
                paused
                  ? `<button class="small primary" data-rule-resume="${encoded}">恢复</button>`
                  : `<button class="small" data-rule-pause="${encoded}">暂停</button>`
              }
              <button class="small" data-cron-edit="${idx}">编辑</button>
              <button class="small danger" data-rule-del="${idx}">删除</button>
            </div>
          </div>`;
        })
        .join("")
    : `<div class="empty">暂无定时任务，点击「+ 新建定时任务」或导入上方模板</div>`;
}

function openCronDialog(idx = -1) {
  editingCronIndex = idx;
  const r = idx >= 0 ? (currentRules?.rules || [])[idx] || {} : {};
  $("cronDialogTitle").textContent = idx >= 0 ? `编辑定时任务：${r.name}` : "新建定时任务";
  $("cronRuleName").value = r.name || "";
  populateBotOrAgentSelect($("cronTo"), r.to || "");
  const chosenBot = currentWorkspace.bots.find((b) => b.id === $("cronTo").value);
  $("cronCwd").value = r.cwd || chosenBot?.cwd || getDefaultCwd();
  $("cronTell").value = r.tell || "always";
  $("cronPrompt").value = r.prompt || "";
  parseCronExprToUI(r.when?.cron || "0 9 * * *");
  $("cronDialog").showModal();
}

async function saveCronFromDialog() {
  const name = $("cronRuleName").value.trim();
  const to = $("cronTo").value;
  const cwd = $("cronCwd").value.trim();
  const cron = $("cronExpr").value.trim();
  const prompt = $("cronPrompt").value.trim();

  if (!name) return showToast("请填写定时任务名称", "err");
  if (!to) return showToast("请选择执行的 Bot", "err");
  if (!cwd) return showToast("请填写工作目录", "err");
  if (cron.split(/\s+/).length !== 5) return showToast("Cron 表达式必须是 5 位（分 时 日 月 周）", "err");
  if (!prompt) return showToast("请填写任务提示词", "err");

  const next = structuredClone(currentRules || {});
  next.sources = { local: { name: "本机" }, ...(next.sources || {}) };
  next.rules = Array.isArray(next.rules) ? next.rules : [];

  const prev = editingCronIndex >= 0 ? next.rules[editingCronIndex] || {} : {};
  const ruleObj = {
    ...prev,
    name,
    when: { cron },
    to,
    cwd,
    tell: $("cronTell").value,
    prompt,
  };

  if (editingCronIndex >= 0) next.rules[editingCronIndex] = ruleObj;
  else next.rules.push(ruleObj);

  try {
    await saveRulesObject(next, `定时任务「${name}」已保存`);
    $("cronDialog").close();
  } catch (err) {
    showToast(err.message, "err");
  }
}

function normalizeSourcesMeta() {
  const meta = currentEventsMeta || {};
  const hubBase = (meta.hubUrl || currentConfig?.url || "http://127.0.0.1:3350").replace(/\/$/, "");
  const secretSet = new Set();
  if (Array.isArray(meta.secrets)) {
    for (const s of meta.secrets) {
      if (typeof s === "string") secretSet.add(s);
      else if (s?.sourceId && s.configured !== false) secretSet.add(s.sourceId);
      else if (s?.id && s.configured !== false) secretSet.add(s.id);
    }
  } else if (meta.secrets && typeof meta.secrets === "object") {
    for (const [k, v] of Object.entries(meta.secrets)) {
      if (v) secretSet.add(k);
    }
  }

  let sources = [];
  if (Array.isArray(meta.sources)) {
    sources = meta.sources.map((s) => ({
      id: s.id,
      name: s.name || s.id,
      adapter: s.adapter || "",
      hasSecret: Boolean(s.hasSecret || s.secretConfigured || secretSet.has(s.id)),
      endpoint: s.endpoint || s.webhookUrl || `${hubBase}/v1/in/${s.id}`,
    }));
  } else {
    const rawSources = meta.sources || currentRules?.sources || {};
    sources = Object.entries(rawSources).map(([id, s]) => ({
      id,
      name: s?.name || id,
      adapter: s?.adapter || "",
      hasSecret: Boolean(s?.hasSecret || s?.secretConfigured || secretSet.has(id)),
      endpoint: `${hubBase}/v1/in/${id}`,
    }));
  }
  return sources;
}

function renderSourcesList() {
  const container = $("sourcesList");
  if (!container) return;
  const sources = normalizeSourcesMeta();
  container.innerHTML = sources.length
    ? sources
        .map((s) => {
          const isBuiltin = s.id === "local" || s.id === "team";
          return `
          <div class="list-row">
            <div class="row-main">
              <div class="row-title">
                <strong>${esc(s.name)}</strong>
                <span class="badge accent">${esc(s.id)}</span>
                ${s.adapter ? `<span class="badge purple">${esc(s.adapter)}</span>` : ""}
                ${
                  s.hasSecret
                    ? `<span class="badge green">已配置 Secret</span>`
                    : `<span class="badge">未配置 Secret</span>`
                }
              </div>
              <div class="row-sub" style="margin-top:5px;">
                Webhook：<span class="webhook-url">${esc(s.endpoint)}</span>
                <button class="small" style="margin-left:6px;" data-copy="${esc(s.endpoint)}">复制地址</button>
              </div>
            </div>
            <div class="actions">
              <button class="small" data-source-secret="${esc(s.id)}">配置 Secret</button>
              <button class="small" data-source-edit="${esc(s.id)}">编辑</button>
              ${isBuiltin ? "" : `<button class="small danger" data-source-del="${esc(s.id)}">删除</button>`}
            </div>
          </div>`;
        })
        .join("")
    : `<div class="empty">暂无事件来源</div>`;
}

function openSourceDialog(sourceId = null) {
  editingSourceId = sourceId;
  const existing = sourceId ? normalizeSourcesMeta().find((s) => s.id === sourceId) : null;
  $("sourceDialogTitle").textContent = existing ? `编辑事件来源：${existing.id}` : "新增事件来源";
  $("srcId").value = existing?.id || "";
  $("srcId").disabled = Boolean(existing);
  $("srcName").value = existing?.name || "";
  $("srcAdapter").value = existing?.adapter || "";
  $("sourceDialog").showModal();
}

async function saveSourceFromDialog() {
  const id = $("srcId").value.trim();
  const name = $("srcName").value.trim();
  const adapter = $("srcAdapter").value.trim();
  if (!id || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
    return showToast("来源标识只能用小写字母、数字和短横线 -", "err");
  }
  if (!name) return showToast("请填写显示名称", "err");
  try {
    const payload = { id, name };
    if (adapter) payload.adapter = adapter;
    const res = await api("/api/sources", { method: "PUT", body: JSON.stringify(payload) });
    showToast(res.message || `来源「${name}」已保存`, "ok");
    $("sourceDialog").close();
    await loadEventsMeta();
    await loadRulesAndConfig();
  } catch (err) {
    showToast(err.message, "err");
  }
}

async function deleteSource(id) {
  if (!confirm(`确认删除事件来源「${id}」？如果有规则引用该来源，校验将会阻止删除。`)) return;
  try {
    const res = await api(`/api/sources/${encodeURIComponent(id)}`, { method: "DELETE" });
    showToast(res.message || `已删除来源 ${id}`, "ok");
    await loadEventsMeta();
    await loadRulesAndConfig();
  } catch (err) {
    showToast(err.message, "err");
  }
}

function openSecretDialog(sourceId) {
  secretTargetSourceId = sourceId;
  const envName = `AGENT_AUTOLOOP_SECRET_${sourceId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
  $("secretSourceLabel").textContent = sourceId;
  $("secretEnvLabel").textContent = envName;
  $("secretValueInput").value = "";
  $("secretDialog").showModal();
}

async function saveSecretFromDialog() {
  const secret = $("secretValueInput").value.trim();
  if (!secret) return showToast("请输入 Webhook Secret", "err");
  try {
    const res = await api("/api/secrets", {
      method: "PUT",
      body: JSON.stringify({ sourceId: secretTargetSourceId, secret }),
    });
    showToast(res.message || "Secret 已安全写入 secrets.env", "ok");
    $("secretDialog").close();
    await loadEventsMeta();
    await loadState();
  } catch (err) {
    showToast(err.message, "err");
  }
}

function renderEventRuleRow({ r, idx }, isCompiled) {
  const whenText = `${r.when?.source || "?"} [${(r.when?.types || []).join(", ")}]`;
  const live = (currentState?.lines || []).find((l) => l.name === r.name);
  const paused = Boolean(live?.paused);
  const encoded = encodeURIComponent(r.name);
  return `
    <div class="list-row">
      <div class="row-main">
        <div class="row-title">
          <strong>${esc(r.name)}</strong>
          ${isCompiled ? `<span class="badge">工作区自动生成</span>` : ""}
          <span class="badge accent">交给 ${esc(r.to)}</span>
          <span class="badge">${esc(whenText)}</span>
          ${r.parallel ? `<span class="badge purple">并行 ${r.parallel}</span>` : ""}
          ${r.resume ? `<span class="badge green">续接会话</span>` : ""}
          ${r.emits ? `<span class="badge yellow">可派发 ${esc(r.emits.source)}</span>` : ""}
        </div>
        <div class="row-sub">
          目录：<code>${esc(r.cwd)}</code> · 提示词：${esc((r.prompt || r.skill || "").slice(0, 90))}
        </div>
      </div>
      <div class="actions">
        <button class="small" data-rule-run="${encoded}">立即跑</button>
        ${
          paused
            ? `<button class="small primary" data-rule-resume="${encoded}">恢复</button>`
            : `<button class="small" data-rule-pause="${encoded}">暂停</button>`
        }
        <button class="small" data-rule-edit="${idx}">编辑</button>
        <button class="small danger" data-rule-del="${idx}">删除</button>
      </div>
    </div>`;
}

function renderEventRulesList() {
  const container = $("eventRulesList");
  if (!container) return;
  const rules = currentRules?.rules || [];
  const eventEntries = rules.map((r, idx) => ({ r, idx })).filter(({ r }) => !r.when?.cron);
  const customEntries = eventEntries.filter(({ r }) => !r.name.startsWith("bot:") && !r.name.startsWith("canvas:"));
  const autoEntries = eventEntries.filter(({ r }) => r.name.startsWith("bot:") || r.name.startsWith("canvas:"));

  const customHtml = customEntries.length
    ? customEntries.map((item) => renderEventRuleRow(item, false)).join("")
    : `<div class="empty">暂无自定义业务事件规则；日常使用「Bot 卡片」与「无限画布」派活不需要手动建规则</div>`;

  const autoHtml = autoEntries.length
    ? `
      <div class="auto-rules-box">
        <div class="auto-rules-head">
          <div>
            <strong style="font-size:13px;">工作区自动生成的底层路由规则（${autoEntries.length} 条）</strong>
            <div class="row-sub" style="margin-top:2px;">由 Bot 卡片与无限画布自动维护（平时无需手动改动，暂停某条线路可展开操作）</div>
          </div>
          <button type="button" class="small" data-toggle-auto-rules="1">
            ${autoEventRulesExpanded ? "收起" : `展开查看 (${autoEntries.length})`}
          </button>
        </div>
        ${
          autoEventRulesExpanded
            ? `<div style="margin-top:8px;border-top:1px solid rgba(48,54,61,0.6);padding-top:4px;">${autoEntries.map((item) => renderEventRuleRow(item, true)).join("")}</div>`
            : ""
        }
      </div>`
    : "";

  container.innerHTML = `${customHtml}${autoHtml}`;
}

function toggleRuleWhenUI() {
  const isCron = $("rlWhenType").value === "cron";
  $("rlCronField").classList.toggle("hidden", !isCron);
  $("rlSourceField").classList.toggle("hidden", isCron);
  $("rlTypesField").classList.toggle("hidden", isCron);
}

function openRuleDialog(idx = -1, defaultWhen = "event") {
  editingRuleIndex = idx;
  const rulesList = currentRules?.rules || [];
  const r = idx >= 0 ? rulesList[idx] : {};
  $("ruleDialogTitle").textContent = idx >= 0 ? `编辑规则：${r.name}` : "新建事件规则";

  const sources = Object.keys(currentRules?.sources || { local: { name: "本机" } });
  $("rlSource").innerHTML = sources.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("");

  populateBotOrAgentSelect($("rlTo"), r.to || "");

  $("rlName").value = r.name || "";
  const isCron = r.when ? Boolean(r.when.cron) : defaultWhen === "cron";
  $("rlWhenType").value = isCron ? "cron" : "event";
  $("rlCron").value = r.when?.cron || "0 9 * * *";
  $("rlSource").value = r.when?.source || sources[0] || "local";
  $("rlTypes").value = Array.isArray(r.when?.types) ? r.when.types.join(", ") : "manual.*";
  $("rlCwd").value = r.cwd || getDefaultCwd();
  $("rlParallel").value = r.parallel || "";
  $("rlTell").value = r.tell || "needed";
  $("rlEmitsSource").value = r.emits?.source || "";
  $("rlEmitsTypes").value = Array.isArray(r.emits?.types) ? r.emits.types.join(", ") : "";
  $("rlResume").checked = Boolean(r.resume);
  $("rlSkill").value = r.skill || "";
  $("rlPrompt").value = r.prompt || "";

  toggleRuleWhenUI();
  $("ruleDialog").showModal();
}

async function saveRuleFromDialog() {
  const name = $("rlName").value.trim();
  const to = $("rlTo").value;
  const cwd = $("rlCwd").value.trim();
  const prompt = $("rlPrompt").value.trim();
  const skill = $("rlSkill").value.trim();
  if (!name) return showToast("请填写规则名称", "err");
  if (!to) return showToast("请选择执行的 Bot / Agent", "err");
  if (!cwd) return showToast("请填写工作目录", "err");
  if (!prompt && !skill) return showToast("提示词（prompt）和 Skill 至少填一个", "err");

  const ruleObj = { name, when: {}, to, cwd, tell: $("rlTell").value };
  if ($("rlWhenType").value === "cron") {
    ruleObj.when = { cron: $("rlCron").value.trim() };
  } else {
    const types = $("rlTypes").value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!types.length) return showToast("请填写至少一个事件类型", "err");
    ruleObj.when = { source: $("rlSource").value, types };
  }
  const parallel = Number($("rlParallel").value);
  if (Number.isInteger(parallel) && parallel > 0) ruleObj.parallel = parallel;
  if ($("rlResume").checked) ruleObj.resume = true;
  if (skill) ruleObj.skill = skill;
  if (prompt) ruleObj.prompt = prompt;

  const emitsSrc = $("rlEmitsSource").value.trim();
  const emitsTypes = $("rlEmitsTypes").value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (emitsSrc) {
    ruleObj.emits = { source: emitsSrc, types: emitsTypes.length ? emitsTypes : ["*"] };
  }

  const next = structuredClone(currentRules || {});
  next.sources = { local: { name: "本机" }, ...(next.sources || {}) };
  next.rules = Array.isArray(next.rules) ? next.rules : [];
  if (editingRuleIndex >= 0) next.rules[editingRuleIndex] = ruleObj;
  else next.rules.push(ruleObj);

  try {
    await saveRulesObject(next, `规则「${name}」已保存`);
    $("ruleDialog").close();
  } catch (err) {
    showToast(err.message, "err");
  }
}

async function deleteRule(idx) {
  const rule = (currentRules?.rules || [])[idx];
  if (!rule) return;
  if (!confirm(`确认删除规则「${rule.name}」？`)) return;
  const next = structuredClone(currentRules);
  next.rules.splice(idx, 1);
  try {
    await saveRulesObject(next, `已删除规则「${rule.name}」`);
  } catch (err) {
    showToast(err.message, "err");
  }
}

/* ==================== 5. 飞书测试与授权记忆 ==================== */

async function loadFeishuStatus() {
  try {
    const st = await api("/api/feishu/status");
    const cliBadge = $("larkCliBadge");
    cliBadge.textContent = st.larkCliInstalled ? "已安装" : "未检测到 lark-cli";
    cliBadge.className = `badge ${st.larkCliInstalled ? "green" : "yellow"}`;

    const badge = $("feishuBadge");
    badge.textContent = st.configured ? `已绑定 (${st.openId})` : "未绑定";
    badge.className = `badge ${st.configured ? "green" : ""}`;

    if (st.openId && !$("feishuOpenId").value) $("feishuOpenId").value = st.openId;
    $("btnUnbindFeishu").classList.toggle("hidden", !st.configured);
    $("btnTestFeishu").disabled = !st.configured;
  } catch (err) {
    showToast(err.message, "err");
  }
}

function renderInboundTargetSelect(type, currentTargetId = "") {
  const sel = $("inboundDefaultTarget");
  if (!sel) return;
  const targets = currentFeishuInbound?.targets || { leaders: [], bots: [] };
  const list = type === "bot" ? targets.bots || [] : targets.leaders || [];
  const defaultOpt =
    type === "bot"
      ? `<option value="">自动选择首个 Bot</option>`
      : `<option value="">自动选择首个已编译画布主节点（无则退回首个 Bot）</option>`;
  sel.innerHTML = [
    defaultOpt,
    ...list.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} (${esc(t.id)})</option>`),
  ].join("");
  if (currentTargetId && list.some((t) => t.id === currentTargetId)) {
    sel.value = currentTargetId;
  }
}

function renderFeishuInbound(data) {
  currentFeishuInbound = data;
  const cfg = data?.config || {};
  const st = data?.status || {};

  const badge = $("feishuInboundBadge");
  const sessionBadge = $("inboundSessionBadge");
  const toggleBtn = $("btnToggleFeishuInbound");
  if (sessionBadge) {
    sessionBadge.textContent = `总控会话 #s${cfg.chatEpoch || 1}${cfg.continuousChat !== false ? " · 连续" : " · 单轮"}`;
  }
  if (badge) {
    if (!data?.feishuBound) {
      badge.textContent = "待绑定飞书";
      badge.className = "badge";
    } else if (!cfg.enabled) {
      badge.textContent = "已暂停";
      badge.className = "badge";
    } else if (st.connected) {
      badge.textContent = "长连接在线 · 可直接派活";
      badge.className = "badge green";
    } else if (st.running) {
      badge.textContent = "正在连接飞书总线...";
      badge.className = "badge yellow";
    } else {
      badge.textContent = "未连接";
      badge.className = "badge red";
    }
  }
  if (toggleBtn) {
    toggleBtn.textContent = cfg.enabled ? "暂停监听" : "开启监听";
    toggleBtn.disabled = !data?.feishuBound;
  }

  $("inboundDefaultType").value = cfg.defaultTargetType === "bot" ? "bot" : "canvas-leader";
  renderInboundTargetSelect($("inboundDefaultType").value, cfg.defaultTargetId || "");
  $("inboundAllowSenders").value = Array.isArray(cfg.allowSenders) ? cfg.allowSenders.join(", ") : "";
  if ($("inboundContinuousChat")) $("inboundContinuousChat").checked = cfg.continuousChat !== false;
  $("inboundAllowGroup").checked = Boolean(cfg.allowGroup);
  $("inboundReplyAck").checked = cfg.replyAck !== false;

  const statusParts = [];
  if (st.pid) statusParts.push(`PID ${st.pid}`);
  if (st.startedAt) statusParts.push(`启动于 ${fmtTime(st.startedAt)}`);
  if (st.lastEventAt) statusParts.push(`最近收消息 ${fmtTime(st.lastEventAt)}`);
  if (st.lastError) statusParts.push(`提示：${st.lastError}`);
  $("feishuInboundStatusText").textContent = statusParts.join(" · ") || "当前未启动收消息进程";

  const msgs = Array.isArray(data?.recentMessages) ? data.recentMessages : [];
  $("feishuInboundMessages").innerHTML = msgs.length
    ? msgs
        .map((m) => {
          const bClass =
            m.status === "dispatched" ? "green" : m.status === "replied" ? "accent" : m.status === "error" ? "red" : "";
          const bText =
            m.status === "dispatched" ? "已派活" : m.status === "replied" ? "已回复" : m.status === "error" ? "失败" : "忽略";
          return `
          <div class="inbound-msg-row">
            <div style="min-width:0;flex:1;">
              <div><strong>${esc(m.text || "(空消息)")}</strong></div>
              <div class="row-sub" style="margin-top:2px;">${esc(m.detail || "")}${m.target ? ` · 目标：<code>${esc(m.target)}</code>` : ""}</div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
              <span class="badge ${bClass}">${bText}</span>
              <span class="row-sub" style="margin:0;">${fmtTime(m.at)}</span>
            </div>
          </div>`;
        })
        .join("")
    : `<div class="empty">暂未收到飞书指令消息；配置好并在飞书向机器人发一句话即可测试（可先发 /help）。</div>`;
}

async function loadFeishuInbound() {
  try {
    const data = await api("/api/feishu/inbound");
    renderFeishuInbound(data);
  } catch (err) {
    showToast(err.message, "err");
  }
}

function stopFeishuTestPolling() {
  if (feishuTestTimer) {
    clearInterval(feishuTestTimer);
    feishuTestTimer = null;
  }
}

function renderFeishuTestBox(statusClass, badgeText, badgeClass, title, bodyText) {
  const box = $("feishuTestBox");
  box.classList.remove("hidden", "ok", "err");
  if (statusClass) box.classList.add(statusClass);
  $("feishuTestTitle").textContent = title;
  $("feishuTestBadge").textContent = badgeText;
  $("feishuTestBadge").className = `badge ${badgeClass}`;
  $("feishuTestBody").textContent = bodyText;
}

async function runFeishuTestCard() {
  stopFeishuTestPolling();
  $("btnTestFeishu").disabled = true;
  renderFeishuTestBox("", "发送中", "accent", "正在发送飞书测试卡片...", "正在调用中台发送测试通知卡片，请稍候...");

  try {
    const res = await api("/api/feishu/test", {
      method: "POST",
      body: JSON.stringify({ mode: "notice" }),
    });
    const cardId = res.cardId ?? res.id ?? res.card?.id ?? res.data?.id;
    if (!cardId) {
      renderFeishuTestBox("ok", "已发送", "green", "飞书测试请求已发出", res.message || "请前往飞书查看是否收到测试卡片。");
      $("btnTestFeishu").disabled = false;
      return;
    }

    renderFeishuTestBox(
      "",
      "等待送达",
      "accent",
      `测试卡片 #${cardId} 已创建`,
      "正在每 2 秒轮询飞书送达与回传状态（最多等待 60 秒）...",
    );

    const startedAt = Date.now();
    const poll = async () => {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      try {
        const st = await api(`/api/feishu/test/${encodeURIComponent(cardId)}`);
        const card = st.card || st;
        const deliveries = Array.isArray(st.deliveries)
          ? st.deliveries
          : Array.isArray(card.deliveries)
            ? card.deliveries
            : [];
        const feishuDeliv = deliveries.find((d) => d.channel === "feishu") || deliveries[0];
        const isClosed = Boolean(
          st.confirmed ||
            st.answered ||
            st.closed ||
            ["closed", "answered", "resolved", "done"].includes(card.state),
        );
        const isDelivered = Boolean(
          st.delivered ||
            feishuDeliv?.status === "sent" ||
            feishuDeliv?.status === "delivered" ||
            feishuDeliv?.sentAt ||
            feishuDeliv?.ok,
        );
        const failReason = st.deliveryError || feishuDeliv?.error || st.error || "";

        if (isClosed) {
          stopFeishuTestPolling();
          renderFeishuTestBox(
            "ok",
            "双向通畅",
            "green",
            `测试卡片 #${cardId} 已在飞书点击确认！`,
            "飞书下行推送与卡片点击回调均验证通过，双向通道完全正常。",
          );
          $("btnTestFeishu").disabled = false;
          loadState();
          return;
        }
        if (failReason) {
          stopFeishuTestPolling();
          renderFeishuTestBox(
            "err",
            "投递失败",
            "red",
            `测试卡片 #${cardId} 发送失败`,
            `失败原因：${failReason}`,
          );
          $("btnTestFeishu").disabled = false;
          return;
        }
        if (isDelivered) {
          renderFeishuTestBox(
            "ok",
            "飞书已送达",
            "green",
            `测试卡片 #${cardId} 已送达飞书（${elapsedSec}s）`,
            "请在飞书中点击卡片上的「标记已处理」按钮，控制台将实时确认双向回调...",
          );
        } else {
          renderFeishuTestBox(
            "",
            `轮询中 ${elapsedSec}s`,
            "accent",
            `测试卡片 #${cardId} 等待飞书通道投递...`,
            "请确认中台与 lark-cli 长连接在线。",
          );
        }

        if (elapsedSec >= 60) {
          stopFeishuTestPolling();
          renderFeishuTestBox(
            isDelivered ? "ok" : "err",
            isDelivered ? "已送达(待点击)" : "轮询超时",
            isDelivered ? "yellow" : "red",
            `测试卡片 #${cardId} 轮询已达 60 秒`,
            isDelivered
              ? "卡片已送达飞书，但 60 秒内未在飞书点击确认；你仍可随时在飞书点击。"
              : "60 秒内未检测到飞书投递成功，请到「中台与日志」查看 lark-cli 连接状态。",
          );
          $("btnTestFeishu").disabled = false;
        }
      } catch (err) {
        stopFeishuTestPolling();
        renderFeishuTestBox("err", "状态查询失败", "red", `测试卡片 #${cardId} 查询异常`, err.message);
        $("btnTestFeishu").disabled = false;
      }
    };

    await poll();
    if (!feishuTestTimer && $("btnTestFeishu").disabled) {
      feishuTestTimer = setInterval(poll, 2000);
    }
  } catch (err) {
    renderFeishuTestBox("err", "发送失败", "red", "发送飞书测试卡片失败", err.message);
    showToast(err.message, "err");
    $("btnTestFeishu").disabled = false;
  }
}

function renderAskFirstEditor() {
  const presetsEl = $("askFirstPresets");
  const tagsEl = $("askFirstTags");
  if (!presetsEl || !tagsEl) return;

  const set = new Set(currentAskFirst);
  presetsEl.innerHTML = ASK_FIRST_PRESETS.map(
    (item) => `
    <label class="check-row">
      <input type="checkbox" data-ask-preset="${esc(item)}" ${set.has(item) ? "checked" : ""} />
      <span>${esc(item)}</span>
    </label>`,
  ).join("");

  tagsEl.innerHTML = currentAskFirst.length
    ? currentAskFirst
        .map(
          (item, idx) => `
        <span class="tag-chip">
          <span>${esc(item)}</span>
          <button type="button" data-ask-remove="${idx}" title="移除">&times;</button>
        </span>`,
        )
        .join("")
    : `<span class="row-sub">当前未配置先问条目（可勾选上方常用项或手动添加）</span>`;
}

function renderDecisionsList() {
  const el = $("decisionsList");
  if (!el) return;
  el.innerHTML = currentDecisions.length
    ? currentDecisions
        .map(
          (d) => `
        <div class="decision-item">
          <div class="decision-main">
            <div class="decision-text">${esc(d.text)}</div>
            <div class="decision-meta">
              <span class="badge accent">${esc(d.scope || "全局")}</span>
              ${d.cardId ? `<span class="badge">源自卡片 #${esc(d.cardId)}</span>` : ""}
              ${d.createdAt ? `<span>${fmtTime(d.createdAt)}</span>` : ""}
              <span class="badge">${esc(d.id)}</span>
            </div>
          </div>
          <button class="small danger" data-decision-del="${esc(d.id)}">删除</button>
        </div>`,
        )
        .join("")
    : `<div class="empty">还没有记住的长期决策；在总览处理卡片时勾选「记住此选择」即可自动沉淀到这里</div>`;
}

/* ==================== 6. 中台与日志 ==================== */

async function loadLogs() {
  try {
    const res = await api("/api/hub/logs?lines=200");
    $("logPath").textContent = res.path || "-";
    const box = $("logContent");
    box.textContent = res.text || "暂无日志内容";
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    showToast(err.message, "err");
  }
}

async function hubAction(action, label) {
  showToast(`正在${label}...`, "ok");
  try {
    await api(`/api/hub/${action}`, { method: "POST" });
    showToast(`${label}成功`, "ok");
    await loadState();
    await loadLogs();
  } catch (err) {
    showToast(err.message, "err");
  }
}

/* ==================== 全局事件绑定 ==================== */

function setupEventHandlers() {
  // 6 大页签切换
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("btnGoCanvasFromHint").onclick = () => switchTab("canvas");

  // 派活模式切换
  document.querySelectorAll("[data-dispatch-mode]").forEach((btn) => {
    btn.addEventListener("click", () => setDispatchMode(btn.dataset.dispatchMode));
  });

  $("dispatchBot").onchange = () => {
    updateDispatchBotHint();
    syncDispatchCwdFromSelection(true);
  };
  $("dispatchLeader").onchange = () => syncDispatchCwdFromSelection(true);

  $("btnDispatch").onclick = async () => {
    const task = $("dispatchTask").value.trim();
    if (!task) return showToast("请填写任务说明", "err");
    $("btnDispatch").disabled = true;
    try {
      const payload = {
        mode: dispatchMode,
        botId: dispatchMode === "bot" ? $("dispatchBot").value : undefined,
        leaderId: dispatchMode === "canvas-team" ? $("dispatchLeader").value : undefined,
        cwd: $("dispatchCwd").value.trim(),
        title: $("dispatchTitle").value.trim(),
        task,
      };
      const res = await api("/api/dispatch/bot", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast(res.message || "任务已派发，Bot 正在后台领活处理", "ok");
      $("dispatchTitle").value = "";
      $("dispatchTask").value = "";
      await loadRulesAndConfig();
      await loadState();
    } catch (err) {
      showToast(err.message, "err");
    } finally {
      $("btnDispatch").disabled = false;
    }
  };

  // 动态元素事件委托
  document.body.addEventListener("click", async (e) => {
    const t = e.target.closest("button");
    if (!t) return;

    if (t.dataset.cardAnswer) {
      const id = Number(t.dataset.cardAnswer);
      const choice = t.dataset.choice === "" ? null : Number(t.dataset.choice);
      const noteEl = $(`note-${id}`);
      const text = noteEl ? noteEl.value.trim() : "";
      const rememberEl = $(`remember-${id}`);
      const shouldRemember = Boolean(rememberEl?.checked);
      const card = (currentState?.cards || []).find((c) => c.id === id);

      const payload = {};
      if (choice !== null) payload.choice = choice;
      if (text) payload.text = text;

      try {
        await api(`/api/cards/${id}/answer`, { method: "POST", body: JSON.stringify(payload) });
        if (shouldRemember) {
          const chosenLabel = choice !== null && card?.options?.[choice] ? card.options[choice] : null;
          const decisionText = chosenLabel
            ? `遇到「${card?.title || `卡片 #${id}`}」时选择「${chosenLabel}」${text ? `（补充：${text}）` : ""}`
            : `处理「${card?.title || `卡片 #${id}`}」：${text || "直接确认放行，以后同类事项不再询问"}`;
          await api("/api/decisions", {
            method: "POST",
            body: JSON.stringify({
              text: decisionText,
              scope: card?.rule || "全局",
              cardId: id,
            }),
          });
          showToast(`已提交卡片 #${id} 并记入长期决策`, "ok");
          loadDecisions();
        } else {
          showToast(`已提交卡片 #${id} 的决定`, "ok");
        }
        await loadState();
      } catch (err) {
        showToast(err.message, "err");
      }
    } else if (t.dataset.runWhy) {
      try {
        const data = await api(`/api/runs/${t.dataset.runWhy}/why`);
        $("whyTitle").textContent = `轮次 #${t.dataset.runWhy} 来龙去脉`;
        $("whyBody").textContent = JSON.stringify(data, null, 2);
        $("whyDialog").showModal();
      } catch (err) {
        showToast(err.message, "err");
      }
    } else if (t.dataset.runCancel) {
      const id = t.dataset.runCancel;
      if (!confirm(`确认停止第 #${id} 轮？`)) return;
      try {
        await api(`/api/runs/${id}/cancel`, { method: "POST" });
        showToast(`已发送停止指令给 #${id}`, "ok");
        await loadState();
      } catch (err) {
        showToast(err.message, "err");
      }
    } else if (t.dataset.toggleAutoRules !== undefined) {
      autoEventRulesExpanded = !autoEventRulesExpanded;
      renderEventRulesList();
    } else if (t.dataset.ruleRun) {
      try {
        await api(`/api/rules/${t.dataset.ruleRun}/run`, { method: "POST", body: "{}" });
        showToast("已触发立即运行", "ok");
        await loadState();
      } catch (err) {
        showToast(err.message, "err");
      }
    } else if (t.dataset.rulePause) {
      const reason = prompt("暂停原因（可留空）：") ?? "";
      try {
        await api(`/api/rules/${t.dataset.rulePause}/pause`, {
          method: "POST",
          body: JSON.stringify(reason ? { reason } : {}),
        });
        showToast("已暂停该规则", "ok");
        await loadState();
      } catch (err) {
        showToast(err.message, "err");
      }
    } else if (t.dataset.ruleResume) {
      try {
        await api(`/api/rules/${t.dataset.ruleResume}/resume`, { method: "POST", body: "{}" });
        showToast("已恢复该规则", "ok");
        await loadState();
      } catch (err) {
        showToast(err.message, "err");
      }
    } else if (t.dataset.botDispatch) {
      const botId = t.dataset.botDispatch;
      switchTab("overview");
      setDispatchMode("bot");
      $("dispatchBot").value = botId;
      updateDispatchBotHint();
      syncDispatchCwdFromSelection(true);
      $("dispatchTask").focus();
      showToast(`已选中 Bot「${botId}」，请输入任务说明`, "ok");
    } else if (t.dataset.botEdit) {
      openBotDialog(t.dataset.botEdit, false);
    } else if (t.dataset.botClone) {
      openBotDialog(t.dataset.botClone, true);
    } else if (t.dataset.botDel) {
      deleteBot(t.dataset.botDel);
    } else if (t.dataset.cronEdit !== undefined) {
      openCronDialog(Number(t.dataset.cronEdit));
    } else if (t.dataset.ruleEdit !== undefined) {
      openRuleDialog(Number(t.dataset.ruleEdit));
    } else if (t.dataset.ruleDel !== undefined) {
      deleteRule(Number(t.dataset.ruleDel));
    } else if (t.dataset.sourceEdit) {
      openSourceDialog(t.dataset.sourceEdit);
    } else if (t.dataset.sourceDel) {
      deleteSource(t.dataset.sourceDel);
    } else if (t.dataset.sourceSecret) {
      openSecretDialog(t.dataset.sourceSecret);
    } else if (t.dataset.askRemove !== undefined) {
      currentAskFirst.splice(Number(t.dataset.askRemove), 1);
      renderAskFirstEditor();
    } else if (t.dataset.decisionDel) {
      const id = t.dataset.decisionDel;
      if (!confirm("确认删除这条长期决策？")) return;
      try {
        await api(`/api/decisions/${encodeURIComponent(id)}`, { method: "DELETE" });
        showToast("已删除该长期决策", "ok");
        await loadDecisions();
      } catch (err) {
        showToast(err.message, "err");
      }
    } else if (t.dataset.meetingReplay) {
      openMeetingReplayDialog(t.dataset.meetingReplay);
    } else if (t.dataset.pickMeeting) {
      selectedMeetingId = t.dataset.pickMeeting;
      renderMeetingReplaySidebar();
    } else if (t.dataset.copy) {
      navigator.clipboard?.writeText(t.dataset.copy);
      showToast("已复制到剪贴板", "ok");
    }
  });

  // 先问清单预设勾选框联动
  $("askFirstPresets").addEventListener("change", (e) => {
    const cb = e.target.closest("input[data-ask-preset]");
    if (!cb) return;
    const item = cb.dataset.askPreset;
    if (cb.checked) {
      if (!currentAskFirst.includes(item)) currentAskFirst.push(item);
    } else {
      currentAskFirst = currentAskFirst.filter((x) => x !== item);
    }
    renderAskFirstEditor();
  });

  // 顶部与中台控制
  $("btnRefresh").onclick = () => {
    loadState();
    loadWorkspace();
    loadRulesAndConfig();
    if (activeTab === "bots") loadClis(false);
    if (activeTab === "events") loadEventsMeta();
    if (activeTab === "feishu") {
      loadFeishuStatus();
      loadDecisions();
    }
    if (activeTab === "logs") loadLogs();
  };
  $("btnStartHub").onclick = () => hubAction("start", "启动中台");
  $("btnBannerStart").onclick = () => hubAction("start", "启动中台");
  $("btnBannerRestart").onclick = () => hubAction("restart", "重启中台");
  $("btnLogStart").onclick = () => hubAction("start", "启动中台");
  $("btnLogRestart").onclick = () => hubAction("restart", "重启中台");
  $("btnLogStop").onclick = () => hubAction("stop", "停止中台");
  $("btnRestartForCap").onclick = () => hubAction("restart", "重启中台");

  $("btnTry").onclick = async () => {
    try {
      await api("/api/try", { method: "POST" });
      showToast("试跑事件已发出，等待响应...", "ok");
      await loadState();
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  // Bot 工坊
  $("btnScanClis").onclick = () => loadClis(true);
  $("btnProbeAgy").onclick = () => probeAgy(true);
  $("btnDialogProbe").onclick = () => probeModelsForPreset($("botPreset").value, { force: true, silent: false });
  $("btnNewBot").onclick = () => openBotDialog(null, false);
  $("btnCloseBotDialog").onclick = () => $("botDialog").close();
  $("botPreset").onchange = () => applyBotPresetUI(true);
  $("botProxyMode").onchange = updateBotProxyUI;
  $("botModelSelect").onchange = () => {
    if ($("botModelSelect").value) $("botModelInput").value = $("botModelSelect").value;
  };
  $("botEffortSelect").onchange = () => {
    if ($("botEffortSelect").value) $("botEffortInput").value = $("botEffortSelect").value;
  };
  $("btnSaveBot").onclick = saveBotFromDialog;

  $("btnSetupDshWrapper").onclick = async () => {
    $("btnSetupDshWrapper").disabled = true;
    try {
      const res = await api("/api/clis/dsh-wrapper", { method: "POST", body: "{}" });
      showToast(res.message || "DSH Desktop CLI 包装器已生成并验证通过", "ok");
      await loadClis(false);
    } catch (err) {
      showToast(err.message, "err");
    } finally {
      $("btnSetupDshWrapper").disabled = false;
    }
  };

  $("btnSaveCapacity").onclick = async () => {
    try {
      const res = await api("/api/config/worker", {
        method: "PUT",
        body: JSON.stringify({ capacity: Number($("workerCapacity").value) }),
      });
      showToast(res.message || "全局并发数已保存", "ok");
      await loadRulesAndConfig();
      await loadState();
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  // 定时与事件中心
  $("btnNewCron").onclick = () => openCronDialog(-1);
  $("btnCloseCronDialog").onclick = () => $("cronDialog").close();
  $("cronTo").onchange = () => {
    const bot = currentWorkspace.bots.find((b) => b.id === $("cronTo").value);
    if (bot?.cwd && editingCronIndex < 0) $("cronCwd").value = bot.cwd;
  };
  $("cronFreq").onchange = buildCronExprFromUI;
  $("cronHour").oninput = buildCronExprFromUI;
  $("cronMinute").oninput = buildCronExprFromUI;
  $("cronInterval").onchange = buildCronExprFromUI;
  $("cronWeekdaysField").addEventListener("change", buildCronExprFromUI);
  $("cronExpr").oninput = () => {
    $("cronFreq").value = "custom";
    buildCronExprFromUI();
  };
  $("btnSaveCron").onclick = saveCronFromDialog;

  const importPreset = async (preset) => {
    try {
      const agentId = currentWorkspace.bots[0]?.id || Object.keys(currentRules?.agents || {})[0];
      const res = await api("/api/templates/rule", {
        method: "POST",
        body: JSON.stringify({ preset, agentId, cwd: getDefaultCwd() }),
      });
      showToast(res.message || "模板已导入", "ok");
      await loadRulesAndConfig();
    } catch (err) {
      showToast(err.message, "err");
    }
  };
  $("btnPresetMorning").onclick = () => importPreset("morning-brief");
  $("btnPresetWatch").onclick = () => importPreset("health-watch");

  $("btnRefreshEventsMeta").onclick = loadEventsMeta;
  $("btnNewSource").onclick = () => openSourceDialog(null);
  $("btnCloseSourceDialog").onclick = () => $("sourceDialog").close();
  $("btnSaveSource").onclick = saveSourceFromDialog;
  $("btnCloseSecretDialog").onclick = () => $("secretDialog").close();
  $("btnSaveSecret").onclick = saveSecretFromDialog;

  $("btnNewRule").onclick = () => openRuleDialog(-1, "event");
  $("btnCloseRuleDialog").onclick = () => $("ruleDialog").close();
  $("rlWhenType").onchange = toggleRuleWhenUI;
  $("btnSaveRuleForm").onclick = saveRuleFromDialog;

  $("btnEmitEvent").onclick = async () => {
    const type = $("emitType").value.trim();
    const subject = $("emitSubject").value.trim();
    const summary = $("emitSummary").value.trim();
    const detail = $("emitDetail").value.trim();
    const link = $("emitLink").value.trim();
    if (!type) return showToast("请填写事件类型（type）", "err");
    $("btnEmitEvent").disabled = true;
    try {
      const res = await api("/api/events/emit", {
        method: "POST",
        body: JSON.stringify({ type, subject, summary, detail, link: link || undefined }),
      });
      const routed = res.routed || res.data?.routed || [];
      $("emitResult").innerHTML = routed.length
        ? `<span class="c-green">已发送！命中规则：${routed.map((r) => `<code>${esc(r)}</code>`).join("、")}</span>`
        : `<span class="c-yellow">事件已入队，但未命中任何规则（请检查规则的 source 与 types 通配）</span>`;
      showToast(routed.length ? `模拟事件已命中 ${routed.length} 条规则` : "事件已发出，但未命中规则", "ok");
      setTimeout(loadState, 800);
    } catch (err) {
      $("emitResult").innerHTML = `<span class="c-red">发送失败：${esc(err.message)}</span>`;
      showToast(err.message, "err");
    } finally {
      $("btnEmitEvent").disabled = false;
    }
  };

  $("btnToggleRawJson").onclick = () => $("rawJsonSection").classList.toggle("hidden");
  $("btnReloadRules").onclick = loadRulesAndConfig;
  $("btnSaveRules").onclick = async () => {
    try {
      const res = await api("/api/rules", {
        method: "PUT",
        body: JSON.stringify({ content: $("rulesEditor").value }),
      });
      showToast(res.message || "保存成功", "ok");
      await loadRulesAndConfig();
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  // 飞书绑定、测试与授权记忆
  $("btnBindFeishu").onclick = async () => {
    $("btnBindFeishu").disabled = true;
    try {
      const res = await api("/api/feishu/setup", {
        method: "POST",
        body: JSON.stringify({
          openId: $("feishuOpenId").value.trim(),
          setDefault: $("feishuSetDefault").checked,
          autoRestart: $("feishuAutoRestart").checked,
        }),
      });
      showToast(res.message, "ok");
      await loadFeishuStatus();
      await loadRulesAndConfig();
      await loadState();
    } catch (err) {
      showToast(err.message, "err");
    } finally {
      $("btnBindFeishu").disabled = false;
    }
  };

  $("btnUnbindFeishu").onclick = async () => {
    if (!confirm("确认解除飞书通道绑定？")) return;
    try {
      const res = await api("/api/feishu", { method: "DELETE" });
      showToast(res.message, "ok");
      await loadFeishuStatus();
      await loadRulesAndConfig();
      await loadState();
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  $("btnTestFeishu").onclick = runFeishuTestCard;

  $("btnDshPluginsPreset").onclick = () => {
    renderDshPluginsGrid(["dsh-mnemon", "dsh-agent-persona", "dsh-thinking-language", "cc-safety-net"]);
  };
  $("btnDshPluginsClear").onclick = () => {
    renderDshPluginsGrid([]);
  };
  $("btnDshPluginsRefresh").onclick = async () => {
    const keep = getSelectedDshPlugins();
    await loadDshPlugins(true);
    renderDshPluginsGrid(keep);
  };

  $("btnRefreshFeishuInbound").onclick = loadFeishuInbound;
  $("btnNewFeishuSession").onclick = async () => {
    $("btnNewFeishuSession").disabled = true;
    try {
      const res = await api("/api/feishu/inbound/new-session", { method: "POST", body: "{}" });
      renderFeishuInbound(res);
      await loadRulesAndConfig();
      showToast(res.message || "已开启总控新会话", "ok");
    } catch (err) {
      showToast(err.message, "err");
    } finally {
      $("btnNewFeishuSession").disabled = false;
    }
  };
  $("inboundDefaultType").onchange = () => {
    renderInboundTargetSelect($("inboundDefaultType").value, "");
  };
  $("btnToggleFeishuInbound").onclick = async () => {
    $("btnToggleFeishuInbound").disabled = true;
    try {
      const res = await api("/api/feishu/inbound/toggle", { method: "POST", body: "{}" });
      renderFeishuInbound(res);
      showToast(res.message || "飞书监听状态已更新", "ok");
    } catch (err) {
      showToast(err.message, "err");
    } finally {
      $("btnToggleFeishuInbound").disabled = false;
    }
  };
  $("btnSaveFeishuInbound").onclick = async () => {
    $("btnSaveFeishuInbound").disabled = true;
    try {
      const res = await api("/api/feishu/inbound", {
        method: "PUT",
        body: JSON.stringify({
          defaultTargetType: $("inboundDefaultType").value,
          defaultTargetId: $("inboundDefaultTarget").value,
          allowSenders: $("inboundAllowSenders").value,
          continuousChat: Boolean($("inboundContinuousChat")?.checked),
          allowGroup: $("inboundAllowGroup").checked,
          replyAck: $("inboundReplyAck").checked,
        }),
      });
      renderFeishuInbound(res);
      showToast(res.message || "飞书反向派任务配置已保存", "ok");
    } catch (err) {
      showToast(err.message, "err");
    } finally {
      $("btnSaveFeishuInbound").disabled = false;
    }
  };

  $("btnRefreshDecisions").onclick = loadDecisions;
  $("btnAddAskFirst").onclick = () => {
    const val = $("askFirstInput").value.trim();
    if (!val) return;
    if (!currentAskFirst.includes(val)) currentAskFirst.push(val);
    $("askFirstInput").value = "";
    renderAskFirstEditor();
  };
  $("btnSaveAskFirst").onclick = async () => {
    try {
      const res = await api("/api/ask-first", {
        method: "PUT",
        body: JSON.stringify({ askFirst: currentAskFirst }),
      });
      showToast(res.message || "先问清单已校验并保存", "ok");
      await loadRulesAndConfig();
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  $("btnAddDecision").onclick = async () => {
    const scope = $("decisionScope").value.trim() || "全局";
    const text = $("decisionText").value.trim();
    if (!text) return showToast("请填写长期决策内容", "err");
    try {
      const res = await api("/api/decisions", {
        method: "POST",
        body: JSON.stringify({ scope, text }),
      });
      showToast(res.message || "已添加到长期决策库", "ok");
      $("decisionText").value = "";
      await loadDecisions();
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  // 日志、会议与详情弹窗
  $("btnCloseWhy").onclick = () => $("whyDialog").close();
  $("btnRefreshMeetings").onclick = loadMeetings;
  $("btnOpenMeetingsModal").onclick = () => openMeetingReplayDialog();
  $("btnCloseStartMeeting").onclick = () => $("startMeetingDialog").close();
  $("btnSubmitStartMeeting").onclick = submitStartMeeting;
  $("btnCloseMeetingReplay").onclick = () => {
    clearTimeout(meetingPollTimer);
    $("meetingReplayDialog").close();
  };
  $("btnReplayRefresh").onclick = () => loadMeetings();
  $("btnRefreshLogs").onclick = loadLogs;
  logTimer = setInterval(() => {
    if (!$("view-logs").classList.contains("hidden") && $("logAutoRefresh").checked) {
      loadLogs();
    }
  }, 3000);
}

setupEventHandlers();
Promise.all([loadRulesAndConfig(), loadWorkspace(), loadClis(false), loadMeetings()]).then(() => {
  populateDispatchControls();
});
loadState();
setInterval(loadState, 8000);
