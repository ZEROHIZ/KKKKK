/**
 * Antigravity ACP 模型探测与模板生成模块。
 * 核心职责：
 * 1. 通过 `agy acp` 协议握手探测当前账号可用的模型列表（model）和思考深度（thought_level），带 5 分钟缓存。
 * 2. 提供一键合并「主从多 Agent 协作团队」模板到 rules.json 的逻辑（保留已有规则，不覆盖）。
 * 3. 提供常用规则模板（每日早报、定时巡检）的安全合入。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HOME, REPO_ROOT } from "./hub.mjs";

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedProbe = null;
let cachedAt = 0;

function extractProbeResult(result) {
  const configOptions = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const findOptions = (category) => {
    const opt = configOptions.find((item) => item?.category === category && Array.isArray(item.options));
    if (!opt) return { current: null, options: [] };
    const flat = opt.options.flatMap((entry) => (Array.isArray(entry?.options) ? entry.options : [entry]));
    return {
      current: opt.currentValue || null,
      options: flat
        .filter((item) => typeof item?.value === "string")
        .map((item) => ({ value: item.value, name: item.name || item.value })),
    };
  };

  const modelOpt = findOptions("model");
  const effortOpt = findOptions("thought_level");
  const rawAvailable = Array.isArray(result?.models?.availableModels) ? result.models.availableModels : [];
  const availableModels = rawAvailable
    .filter((m) => typeof m?.modelId === "string")
    .map((m) => ({ modelId: m.modelId, name: m.name || m.modelId }));

  return {
    models: modelOpt.options,
    currentModel: modelOpt.current || result?.models?.currentModelId || null,
    efforts: effortOpt.options,
    currentEffort: effortOpt.current || null,
    availableModels,
    tier: result?._meta?.antigravity?.tier?.name || null,
  };
}

export async function probeAgyModels({ cwd, force = false } = {}) {
  if (!force && cachedProbe && Date.now() - cachedAt < CACHE_TTL_MS) {
    return { ok: true, cached: true, ...cachedProbe };
  }

  const workDir = cwd && existsSync(cwd) ? cwd : existsSync(join(HOME, "try")) ? join(HOME, "try") : REPO_ROOT;

  return await new Promise((resolveProbe) => {
    let child;
    try {
      child = spawn("agy", ["acp"], {
        cwd: workDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolveProbe({ ok: false, error: `启动 agy acp 失败：${err.message}` });
      return;
    }

    let settled = false;
    let buf = "";
    let stderr = "";
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolveProbe(payload);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: `探测 agy acp 超时（15 秒）${stderr ? `：${stderr.trim()}` : ""}` });
    }, 15000);

    const send = (obj) => {
      if (!child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
    };

    child.on("error", (err) => {
      finish({ ok: false, error: `无法运行 agy acp：${err.message}` });
    });

    child.on("exit", (code) => {
      if (!settled) {
        finish({ ok: false, error: `agy acp 提前退出（码 ${code}）${stderr ? `：${stderr.trim()}` : ""}` });
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            finish({ ok: false, error: `ACP initialize 失败：${msg.error.message}` });
            return;
          }
          send({ id: 2, method: "session/new", params: { cwd: workDir, mcpServers: [] } });
        } else if (msg.id === 2) {
          if (msg.error) {
            finish({ ok: false, error: `ACP session/new 失败：${msg.error.message}` });
            return;
          }
          const parsed = extractProbeResult(msg.result);
          cachedProbe = parsed;
          cachedAt = Date.now();
          finish({ ok: true, cached: false, ...parsed });
          return;
        }
      }
    });

    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "autoloop-dashboard", version: "1.0" },
      },
    });
  });
}

function buildAgyAgent(name, worker, model, effort, maxActive) {
  const agent = {
    name,
    worker,
    use: "acp",
    command: ["agy", "acp"],
    maxActive,
  };
  if (model) agent.model = model;
  if (effort) agent.effort = effort;
  return agent;
}

function upsertRule(rulesList, ruleObj) {
  const idx = rulesList.findIndex((r) => r.name === ruleObj.name);
  if (idx >= 0) rulesList[idx] = ruleObj;
  else rulesList.push(ruleObj);
}

export function mergeTeamTemplate(
  rulesObj,
  { worker, cwd, leaderModel, leaderEffort, workerModel, workerEffort },
) {
  const next = structuredClone(rulesObj || {});
  const workDir = String(cwd || "").trim() || join(HOME, "try");

  next.sources = {
    local: { name: "本机" },
    ...(next.sources || {}),
    team: { name: "团队协作" },
  };
  next.agents = {
    ...(next.agents || {}),
    "team-leader": buildAgyAgent("主 Agent（统筹派活）", worker, leaderModel, leaderEffort, 1),
    "team-coder": buildAgyAgent("开发 Agent（编码实现）", worker, workerModel, workerEffort, 2),
    "team-researcher": buildAgyAgent("调研 Agent（检索文档）", worker, workerModel, workerEffort, 2),
  };
  next.channels = next.channels || {};
  next.rules = Array.isArray(next.rules) ? next.rules : [];

  upsertRule(next.rules, {
    name: "团队总控-派活",
    when: { source: "local", types: ["team.mission"] },
    to: "team-leader",
    cwd: workDir,
    emits: { source: "team", types: ["task.*"] },
    tell: "always",
    prompt:
      "你是团队主 Agent。先读资料文件（context）里的任务说明（summary 与 detail）并检查当前目录现状。" +
      "把任务拆解为子任务，在回执的 events 里派发给子 Agent：需要写代码或改文件的发 type='task.code'，需要调研查资料写方案的发 type='task.research'；" +
      "每条子事件都写上相同的 subject（沿用本次事件的 subject），并在 detail 里写清要求与验收标准。" +
      "如果任务本身很小可以由你直接完成，或派发后需要等待子 Agent 回报，请在结论里简要说明。若涉及高风险或必须用户确认的决定，发 ask 卡片。",
  });

  upsertRule(next.rules, {
    name: "团队开发-执行",
    when: { source: "team", types: ["task.code"] },
    to: "team-coder",
    cwd: workDir,
    parallel: 2,
    emits: { source: "team", types: ["report.done"] },
    prompt:
      "你是团队开发 Agent。读取资料文件（context）中主 Agent 派发给你的 task.code 详情，在当前工作目录完成编码、修改与验证。" +
      "完成后在回执的 events 里发一条 type='report.done' 的事件（保留原 subject，summary 写清改动与验证结果，detail 写关键文件路径与输出），向主 Agent 汇报。",
  });

  upsertRule(next.rules, {
    name: "团队调研-执行",
    when: { source: "team", types: ["task.research"] },
    to: "team-researcher",
    cwd: workDir,
    parallel: 2,
    emits: { source: "team", types: ["report.done"] },
    prompt:
      "你是团队调研 Agent。读取资料文件（context）中主 Agent 派发给你的 task.research 详情，完成资料检索、代码阅读或方案撰写。" +
      "完成后在回执的 events 里发一条 type='report.done' 的事件（保留原 subject，summary 写清调研结论，detail 写详细依据），向主 Agent 汇报。",
  });

  upsertRule(next.rules, {
    name: "团队总控-汇总",
    when: { source: "team", types: ["report.done"] },
    to: "team-leader",
    cwd: workDir,
    resume: true,
    tell: "always",
    prompt:
      "你是团队主 Agent。读取资料文件（context）中子 Agent 发回的 report.done 汇报，核对各自完成的产出与验证情况。" +
      "如果还有缺漏或冲突需要继续处理，可在结论中说明并按需发 ask 卡片让用户拍板；如果全部子任务已满足目标，在第一行给出完整汇总结论通知用户。",
  });

  return next;
}

export function mergePresetRule(rulesObj, { preset, agentId, cwd }) {
  const next = structuredClone(rulesObj || {});
  const workDir = String(cwd || "").trim() || join(HOME, "try");
  next.sources = { local: { name: "本机" }, ...(next.sources || {}) };
  next.rules = Array.isArray(next.rules) ? next.rules : [];

  const targetAgent = agentId && next.agents?.[agentId] ? agentId : Object.keys(next.agents || {})[0];
  if (!targetAgent) throw new Error("请先至少创建一个 Agent，再导入规则模板");

  if (preset === "morning-brief") {
    upsertRule(next.rules, {
      name: "每日早报",
      when: { cron: "0 9 * * *" },
      to: targetAgent,
      cwd: workDir,
      tell: "always",
      prompt: "检查当前目录下的近期变更、待办事项或文档，整理一份简洁的今日工作早报并输出总结。",
    });
  } else if (preset === "health-watch") {
    upsertRule(next.rules, {
      name: "定时巡检",
      when: { cron: "0 */4 * * *" },
      to: targetAgent,
      cwd: workDir,
      tell: "needed",
      prompt: "对当前目录或指定服务执行常规健康巡检；一切正常则结束且不打扰，发现异常时发出卡片通知或请用户决定如何处理。",
    });
  } else {
    throw new Error(`未知模板类型：${preset}`);
  }
  return next;
}

