/**
 * 只读小组会议室执行器（零外部依赖 Node.js 脚本，由中台 command 规则在单轮内调用）。
 * 核心职责：
 * 1. 读取 AGENT_AUTOLOOP_CONTEXT 与 workspace.json 中的小组配置（成员、组长、最大轮次 1~10、发言可见策略）。
 * 2. 强制以只读权限调用各成员 Bot（ACP plan 模式并拦截写权限、Claude plan、Codex read-only、DSH read-only 且绑定 DSH_HOME、--patch 模型覆盖及按需桌面插件 profile），防止讨论阶段误改文件。
 * 3. 按「首轮并行盲说 → 组长中场提炼裁决 → 第2..N轮按可见策略聚焦讨论 → 散会后由组长自主决定是否上报主节点」执行，
 *    整场多轮会议在中台内核仅占 1 跳（1 个 run），并实时将结构化回放记录落盘到 .autoloop/meetings/。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildProxyEnv } from "./bot-env-runner.mjs";
import {
  DSH_WRAPPER_PATH,
  detectDshHome,
  dshBotWrapperPaths,
  ensureDshBotWrapper,
} from "./cli-discovery.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
const HOME = resolve(process.env.AGENT_AUTOLOOP_HOME || join(REPO_ROOT, ".autoloop"));
const WORKSPACE_FILE = join(HOME, "workspace.json");
const MEETINGS_DIR = join(HOME, "meetings");
const POWERSHELL = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

function parseCliArgs(argv) {
  let groupId = "";
  let mock = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--group" && i + 1 < argv.length) {
      groupId = argv[++i];
    } else if (argv[i] === "--mock") {
      mock = true;
    }
  }
  return { groupId, mock };
}

function readContext() {
  const ctxFile = process.env.AGENT_AUTOLOOP_CONTEXT;
  if (!ctxFile || !existsSync(ctxFile)) {
    return {
      events: [{ id: "manual", type: "meeting", subject: `meeting-${Date.now()}`, summary: "小组议题讨论", detail: "" }],
    };
  }
  return JSON.parse(readFileSync(ctxFile, "utf8"));
}

function resolveCommandSpec(argv) {
  if (process.platform !== "win32") return [argv[0], argv.slice(1)];
  let program = argv[0];
  if (!/[\\/]/.test(program)) {
    const exts = [".exe", ".com", ".cmd", ".bat", ".ps1"];
    for (const entry of (process.env.PATH || "").split(";")) {
      const dir = entry.trim().replace(/^"(.*)"$/, "$1");
      if (!dir) continue;
      for (const ext of exts) {
        const candidate = join(dir, program.toLowerCase().endsWith(ext) ? program : `${program}${ext}`);
        if (existsSync(candidate)) {
          program = candidate;
          break;
        }
      }
      if (/[\\/]/.test(program)) break;
    }
  }
  if (/\.cmd$/i.test(program) && existsSync(program)) {
    const shim = readFileSync(program, "utf8");
    const entry = /"%(?:dp0%|~dp0)\\?([^"\r\n]+\.(?:[cm]?js|exe))"\s+%\*/i.exec(shim);
    if (entry) {
      if (/\.exe$/i.test(entry[1])) return [resolve(dirname(program), entry[1]), argv.slice(1)];
      const adjNode = join(dirname(program), "node.exe");
      return [existsSync(adjNode) ? adjNode : process.execPath, [resolve(dirname(program), entry[1]), ...argv.slice(1)]];
    }
  }
  if (/\.ps1$/i.test(program)) {
    return [POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", program, ...argv.slice(1)]];
  }
  return [program, argv.slice(1)];
}

