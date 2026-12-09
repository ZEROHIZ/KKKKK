/**
 * 多 CLI 引擎模型探测与模板生成模块。
 * 核心职责：
 * 1. 按 CLI 预设隔离探测可用模型与思考深度（ACP 引擎如 agy/gemini/opencode 走通用 ACP 握手并按命令分别缓存；claude/codex 读取本机配置及内置常用模型；dsh 从本机 DSH_HOME 只读读取已启用渠道与本地配置模型；command 明确支持手动填写）。
 * 2. 提供一键合并「主从多 Agent 协作团队」模板到 rules.json 的逻辑（保留已有规则，不覆盖）。
 * 3. 提供常用规则模板（每日早报、定时巡检）的安全合入。
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildProxyEnv } from "./bot-env-runner.mjs";
import { detectDshHome } from "./cli-discovery.mjs";
import { HOME, REPO_ROOT } from "./hub.mjs";

const CACHE_TTL_MS = 5 * 60 * 1000;
const acpCache = new Map();
const POWERSHELL = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function resolveSpawnArgv(argv) {
  if (process.platform !== "win32") return [argv[0], argv.slice(1)];
  let program = String(argv[0] || "");
  if (program && !/[\\/]/.test(program)) {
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

export async function probeAcpModels(
  commandArgv = ["agy", "acp"],
  { cwd, force = false, proxyMode = "inherit", proxyUrl = "" } = {},
) {
  const argv = Array.isArray(commandArgv) && commandArgv.length ? commandArgv.map(String) : ["agy", "acp"];
  const cacheKey = JSON.stringify({ argv, proxyMode: proxyMode || "inherit", proxyUrl: proxyUrl || "" });
  const hit = acpCache.get(cacheKey);
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { ok: true, cached: true, ...hit.data };
  }

  const workDir = cwd && existsSync(cwd) ? cwd : existsSync(join(HOME, "try")) ? join(HOME, "try") : REPO_ROOT;
  const [prog, args] = resolveSpawnArgv(argv);
  const childEnv = buildProxyEnv(process.env, proxyMode, proxyUrl);

  return await new Promise((resolveProbe) => {
    let child;
    try {
      child = spawn(prog, args, {
        cwd: workDir,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolveProbe({ ok: false, error: `启动 ${argv.join(" ")} 失败：${err.message}` });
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
      finish({ ok: false, error: `探测 ${argv.join(" ")} 超时（15 秒）${stderr ? `：${stderr.trim()}` : ""}` });
    }, 15000);

    const send = (obj) => {
      if (!child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
    };

    child.on("error", (err) => {
      finish({ ok: false, error: `无法运行 ${argv.join(" ")}：${err.message}` });
    });

    child.on("exit", (code) => {
      if (!settled) {
        finish({ ok: false, error: `${argv.join(" ")} 提前退出（码 ${code}）${stderr ? `：${stderr.trim()}` : ""}` });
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
          acpCache.set(cacheKey, { data: parsed, at: Date.now() });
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

export async function probeAgyModels({ cwd, force = false } = {}) {
  return await probeAcpModels(["agy", "acp"], { cwd, force });
}

function dedupeModelOptions(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item?.value || seen.has(item.value)) continue;
    seen.add(item.value);
    out.push(item);
  }
  return out;
}

function readClaudeLocalModel() {
  const file = join(homedir(), ".claude", "settings.json");
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return typeof raw?.model === "string" && raw.model.trim() ? raw.model.trim() : null;
  } catch {
    return null;
  }
}

function readCodexLocalDefaults() {
  const file = join(homedir(), ".codex", "config.toml");
  if (!existsSync(file)) return { model: null, effort: null };
  try {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    let model = null;
    let effort = null;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("[")) break;
      const mMatch = /^model\s*=\s*["']([^"']+)["']/.exec(trimmed);
      if (mMatch) model = mMatch[1].trim();
      const eMatch = /^model_reasoning_effort\s*=\s*["']([^"']+)["']/.exec(trimmed);
      if (eMatch) effort = eMatch[1].trim();
    }
    return { model, effort };
  } catch {
    return { model: null, effort: null };
  }
}

const ACP_DEFAULT_COMMANDS = {
  agy: ["agy", "acp"],
  gemini: ["gemini", "--acp"],
  opencode: ["opencode", "acp"],
};

const DSH_PROVIDER_ARRAYS = {
  trae: "TRAE_FALLBACK_MODELS",
  minimax: "MINIMAX_FALLBACK_MODELS",
  qodercn: "QODER_CN_FALLBACK_MODELS",
  qoder: "QODER_FALLBACK_MODELS",
  opencode: "OPENCODE_FALLBACK_MODELS",
  cline: "CLINE_FALLBACK_MODELS",
  loomy: "LOOMY_FALLBACK_MODELS",
  raccoon: "RACCOON_FALLBACK_MODELS",
  zcode: "ZCODE_FALLBACK_MODELS",
  gemini: "GEMINI_FALLBACK_MODELS",
};

function stripYamlScalar(raw) {
  const noComment = String(raw || "").replace(/\s+#.*$/, "").trim();
  if ((noComment.startsWith('"') && noComment.endsWith('"')) || (noComment.startsWith("'") && noComment.endsWith("'"))) {
    return noComment.slice(1, -1).trim();
  }
  return noComment;
}

/** 仅提取 cordis.patch.yml 中 agent-default-model 的默认模型信息，绝不读取任何凭据或密钥。 */
function readCordisDefaultModel(yamlPath) {
  if (!existsSync(yamlPath)) return null;
  try {
    const lines = readFileSync(yamlPath, "utf8").split(/\r?\n/);
    let inBlock = false;
    const out = { provider: "", model: "", effort: "" };
    for (const line of lines) {
      if (!inBlock) {
        if (/^-\s+id:\s*["']?agent-default-model["']?\s*(?:#.*)?$/.test(line.trim())) {
          inBlock = true;
        }
        continue;
      }
      if (/^-\s+/.test(line)) break;
      const pMatch = /^\s*provider:\s*(.+)$/.exec(line);
      if (pMatch) out.provider = stripYamlScalar(pMatch[1]);
      const mMatch = /^\s*model:\s*(.+)$/.exec(line);
      if (mMatch) out.model = stripYamlScalar(mMatch[1]);
      const eMatch = /^\s*reasoningEffort:\s*(.+)$/.exec(line);
      if (eMatch) out.effort = stripYamlScalar(eMatch[1]);
    }
    if (!out.model) return null;
    const value = out.provider ? `${out.provider}/${out.model}` : out.model;
    return { ...out, value };
  } catch {
    return null;
  }
}

function decodeJsQuotedLiteral(quote, rawInner) {
  if (quote === '"') {
    try {
      const normalized = rawInner.replace(/\\x([0-9a-fA-F]{2})/g, "\\u00$1");
      return JSON.parse(`"${normalized}"`);
    } catch {
      return rawInner;
    }
  }
  return rawInner;
}

function stripJsCommentsPreserveStrings(src) {
  let out = "";
  let inQuote = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inQuote) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += next;
        i++;
      } else if (ch === inQuote) {
        inQuote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** 纯静态只读解析 pack.js 中各 *_FALLBACK_MODELS 数组，支持对象条目与元组条目。 */
function extractPackModels(packSource, varName) {
  const marker = `var ${varName}`;
  const startVar = packSource.indexOf(marker);
  if (startVar < 0) return [];
  const openIdx = packSource.indexOf("[", startVar + marker.length);
  if (openIdx < 0) return [];

  let depth = 0;
  let inQuote = "";
  let endIdx = -1;
  for (let i = openIdx; i < packSource.length; i++) {
    const ch = packSource[i];
    const next = packSource[i + 1];
    if (inQuote) {
      if (ch === "\\" && i + 1 < packSource.length) {
        i++;
      } else if (ch === inQuote) {
        inQuote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < packSource.length && packSource[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < packSource.length && !(packSource[i] === "*" && packSource[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  if (endIdx < 0) return [];

  const body = stripJsCommentsPreserveStrings(packSource.slice(openIdx + 1, endIdx));
  const results = [];

  // 提取顶层对象字面量 { ... } 或元组字面量 [ ... ]
  let bDepth = 0;
  let cDepth = 0;
  let q = "";
  let itemStart = -1;
  let itemKind = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (q) {
      if (ch === "\\" && i + 1 < body.length) i++;
      else if (ch === q) q = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      q = ch;
      continue;
    }
    if (ch === "{") {
      if (bDepth === 0 && cDepth === 0) {
        itemStart = i;
        itemKind = "obj";
      }
      bDepth++;
    } else if (ch === "}") {
      bDepth--;
      if (bDepth === 0 && cDepth === 0 && itemKind === "obj" && itemStart >= 0) {
        const block = body.slice(itemStart, i + 1);
        itemStart = -1;
        itemKind = "";
        if (/\bisHidden\s*:\s*true\b/.test(block)) continue;
        const idM = /\bid\s*:\s*(["'])((?:\\.|(?!\1).)*)\1/.exec(block);
        if (!idM) continue;
        const id = decodeJsQuotedLiteral(idM[1], idM[2]).trim();
        if (!id) continue;
        const nameM = /\bname\s*:\s*(["'])((?:\\.|(?!\1).)*)\1/.exec(block);
        const name = nameM ? decodeJsQuotedLiteral(nameM[1], nameM[2]).trim() : id;
        results.push({ id, name: name || id });
      }
    } else if (ch === "[") {
      if (bDepth === 0 && cDepth === 0) {
        itemStart = i;
        itemKind = "arr";
      }
      cDepth++;
    } else if (ch === "]") {
      cDepth--;
      if (bDepth === 0 && cDepth === 0 && itemKind === "arr" && itemStart >= 0) {
        const block = body.slice(itemStart, i + 1);
        itemStart = -1;
        itemKind = "";
        const strMatches = [...block.matchAll(/(["'])((?:\\.|(?!\1).)*)\1/g)];
        if (strMatches.length) {
          const id = decodeJsQuotedLiteral(strMatches[0][1], strMatches[0][2]).trim();
          const name = strMatches[1] ? decodeJsQuotedLiteral(strMatches[1][1], strMatches[1][2]).trim() : id;
          if (id) results.push({ id, name: name || id });
        }
      }
    }
  }
  return results;
}

/** 从用户本机 DSH_HOME 只读扫描当前默认配置与可用模型列表（绝不触碰任何令牌或密钥字段）。 */
function readDshHarnessModels() {
  const dshHome = detectDshHome();
  if (!dshHome) {
    return { dshHome: null, currentModel: null, currentEffort: null, models: [] };
  }

  const headlessDefault = readCordisDefaultModel(join(dshHome, "profiles", "headless", "cordis.patch.yml"));
  const desktopDefault = readCordisDefaultModel(join(dshHome, "profiles", "desktop", "cordis.patch.yml"));

  // 仅读取已启用账号的 provider 名称和 disabledModels 列表，不读取 credentials / token
  const enabledProviders = [];
  const disabledByProvider = new Map();
  const statePath = join(dshHome, "channel-pack", "state.json");
  if (existsSync(statePath)) {
    try {
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      if (Array.isArray(state?.accounts)) {
        for (const acc of state.accounts) {
          if (acc && acc.enabled !== false && typeof acc.provider === "string") {
            const pv = acc.provider.trim().toLowerCase();
            if (pv && !enabledProviders.includes(pv)) enabledProviders.push(pv);
          }
        }
      }
      if (state?.disabledModels && typeof state.disabledModels === "object") {
        for (const [k, v] of Object.entries(state.disabledModels)) {
          if (Array.isArray(v)) {
            disabledByProvider.set(k.toLowerCase(), new Set(v.map((x) => String(x || "").trim())));
          }
        }
      }
    } catch {
      /* ignore state parse errors */
    }
  }

  const packCandidates = [
    join(dshHome, "profiles", "headless", "node_modules", "dsh-our-free-model", "vendor", "channel-pack", "pack.js"),
    join(dshHome, "profiles", "desktop", "node_modules", "dsh-our-free-model", "vendor", "channel-pack", "pack.js"),
  ];
  const packFile = packCandidates.find((p) => existsSync(p)) || null;
  const packModels = [];
  if (packFile && enabledProviders.length) {
    try {
      const packSource = readFileSync(packFile, "utf8");
      for (const pv of enabledProviders) {
        const varName = DSH_PROVIDER_ARRAYS[pv];
        if (!varName) continue;
        const disabledSet = disabledByProvider.get(pv) || new Set();
        const rows = extractPackModels(packSource, varName);
        for (const row of rows) {
          if (disabledSet.has(row.id)) continue;
          packModels.push({
            value: `${pv}/${row.id}`,
            name: `[${pv}] ${row.name}`,
          });
        }
      }
    } catch {
      /* ignore pack parse errors */
    }
  }

  const catalogModels = [];
  const catalogPath = join(dshHome, "our-free-model", "catalog.json");
  if (existsSync(catalogPath)) {
    try {
      const cat = JSON.parse(readFileSync(catalogPath, "utf8"));
      const entries = Array.isArray(cat?.entries) ? cat.entries : [];
      for (const entry of entries) {
        const id = typeof entry === "string" ? entry.trim() : typeof entry?.id === "string" ? entry.id.trim() : "";
        if (id) {
          catalogModels.push({ value: `our-free-model/${id}`, name: `[our-free-model] ${id}` });
        }
      }
    } catch {
      /* ignore catalog parse errors */
    }
  }

  const defaultsTop = [];
  if (headlessDefault) {
    defaultsTop.push({
      value: headlessDefault.value,
      name: `[${headlessDefault.provider || "dsh"}] ${headlessDefault.model}（headless 默认）`,
    });
  }
  if (desktopDefault) {
    defaultsTop.push({
      value: desktopDefault.value,
      name: `[${desktopDefault.provider || "dsh"}] ${desktopDefault.model}（桌面默认）`,
    });
  }

  return {
    dshHome,
    currentModel: headlessDefault?.value || desktopDefault?.value || null,
    currentEffort: headlessDefault?.effort || desktopDefault?.effort || null,
    models: dedupeModelOptions([...defaultsTop, ...packModels, ...catalogModels]),
  };
}

export async function probeCliModels({ preset = "agy", command, cwd, force = false, proxyMode = "inherit", proxyUrl = "" } = {}) {
  const p = String(preset || "agy").trim().toLowerCase();

  if (p === "dsh") {
    const info = readDshHarnessModels();
    const efforts = [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ];
    return {
      ok: true,
      preset: "dsh",
      supported: true,
      supportsEffort: true,
      dshHome: info.dshHome,
      currentModel: info.currentModel,
      currentEffort: info.currentEffort,
      models: info.models,
      efforts,
      note: info.dshHome
        ? `已从 ${info.dshHome} 读取到 ${info.models.length} 个 DSH 可用模型；选定后将为该 Bot 生成 --patch 覆盖脚本，留空则沿用 profiles/headless 默认模型，也支持手填 provider/model。`
        : "未检测到本机 DSH_HOME 目录，可留空沿用默认配置或手填 provider/model。",
    };
  }

  if (p === "claude") {
    const currentModel = readClaudeLocalModel();
    const models = dedupeModelOptions([
      ...(currentModel ? [{ value: currentModel, name: `${currentModel}（本机默认）` }] : []),
      { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
      { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      { value: "opus", name: "Opus 别名 (opus)" },
      { value: "sonnet", name: "Sonnet 别名 (sonnet)" },
      { value: "haiku", name: "Haiku 别名 (haiku)" },
    ]);
    return {
      ok: true,
      preset: "claude",
      supported: true,
      supportsEffort: true,
      currentModel,
      models,
      efforts: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
      note: "留空则沿用 ~/.claude/settings.json 默认配置；也可手填任意 Claude 模型 ID。",
    };
  }

  if (p === "codex") {
    const { model: currentModel, effort: currentEffort } = readCodexLocalDefaults();
    const models = dedupeModelOptions([
      ...(currentModel ? [{ value: currentModel, name: `${currentModel}（本机默认）` }] : []),
      { value: "gpt-5.4", name: "GPT-5.4" },
      { value: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
      { value: "gpt-5.2-codex", name: "GPT-5.2 Codex" },
      { value: "o3", name: "o3" },
      { value: "o4-mini", name: "o4-mini" },
    ]);
    return {
      ok: true,
      preset: "codex",
      supported: true,
      supportsEffort: true,
      currentModel,
      currentEffort,
      models,
      efforts: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High" },
      ],
      note: "留空则沿用 ~/.codex/config.toml 默认配置；也可手填任意 Codex 模型 ID。",
    };
  }

  if (p === "command") {
    return {
      ok: true,
      preset: "command",
      supported: true,
      supportsEffort: true,
      models: [],
      efforts: [],
      note: "自定义命令仅在命令行包含 {model} / {effort} 占位符时生效，可按需手动输入。",
    };
  }

  // ACP 类预设（agy / gemini / opencode）
  const cmd =
    Array.isArray(command) && command.length
      ? command
      : ACP_DEFAULT_COMMANDS[p] || ["agy", "acp"];
  const acpRes = await probeAcpModels(cmd, { cwd, force, proxyMode, proxyUrl });
  if (!acpRes.ok) {
    return {
      ok: false,
      preset: p,
      supported: true,
      supportsEffort: true,
      models: [],
      efforts: [],
      error: acpRes.error,
      note: `未能从 ${cmd.join(" ")} 拉取模型列表（${acpRes.error}），可留空使用默认配置或手动填写。`,
    };
  }
  const hasModels = Array.isArray(acpRes.models) && acpRes.models.length > 0;
  return {
    ...acpRes,
    preset: p,
    supported: true,
    supportsEffort: true,
    note: hasModels
      ? `已从 ${cmd.join(" ")} 探测到 ${acpRes.models.length} 个模型${acpRes.tier ? `（${acpRes.tier}）` : ""}。`
      : `该 ACP CLI (${cmd.join(" ")}) 未上报可选模型列表，可留空使用其默认配置或手动输入。`,
  };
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

