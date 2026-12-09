/**
 * 本地监听端口冲突检测与残留进程清理模块（零外部依赖）。
 * 核心职责：
 * 1. 从 URL 或 listen 地址字符串解析目标端口号。
 * 2. 跨平台探测指定端口的 LISTENING 监听进程 PID（Windows 下基于 netstat -ano，精准过滤 TIME_WAIT/CLOSE_WAIT/ESTABLISHED 客户端连接与系统 PID）。
 * 3. 在启动中台或看板前校验端口可用性；若存在意外残留或冲突监听进程，自动终止并等待端口彻底释放后再继续启动。
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:net";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LISTEN_STATE_RE = /^(LISTENING|LISTEN|侦听)$/i;

/** 从 URL（如 http://127.0.0.1:3350）或 listen 字符串（如 127.0.0.1:3350）解析端口号。 */
export function parsePortFromUrlOrListen(value, fallbackPort) {
  const raw = String(value ?? "").trim();
  if (!raw) return fallbackPort;

  if (/^\d+$/.test(raw)) {
    const num = Number(raw);
    return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : fallbackPort;
  }

  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      if (u.port) {
        const num = Number(u.port);
        if (Number.isInteger(num) && num >= 1 && num <= 65535) return num;
      }
      return u.protocol === "https:" ? 443 : 80;
    } catch {
      return fallbackPort;
    }
  }

  const lastColon = raw.lastIndexOf(":");
  if (lastColon >= 0) {
    const portPart = raw.slice(lastColon + 1).replace(/\/.*$/, "").trim();
    const num = Number(portPart);
    if (Number.isInteger(num) && num >= 1 && num <= 65535) return num;
  }
  return fallbackPort;
}

/** 查询当前正在指定端口上处于 LISTENING 状态的进程 PID 列表（已去重并排除自身与系统进程）。 */
export function findListeningPids(port) {
  const targetPort = Number(port);
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) return [];

  const pids = new Set();
  const isSafeTargetPid = (pid) =>
    Number.isInteger(pid) && pid > 0 && pid !== 4 && pid !== process.pid && pid !== process.ppid;

  if (process.platform === "win32") {
    try {
      const out = execFileSync("netstat", ["-ano"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 5) continue;
        if (parts[0].toUpperCase() !== "TCP") continue;
        const localAddr = parts[1];
        const state = parts[3];
        const pid = Number(parts[4]);
        if (!LISTEN_STATE_RE.test(state)) continue;
        const colonIdx = localAddr.lastIndexOf(":");
        if (colonIdx < 0) continue;
        const localPort = Number(localAddr.slice(colonIdx + 1));
        if (localPort !== targetPort) continue;
        if (isSafeTargetPid(pid)) pids.add(pid);
      }
    } catch {
      return [];
    }
    return [...pids];
  }

  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${targetPort}`, "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
      timeout: 5000,
    });
    for (const line of out.split(/\r?\n/)) {
      const pid = Number(line.trim());
      if (isSafeTargetPid(pid)) pids.add(pid);
    }
  } catch {
    return [];
  }
  return [...pids];
}

/** 读取指定 PID 对应的进程可执行文件名，用于冲突日志提示。 */
export function describePid(pid) {
  const targetPid = Number(pid);
  if (!Number.isInteger(targetPid) || targetPid <= 0) return "unknown";

  if (process.platform === "win32") {
    try {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${targetPid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 3000,
      }).trim();
      const firstLine = out.split(/\r?\n/)[0]?.trim() || "";
      const match = /^"([^"]+)"\s*,/.exec(firstLine);
      if (match?.[1] && !/^INFO:/i.test(match[1])) {
        return match[1];
      }
    } catch {
      return "unknown";
    }
    return "unknown";
  }

  try {
    const out = execFileSync("ps", ["-p", String(targetPid), "-o", "comm="], {
      encoding: "utf8",
      timeout: 3000,
    }).trim();
    return out || "unknown";
  } catch {
    return "unknown";
  }
}

/** 通过临时绑定试听检测指定端口当前是否真正可被新进程监听。 */
export function isPortBindable(port, host = "127.0.0.1") {
  const targetPort = Number(port);
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const srv = createServer();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    srv.unref();
    srv.once("error", () => {
      try {
        srv.close();
      } catch {
        /* ignore close error */
      }
      done(false);
    });
    srv.listen({ port: targetPort, host, exclusive: true }, () => {
      srv.close(() => done(true));
    });
  });
}

function terminatePid(pid, force = false) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 5000,
    });
    return;
  }
  try {
    process.kill(pid, force ? "SIGKILL" : "SIGTERM");
  } catch {
    /* process may have already exited */
  }
}

/**
 * 检测并释放指定端口上的冲突/残留监听进程，直到端口可重新绑定或超时。
 */
export async function freePort(port, { timeoutMs = 5000, host = "127.0.0.1", label = "" } = {}) {
  const targetPort = Number(port);
  const tag = label ? `${label} ` : "";
  const initialPids = findListeningPids(targetPort);
  if (!initialPids.length && (await isPortBindable(targetPort, host))) {
    return { ok: true, freed: false, killed: [] };
  }

  const killed = [];
  const seen = new Set();
  for (const pid of initialPids) {
    seen.add(pid);
    const name = describePid(pid);
    killed.push({ pid, name });
    console.log(`[Port] 检测到${tag}端口 ${targetPort} 被占用，正在关闭旧进程 PID ${pid} (${name}) ...`);
    terminatePid(pid, false);
  }

  const deadline = Date.now() + Math.max(500, timeoutMs);
  let escalatedSigkill = false;
  while (Date.now() < deadline) {
    await sleep(200);
    const remaining = findListeningPids(targetPort);
    for (const pid of remaining) {
      if (!seen.has(pid)) {
        seen.add(pid);
        const name = describePid(pid);
        killed.push({ pid, name });
        console.log(`[Port] 检测到${tag}端口 ${targetPort} 仍有监听进程 PID ${pid} (${name})，继续清理...`);
        terminatePid(pid, true);
      }
    }
    if (!remaining.length && (await isPortBindable(targetPort, host))) {
      return { ok: true, freed: killed.length > 0, killed };
    }
    if (process.platform !== "win32" && !escalatedSigkill && deadline - Date.now() <= timeoutMs / 2) {
      escalatedSigkill = true;
      for (const pid of remaining) terminatePid(pid, true);
    }
  }

  const remainingPids = findListeningPids(targetPort);
  const detail = remainingPids.length
    ? `仍有监听进程无法结束：${remainingPids.map((p) => `PID ${p} (${describePid(p)})`).join("、")}（可能是管理员权限进程或安全软件保护）`
    : `端口 ${targetPort} 仍不可绑定（可能处于系统保留或未完全释放状态）`;
  return {
    ok: false,
    freed: false,
    killed,
    remainingPids,
    error: `释放${tag}端口 ${targetPort} 超时：${detail}`,
  };
}