function spawnText(argv, { cwd, env, timeoutMs = 240_000 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const [cmd, args] = resolveCommandSpec(argv);
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      rejectRun(new Error(`调用超时（${Math.round(timeoutMs / 1000)}秒）`));
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rejectRun(err);
    });
    child.on("exit", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

async function runAcpReadOnly(bot, prompt, { timeoutMs = 240_000 } = {}) {
  const cwd = existsSync(bot.cwd) ? bot.cwd : HOME;
  const cmdArgv = Array.isArray(bot.command) && bot.command.length ? bot.command : ["agy", "acp"];
  const [program, args] = resolveCommandSpec(cmdArgv);

  return await new Promise((resolveAcp, rejectAcp) => {
    const child = spawn(program, args, {
      cwd,
      env: buildProxyEnv(process.env, bot.proxyMode, bot.proxyUrl),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const pending = new Map();
    let nextId = 0;
    let buf = "";
    let stderr = "";
    let sessionId = "";
    let collecting = false;
    let text = "";
    let messageId;
    let boundary = false;
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      if (err) rejectAcp(err);
      else resolveAcp(val);
    };

    const timer = setTimeout(() => {
      finish(new Error(`ACP 只读会话超时（${Math.round(timeoutMs / 1000)}秒）`));
    }, timeoutMs);

    const send = (obj) => {
      if (child.stdin.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
    };

    const rpc = (method, params) =>
      new Promise((res, rej) => {
        const id = ++nextId;
        pending.set(id, { resolve: res, reject: rej });
        send({ id, method, params });
      });

    const onUpdate = (update) => {
      if (!update) return;
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        if (update.messageId ? update.messageId !== messageId : boundary) text = "";
        messageId = update.messageId;
        boundary = false;
        text += update.content.text;
      } else if (
        ["tool_call", "agent_thought_chunk", "user_message_chunk"].includes(update.sessionUpdate) ||
        (update.sessionUpdate === "tool_call_update" && ["completed", "failed"].includes(update.status))
      ) {
        boundary = true;
      }
    };

    const onLine = (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.method === "session/update" && collecting && msg.params?.sessionId === sessionId) {
        onUpdate(msg.params.update);
      } else if (msg.method && msg.id !== undefined) {
        if (msg.method === "session/request_permission" && msg.params?.sessionId === sessionId) {
          // 会议室强制只读：仅放行 read 与 search，坚决拒绝任何写/执行操作
          const kind = msg.params?.toolCall?.kind;
          const allow = kind === "read" || kind === "search";
          const option = (msg.params?.options || []).find((o) => o.kind === (allow ? "allow_once" : "reject_once"));
          const outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
          send({ id: msg.id, result: { outcome } });
        } else {
          send({ id: msg.id, error: { code: -32601, message: "不支持此方法" } });
        }
      } else if (pending.has(msg.id)) {
        const req = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) req.reject(new Error(msg.error.message || "ACP 错误"));
        else req.resolve(msg.result);
      }
    };

    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => finish(err));
    child.on("exit", (code) => {
      if (!settled) finish(new Error(`ACP 提前退出（码 ${code}）${stderr ? `：${stderr.slice(-300)}` : ""}`));
    });

    (async () => {
      const init = await rpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "autoloop-meeting", version: "1.0" },
      });
      if (init?.protocolVersion !== 1) throw new Error(`不支持 ACP 版本：${init?.protocolVersion}`);
      const offered = await rpc("session/new", { cwd, mcpServers: [] });
      sessionId = offered?.sessionId || "";
      if (!sessionId) throw new Error("ACP 未返回 sessionId");

      const configOpts = Array.isArray(offered?.configOptions) ? offered.configOptions : [];
      const findOpt = (cat) => {
        const o = configOpts.find((x) => x?.category === cat && Array.isArray(x.options));
        const items = o?.options?.flatMap((i) => (Array.isArray(i?.options) ? i.options : [i])) || [];
        return { id: o?.id, values: items.map((i) => i?.value).filter((v) => typeof v === "string") };
      };

      if (bot.model) {
        const available = (offered?.models?.availableModels || []).map((m) => m?.modelId).filter(Boolean);
        const opt = findOpt("model");
        if (available.includes(bot.model)) {
          await rpc("session/set_model", { sessionId, modelId: bot.model });
        } else if (opt.id && opt.values.includes(bot.model)) {
          await rpc("session/set_config_option", { sessionId, configId: opt.id, value: bot.model });
        }
      }
      if (bot.effort) {
        const opt = findOpt("thought_level");
        if (opt.id && opt.values.includes(bot.effort)) {
          await rpc("session/set_config_option", { sessionId, configId: opt.id, value: bot.effort });
        }
      }

      // 强制切换到 plan 只读模式（如 ACP 支持）
      const modeOpt = findOpt("mode");
      if (modeOpt.id && modeOpt.values.includes("plan")) {
        await rpc("session/set_config_option", { sessionId, configId: modeOpt.id, value: "plan" }).catch(() => {});
      } else if ((offered?.modes?.availableModes || []).some((m) => m?.id === "plan")) {
        await rpc("session/set_mode", { sessionId, modeId: "plan" }).catch(() => {});
      }

      collecting = true;
      const result = await rpc("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
      if (result?.stopReason !== "end_turn") throw new Error(`ACP 未正常结束：${result?.stopReason}`);
      if (!text.trim()) throw new Error("ACP 未返回有效文字");
      finish(null, text.trim());
    })().catch((err) => finish(err));
  });
}

function cleanClaudeEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("CLAUDE_CODE_")) delete env[key];
  }
  return env;
}

async function invokeBotReadOnly(bot, prompt, { mock = false, role = "member", round = 1 } = {}) {
  if (mock) {
    if (role === "leader") {
      if (round < 2) {
        return JSON.stringify({
          action: "continue",
          consensus: `第 ${round} 轮各成员已从各自专业视角提出初步分析，核心目标方向一致。`,
          disagreements: "关于边界条件校验与测试用例颗粒度仍需进一步对齐。",
          summaryForNextRound: `成员已就基础方案达成共识；存在待对齐分歧：边界条件与测试颗粒度。`,
          nextSpeakers: [],
          followUpPrompt: "请针对上述分歧补充一条最关键的可执行建议（100字以内）。",
        });
      }
      return JSON.stringify({
        action: "conclude",
        consensus: "全员已就方案、边界检查与验证方式达成一致结论。",
        disagreements: "无未决分歧。",
        finalConclusion: `小组经 ${round} 轮只读评审达成一致，形成可执行方案并建议向上汇报推进实施。`,
        reportToMainLeader: true,
        reportSummary: "只读小组会议已达成一致评审结论，请主节点按纪要分派执行。",
      });
    }
    return `【${bot.name} 第 ${round} 轮意见】从${bot.rolePrompt.slice(0, 24)}视角分析：建议先明确输入校验边界与自动化验证用例，保持只读评审阶段不修改任何代码文件。`;
  }

  const cwd = existsSync(bot.cwd) ? bot.cwd : HOME;
  if (bot.use === "acp") {
    return await runAcpReadOnly(bot, prompt);
  }
  if (bot.use === "claude") {
    const argv = [
      bot.program || "claude",
      "-p",
      prompt,
      "--output-format",
      "text",
      "--permission-mode",
      "plan",
      ...(bot.model ? ["--model", bot.model] : []),
      ...(bot.effort ? ["--effort", bot.effort] : []),
    ];
    const res = await spawnText(argv, {
      cwd,
      env: buildProxyEnv(cleanClaudeEnv(), bot.proxyMode, bot.proxyUrl),
    });
    if (res.code !== 0) throw new Error(`claude 退出码 ${res.code}：${(res.stderr || res.stdout).slice(-300)}`);
    return res.stdout.trim();
  }
  if (bot.use === "codex") {
    const argv = [
      bot.program || "codex",
      "exec",
      "--sandbox",
      "read-only",
      "--color",
      "never",
      ...(bot.model ? ["-m", bot.model] : []),
      ...(bot.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(bot.effort)}`] : []),
      prompt,
    ];
    const res = await spawnText(argv, {
      cwd,
      env: buildProxyEnv(process.env, bot.proxyMode, bot.proxyUrl),
    });
    if (res.code !== 0) throw new Error(`codex 退出码 ${res.code}：${(res.stderr || res.stdout).slice(-300)}`);
    return res.stdout.trim();
  }
  if (bot.use === "dsh") {
    let dshProg = bot.program || (existsSync(DSH_WRAPPER_PATH) ? DSH_WRAPPER_PATH : "dsh");
    const hasCustomProxy = bot.proxyMode === "direct" || bot.proxyMode === "custom";
    if (bot.model || bot.effort || (Array.isArray(bot.dshPlugins) && bot.dshPlugins.length) || hasCustomProxy) {
      const { wrapperPath } = dshBotWrapperPaths(bot.id);
      if (existsSync(wrapperPath)) {
        dshProg = wrapperPath;
      } else {
        dshProg = ensureDshBotWrapper({
          botId: bot.id,
          model: bot.model,
          effort: bot.effort,
          plugins: bot.dshPlugins,
          proxyMode: bot.proxyMode,
          proxyUrl: bot.proxyUrl,
          baseProgram: bot.program,
        }).wrapperPath;
      }
    }
    const dshHome = detectDshHome();
    const baseDshEnv = dshHome && !process.env.DSH_HOME ? { ...process.env, DSH_HOME: dshHome } : process.env;
    const dshEnv = buildProxyEnv(baseDshEnv, bot.proxyMode, bot.proxyUrl);
    const argv = [
      dshProg,
      "headless",
      "--json",
      "--permission-mode",
      "read-only",
      "--approval-policy",
      "never",
      prompt,
    ];
    const res = await spawnText(argv, { cwd, env: dshEnv });
    let finalText = "";
    for (const line of res.stdout.split("\n")) {
      try {
        const ev = JSON.parse(line);
        if (ev?.type === "final" && typeof ev.text === "string") finalText = ev.text;
      } catch {
        /* ignore */
      }
    }
    if (res.code !== 0 || !finalText.trim()) {
      throw new Error(`dsh 退出码 ${res.code}：${(res.stderr || res.stdout).slice(-300)}`);
    }
    return finalText.trim();
  }
  const tpl = Array.isArray(bot.command) && bot.command.length ? bot.command : [bot.program || "echo", "{prompt}"];
  const argv = tpl.map((part) =>
    part
      .replaceAll("{prompt}", prompt)
      .replaceAll("{model}", bot.model || "")
      .replaceAll("{effort}", bot.effort || "")
      .replaceAll("{cwd}", cwd)
      .replaceAll("{context}", process.env.AGENT_AUTOLOOP_CONTEXT || ""),
  );
  const res = await spawnText(argv, {
    cwd,
    env: buildProxyEnv(process.env, bot.proxyMode, bot.proxyUrl),
  });
  if (res.code !== 0) throw new Error(`命令退出码 ${res.code}：${(res.stderr || res.stdout).slice(-300)}`);
  return res.stdout.trim();
}

function parseLeaderDecision(rawText, round, maxRounds) {
  const cleaned = String(rawText || "").trim();
  const fence = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n\s*```/i.exec(cleaned);
  const candidates = [];
  if (fence) candidates.push(fence[1]);
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(cleaned.slice(firstBrace, lastBrace + 1));

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (obj && typeof obj === "object") {
        const mustStop = round >= maxRounds || obj.action === "conclude";
        return {
          action: mustStop ? "conclude" : "continue",
          consensus: String(obj.consensus || "").trim(),
          disagreements: String(obj.disagreements || "").trim(),
          summaryForNextRound: String(obj.summaryForNextRound || obj.consensus || "").trim(),
          nextSpeakers: Array.isArray(obj.nextSpeakers) ? obj.nextSpeakers.map(String) : [],
          followUpPrompt: String(obj.followUpPrompt || "").trim(),
          finalConclusion: String(obj.finalConclusion || obj.consensus || cleaned).trim(),
          reportToMainLeader: Boolean(obj.reportToMainLeader),
          reportSummary: String(obj.reportSummary || obj.finalConclusion || obj.consensus || "").trim(),
        };
      }
    } catch {
      /* try next */
    }
  }

  return {
    action: "conclude",
    consensus: cleaned.slice(0, 500),
    disagreements: "",
    summaryForNextRound: "",
    nextSpeakers: [],
    followUpPrompt: "",
    finalConclusion: cleaned || "组长已结束会议",
    reportToMainLeader: false,
    reportSummary: cleaned.slice(0, 180),
  };
}

function renderMarkdownTranscript(record) {
  const lines = [
    `# 小组只读会议纪要：${record.groupName}`,
    "",
    `- 会议编号：\`${record.id}\``,
    `- 状态：${record.status}`,
    `- 组长：${record.leaderName} (\`${record.leaderId}\`)`,
    `- 可见策略：${record.visibilityMode} · 轮次：${record.rounds.length}/${record.maxRounds}`,
    `- 主题：${record.topic}`,
    record.detail ? `- 背景详情：${record.detail}` : "",
    "",
  ].filter((x) => x !== undefined);

  for (const r of record.rounds) {
    lines.push(`## 第 ${r.round} 轮${r.round === 1 ? "（并行盲说）" : ""}`, "");
    if (r.promptNote) lines.push(`> 议题提示：${r.promptNote}`, "");
    for (const sp of r.speeches) {
      lines.push(`### ${sp.botName} (\`${sp.botId}\`)${sp.error ? " [出错]" : ""}`, "");
      lines.push(sp.error ? `调用失败：${sp.error}` : sp.text, "");
    }
    if (r.leaderDecision) {
      lines.push(`### 组长中场裁决 (${r.leaderDecision.action === "conclude" ? "散会" : "继续下一轮"})`, "");
      if (r.leaderDecision.consensus) lines.push(`- **已达成共识**：${r.leaderDecision.consensus}`);
      if (r.leaderDecision.disagreements) lines.push(`- **待解分歧**：${r.leaderDecision.disagreements}`);
      if (r.leaderDecision.followUpPrompt) lines.push(`- **下轮追问**：${r.leaderDecision.followUpPrompt}`);
      lines.push("");
    }
  }

  if (record.finalConclusion) {
    lines.push("## 最终会议结论", "", record.finalConclusion, "");
    lines.push(
      `- **是否上报主节点**：${record.reportToMainLeader ? `是（→ ${record.reportTarget || "主节点"}）` : "否（组内闭环结案）"}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function persistMeeting(jsonFile, mdFile, record) {
  writeAtomic(jsonFile, `${JSON.stringify(record, null, 2)}\n`);
  writeAtomic(mdFile, renderMarkdownTranscript(record));
}

async function runMeeting() {
  const { groupId, mock } = parseCliArgs(process.argv.slice(2));
  if (!groupId) throw new Error("缺少 --group <groupId> 参数");
  if (!existsSync(WORKSPACE_FILE)) throw new Error(`找不到工作区文件：${WORKSPACE_FILE}`);

  const ws = JSON.parse(readFileSync(WORKSPACE_FILE, "utf8"));
  const group = (ws.canvas?.groups || []).find((g) => g.id === groupId);
  if (!group) throw new Error(`找不到小组「${groupId}」`);

  const botMap = new Map((ws.bots || []).map((b) => [b.id, b]));
  const members = (group.botIds || []).map((id) => botMap.get(id)).filter(Boolean);
  if (members.length < 2) throw new Error(`小组「${group.name}」有效成员不足 2 个`);

  const leaderBot = botMap.get(group.groupLeaderId) || members[0];
  const speakers = members.filter((b) => b.id !== leaderBot.id);
  const maxRounds = Math.min(10, Math.max(1, Number(group.maxPeerRounds) || 3));
  const visibilityMode = ["leader-summary", "full-shared", "blind-only"].includes(group.visibilityMode)
    ? group.visibilityMode
    : "leader-summary";

  const edges = ws.canvas?.edges || [];
  const reportTargets = [
    ...new Set([
      ...edges.filter((e) => e.kind === "report" && members.some((m) => m.id === e.from)).map((e) => e.to),
      ...edges.filter((e) => e.kind === "delegate" && members.some((m) => m.id === e.to)).map((e) => e.from),
    ]),
  ].filter((id) => botMap.has(id));

  const ctx = readContext();
  const events = Array.isArray(ctx.events) ? ctx.events : [];
  const topic = events.map((e) => e.summary).filter(Boolean).join("；") || `${group.name} 协同评审`;
  const detail = events.map((e) => e.detail).filter(Boolean).join("\n\n---\n\n");
  const subject = events.find((e) => e.subject)?.subject || `meeting-${Date.now()}`;

  const meetingId = `mtg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const jsonFile = join(MEETINGS_DIR, `${meetingId}.json`);
  const mdFile = join(MEETINGS_DIR, `${meetingId}.md`);

  const record = {
    id: meetingId,
    groupId: group.id,
    groupName: group.name,
    leaderId: leaderBot.id,
    leaderName: leaderBot.name,
    members: members.map((m) => ({ id: m.id, name: m.name })),
    visibilityMode,
    maxRounds,
    topic,
    detail,
    subject,
    status: "running",
    startedAt: new Date().toISOString(),
    endedAt: null,
    rounds: [],
    finalConclusion: "",
    reportToMainLeader: false,
    reportTarget: reportTargets[0] || null,
    reportSummary: "",
    transcriptMdPath: mdFile,
  };
  persistMeeting(jsonFile, mdFile, record);

  let lastDecision = null;
  let activeSpeakers = speakers;

  for (let round = 1; round <= maxRounds; round++) {
    const promptNote = round === 1 ? "首轮独立盲说（互不可见）" : lastDecision?.followUpPrompt || "继续聚焦分歧收敛";
    const speeches = await Promise.all(
      activeSpeakers.map(async (bot) => {
        const promptParts = [
          `【只读小组会议 · 第 ${round}/${maxRounds} 轮】你是「${bot.name}」（职责：${bot.rolePrompt}）。`,
          `⚠️ 当前处于只读会议室，严禁修改、创建或删除任何文件，只做分析、评审与观点输出。`,
          `会议主题：${topic}`,
          detail ? `背景资料：\n${detail.slice(0, 3000)}` : "",
        ];
        if (round === 1) {
          promptParts.push("本轮为【并行盲说】，你看不到其他组员发言，请完全独立地从你的专业角度给出关键结论与风险建议（建议 300 字以内，直奔主题）。");
        } else {
          if (visibilityMode === "leader-summary") {
            promptParts.push(
              `组长提炼的当前共识与分歧摘要：\n${lastDecision?.summaryForNextRound || lastDecision?.consensus || ""}`,
              lastDecision?.disagreements ? `待解分歧：${lastDecision.disagreements}` : "",
              `（如需查阅某位组员完整原文，可只读查看会议纪要文件：${mdFile}）`,
            );
          } else if (visibilityMode === "full-shared") {
            const prevRound = record.rounds[record.rounds.length - 1];
            const prevText = (prevRound?.speeches || [])
              .map((s) => `- ${s.botName}：${s.error ? `(失败: ${s.error})` : s.text}`)
              .join("\n");
            promptParts.push(`上一轮全员完整发言如下：\n${prevText}`);
          }
          promptParts.push(`组长本轮追问：${lastDecision?.followUpPrompt || "请针对上述情况补充或修正你的意见（250字以内）。"}`);
        }

        try {
          const text = await invokeBotReadOnly(bot, promptParts.filter(Boolean).join("\n\n"), {
            mock,
            role: "member",
            round,
          });
          return { botId: bot.id, botName: bot.name, text, error: null };
        } catch (err) {
          return { botId: bot.id, botName: bot.name, text: "", error: err.message };
        }
      }),
    );

    const roundEntry = { round, promptNote, speeches, leaderDecision: null };
    record.rounds.push(roundEntry);
    persistMeeting(jsonFile, mdFile, record);

    const speechText = speeches
      .map((s) => `### ${s.botName} (${s.botId})\n${s.error ? `调用失败：${s.error}` : s.text}`)
      .join("\n\n");
    const leaderPrompt = [
      `【小组会议主持 · 第 ${round}/${maxRounds} 轮结束】你是小组「${group.name}」的组长「${leaderBot.name}」。`,
      `⚠️ 当前为只读会议模式，不要修改文件。`,
      `会议主题：${topic}`,
      `本轮各组员发言：\n${speechText}`,
      `可选继续点名发言成员 ID：${speakers.map((s) => `${s.id}(${s.name})`).join("、")}`,
      reportTargets.length
        ? `上级主节点：${reportTargets[0]}。散会后由你自主决定是否需要向上级汇报（组内已消化解决且无需主节点派工/决策时可不汇报）。`
        : "当前小组未连接上级主节点，散会后直接总结即可。",
      round >= maxRounds
        ? `注意：已达最大轮次上限 ${maxRounds} 轮，本轮必须输出 action: "conclude" 散会。`
        : "若已无关键分歧，建议立即散会（action: \"conclude\"）以节省资源；若仍有关键分歧需要补充，设 action: \"continue\"。",
      `请严格只输出一个 JSON 代码块，字段如下：\n` +
        '```json\n' +
        `{"action":"continue 或 conclude","consensus":"已达成共识","disagreements":"剩余分歧","summaryForNextRound":"给下一轮组员看的简明摘要","nextSpeakers":["需要继续发言的成员id，空数组表示全员"],"followUpPrompt":"下一轮要大家回答的具体问题","finalConclusion":"若散会，写完整最终结论","reportToMainLeader":true,"reportSummary":"一句话汇报摘要"}\n` +
        "```",
    ].join("\n\n");

    let leaderRaw = "";
    try {
      leaderRaw = await invokeBotReadOnly(leaderBot, leaderPrompt, { mock, role: "leader", round });
    } catch (err) {
      leaderRaw = JSON.stringify({
        action: "conclude",
        consensus: speeches.filter((s) => !s.error).map((s) => `${s.botName}: ${s.text.slice(0, 120)}`).join("；"),
        finalConclusion: `组长裁决调用失败（${err.message}），已汇总组员现有意见散会。`,
        reportToMainLeader: Boolean(reportTargets.length),
        reportSummary: `小组会议第 ${round} 轮组长异常收尾，请主节点审阅纪要。`,
      });
    }

    lastDecision = parseLeaderDecision(leaderRaw, round, maxRounds);
    roundEntry.leaderDecision = lastDecision;
    persistMeeting(jsonFile, mdFile, record);

    if (lastDecision.action === "conclude" || round >= maxRounds) break;

    const picked = speakers.filter((s) => lastDecision.nextSpeakers.includes(s.id));
    activeSpeakers = picked.length ? picked : speakers;
  }

  record.status = "done";
  record.endedAt = new Date().toISOString();
  record.finalConclusion = lastDecision?.finalConclusion || lastDecision?.consensus || "会议已完成";
  record.reportToMainLeader = Boolean(lastDecision?.reportToMainLeader && reportTargets.length > 0);
  record.reportSummary = lastDecision?.reportSummary || record.finalConclusion.slice(0, 160);
  persistMeeting(jsonFile, mdFile, record);

  const firstLine = `小组「${group.name}」只读会议结束（共 ${record.rounds.length} 轮，会议ID ${meetingId}）：${record.finalConclusion.replace(/\s+/g, " ").slice(0, 160)}`;
  console.log(firstLine);
  console.log(`\n完整会议纪要已保存至：${mdFile}`);

  if (record.reportToMainLeader && reportTargets.length > 0) {
    const receipt = {
      events: [
        {
          id: `meeting-report-${meetingId}`,
          type: `report.to.${reportTargets[0]}`,
          subject,
          summary: record.reportSummary.slice(0, 200),
          detail: `${record.finalConclusion}\n\n完整会议纪要：${mdFile}`,
        },
      ],
    };
    console.log("\n```agent-autoloop");
    console.log(JSON.stringify(receipt));
    console.log("```");
  }
}

runMeeting().catch((err) => {
  console.error(`没跑成：只读小组会议执行失败（${err.message}）`);
  process.exit(1);
});

