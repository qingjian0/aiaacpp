// ============================================================
// AACP Core - MCP Process Manager (MVP)
//
// 职责:
//   - 启动/停止 MCP 子进程 (child_process.spawn)
//   - 健康检查 (进程存活 + 最近 5 分钟有 stdout)
//   - 崩溃自动重启 (带指数退避 + 速率限制)
//
// 设计决策:
//   - 不实现完整 MCP JSON-RPC 协议 (那是一个相当大的 spec)
//   - MVP 只保证"子进程能被可靠管理"
//   - 真正的 tool call 留给 Application 自己去做 (Claude Code 内置了完整 MCP)
//
// 为什么这样做:
//   - MCP 子进程管理是 AACP 的"基础设施"部分，不是"协议"部分
//   - 完整 MCP JSON-RPC 已在 Claude Code 内原生支持
//   - AACP 只需要负责: 守护进程 + 健康监控 + 崩溃恢复
// ============================================================

import * as child_process from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { getResource, listResources } from "./resource-repo";
import { emitMcpStarted, emitMcpStopped, emitMcpCrashed } from "./event-bus";
import type { MCPSpec, Resource } from "./types";

interface ManagedProcess {
  resourceId: string;
  spec: MCPSpec;
  process: child_process.ChildProcess | null;
  status: "running" | "stopped" | "crashed" | "starting";
  startedAt: number;
  lastHeartbeatAt: number;
  crashCount: number;
  crashTimestamps: number[];
  stdoutLastLine: string;
  stderrLastLine: string;
  exitCode: number | null;
  restartTimer: NodeJS.Timeout | null;
  /** MCP capabilities cache (tools, resources, prompts) */
  capabilities: MCPCapabilities | null;
  capabilitiesCachedAt: number; // 0 = 未缓存
}

interface MCPCapabilities {
  tools: string[];      // ["read_file", "write_file", ...]
  resources: string[];  // 资源类型列表
  prompts: string[];    // prompt 模板列表
}

const CAPABILITIES_TTL_MS = 5 * 60 * 1000; // 5 分钟缓存

const managed = new Map<string, ManagedProcess>();
const MAX_RESTARTS_PER_10MIN = 5;
const HEALTH_CHECK_TIMEOUT_MS = 5000;

// ------------------------- Public API -------------------------

/** 启动一个已注册的 MCP resource */
export function startMcp(resourceId: string): { success: boolean; message: string } {
  const resource = getResource(resourceId);
  if (!resource) return { success: false, message: `MCP Resource ${resourceId} 不存在` };
  if (resource.kind !== "mcp") return { success: false, message: `Resource ${resourceId} 不是 MCP` };

  let spec: MCPSpec;
  try {
    spec = JSON.parse(resource.spec);
  } catch {
    return { success: false, message: "MCP spec JSON 解析失败" };
  }

  // 如果已在运行，先停掉
  if (managed.has(resourceId)) {
    stopMcp(resourceId);
  }

  return spawnMcp(resourceId, spec);
}

/** 停止一个 MCP 子进程 */
export function stopMcp(resourceId: string): { success: boolean; message: string } {
  const m = managed.get(resourceId);
  if (!m) return { success: false, message: `MCP ${resourceId} 未运行` };

  if (m.restartTimer) {
    clearTimeout(m.restartTimer);
    m.restartTimer = null;
  }

  if (m.process && m.process.pid) {
    try {
      // 先尝试优雅关闭
      m.process.kill("SIGTERM");
      // 给 2 秒时间，还没死就 SIGKILL
      setTimeout(() => {
        if (m.process && m.process.exitCode === null) {
          try { m.process.kill("SIGKILL"); } catch {}
        }
      }, 2000);
    } catch {}
  }

  m.status = "stopped";
  managed.delete(resourceId);
  emitMcpStopped(resourceId);
  return { success: true, message: `MCP ${resourceId} 已停止` };
}

/** 停止所有 MCP */
export function stopAllMcps(): void {
  for (const id of [...managed.keys()]) stopMcp(id);
}

/** 对单个 MCP 做健康检查 */
export function healthCheckMcp(resourceId: string): {
  resourceId: string;
  status: "healthy" | "unhealthy" | "unknown";
  uptimeMs: number;
  lastHeartbeatMsAgo: number;
  crashCount10min: number;
  exitCode: number | null;
  detail: string;
} {
  const m = managed.get(resourceId);
  if (!m) {
    return {
      resourceId,
      status: "unknown",
      uptimeMs: 0,
      lastHeartbeatMsAgo: 0,
      crashCount10min: 0,
      exitCode: null,
      detail: "进程未启动",
    };
  }

  const alive = m.process && !m.process.killed && m.process.exitCode === null;
  const now = Date.now();
  const lastHBAgo = now - m.lastHeartbeatAt;

  // healthy = 存活 + 最近 5 分钟有 heartbeat
  // unhealthy = 已死亡 or 超过 5 分钟无心跳
  let status: "healthy" | "unhealthy";
  if (alive && lastHBAgo < 5 * 60 * 1000) {
    status = "healthy";
  } else {
    status = "unhealthy";
  }

  return {
    resourceId,
    status,
    uptimeMs: alive ? now - m.startedAt : 0,
    lastHeartbeatMsAgo: lastHBAgo,
    crashCount10min: m.crashCount,
    exitCode: m.exitCode,
    detail: alive
      ? `pid=${m.process?.pid}, stdout="${m.stdoutLastLine.slice(0, 60)}"`
      : `exited with code ${m.exitCode}, stderr="${m.stderrLastLine.slice(0, 100)}"`,
  };
}

/** 批量健康检查 */
export function listMcpStatus(): ReturnType<typeof healthCheckMcp>[] {
  const results: ReturnType<typeof healthCheckMcp>[] = [];
  for (const id of managed.keys()) {
    results.push(healthCheckMcp(id));
  }
  return results;
}

/** 对一个健康的 MCP 发送任意 JSON（简化版 JSON-RPC，MVP 用） */
export function sendToMcp(resourceId: string, data: Record<string, unknown>): {
  success: boolean;
  message: string;
} {
  const m = managed.get(resourceId);
  if (!m || !m.process || !m.process.stdin || !m.process.stdin.writable) {
    return { success: false, message: `MCP ${resourceId} 未运行或不可写` };
  }
  try {
    m.process.stdin.write(JSON.stringify(data) + "\n");
    return { success: true, message: "已发送" };
  } catch (e) {
    return { success: false, message: e instanceof Error ? e.message : String(e) };
  }
}

// ------------------------- Capability Discovery (P6b) -------------------------

/**
 * 发送 JSON-RPC 请求到 MCP 子进程，并等待响应
 */
function jsonRpcCall(m: ManagedProcess, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!m.process || !m.process.stdin || !m.process.stdout) {
      reject(new Error("MCP process not ready"));
      return;
    }

    const id = Date.now() + Math.random();
    const request = { jsonrpc: "2.0", id, method, params };

    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        reject(new Error(`JSON-RPC ${method} timeout (3s)`));
      }
    }, 3000);

    const handleData = (chunk: Buffer) => {
      const lines = chunk.toString().split("\n").filter((l: string) => l.trim());
      for (const line of lines) {
        try {
          const resp = JSON.parse(line) as any;
          if (resp.id === id) {
            resolved = true;
            clearTimeout(timeout);
            m.process!.stdout!.off("data", handleData);
            if (resp.error) reject(new Error(resp.error.message || JSON.stringify(resp.error)));
            else resolve(resp.result);
          }
        } catch {}
      }
    };

    m.process.stdin.write(JSON.stringify(request) + "\n");
    m.process.stdout.on("data", handleData);
  });
}

/**
 * 自动发现 MCP 工具能力（MCP 启动后 300ms 执行）
 */
async function discoverCapabilities(resourceId: string, m: ManagedProcess): Promise<void> {
  if (!m.process || !m.process.stdin) return;

  try {
    // 优先用 spec 中定义的静态 capabilities
    const spec = m.spec as any;
    if (spec?.tools?.length > 0 || spec?.resources?.length > 0 || spec?.prompts?.length > 0) {
      m.capabilities = {
        tools: spec.tools || [],
        resources: spec.resources || [],
        prompts: spec.prompts || [],
      };
      m.capabilitiesCachedAt = Date.now();
      return;
    }

    // 动态发现：发送 JSON-RPC tools/list 请求
    const result = await jsonRpcCall(m, "tools/list", {});
    const resultObj = result as any;
    const tools: string[] = [];
    if (resultObj?.tools && Array.isArray(resultObj.tools)) {
      for (const t of resultObj.tools) {
        tools.push(typeof t === "string" ? t : t.name);
      }
    }
    m.capabilities = { tools, resources: [], prompts: [] };
    m.capabilitiesCachedAt = Date.now();
  } catch (e) {
    // 动态发现失败 → 标记为空（不阻塞主流程）
    m.capabilities = { tools: [], resources: [], prompts: [] };
    m.capabilitiesCachedAt = Date.now();
  }
}

/**
 * 获取 MCP 工具能力（缓存 5 分钟）
 */
export function getMcpCapabilities(resourceId: string): {
  resourceId: string;
  tools: string[];
  resources: string[];
  prompts: string[];
  cached: boolean;
  ageMs: number;
} | null {
  const m = managed.get(resourceId);
  if (!m) return null;
  const now = Date.now();
  const age = m.capabilitiesCachedAt > 0 ? now - m.capabilitiesCachedAt : Infinity;
  if (!m.capabilities || age > CAPABILITIES_TTL_MS) {
    // TTL 过期且进程还在运行 → 重新发现
    if (m.status === "running" && m.process) {
      discoverCapabilities(resourceId, m).catch(() => {});
    }
    return {
      resourceId,
      tools: m.capabilities?.tools || [],
      resources: m.capabilities?.resources || [],
      prompts: m.capabilities?.prompts || [],
      cached: false,
      ageMs: age,
    };
  }
  return {
    resourceId,
    tools: m.capabilities?.tools || [],
    resources: m.capabilities?.resources || [],
    prompts: m.capabilities?.prompts || [],
    cached: true,
    ageMs: age,
  };
}

// ------------------------- Internal -------------------------

function spawnMcp(resourceId: string, spec: MCPSpec): { success: boolean; message: string } {
  if (!spec.command) return { success: false, message: "MCP spec 缺少 command 字段" };

  const entry: ManagedProcess = {
    resourceId,
    spec,
    process: null,
    status: "starting",
    startedAt: Date.now(),
    lastHeartbeatAt: Date.now(),
    crashCount: 0,
    crashTimestamps: [],
    stdoutLastLine: "",
    stderrLastLine: "",
    exitCode: null,
    restartTimer: null,
    capabilities: null,
    capabilitiesCachedAt: 0,
  };
  managed.set(resourceId, entry);

  try {
    const env = { ...process.env, ...(spec.env || {}) };

    // command 可能包含空格（如 "npx mcp-grep"），在 unix 下应该解析成 args
    const { cmd, args } = parseCommand(spec.command, spec.args || []);

    // 在 stdio 模式下，子进程 stdin/stdout 是 JSON-RPC 通道
    const child = child_process.spawn(cmd, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32",
    });

    entry.process = child;
    entry.status = "running";
    emitMcpStarted(resourceId);

    // P6b: Capability Discovery（MCP 启动后自动发现 tools/resources）
    setTimeout(() => discoverCapabilities(resourceId, entry), 300);

    child.stdout?.on("data", (chunk) => {
      const str = chunk.toString();
      const lines = str.split("\n").filter((l: string) => l.trim());
      if (lines.length > 0) entry.stdoutLastLine = lines[lines.length - 1];
      entry.lastHeartbeatAt = Date.now();
    });

    child.stderr?.on("data", (chunk) => {
      const str = chunk.toString();
      const lines = str.split("\n").filter((l: string) => l.trim());
      if (lines.length > 0) entry.stderrLastLine = lines[lines.length - 1];
      // stderr 也算 heartbeat（MCP 经常在 stderr 打日志）
      entry.lastHeartbeatAt = Date.now();
    });

    child.on("error", (err) => {
      entry.stderrLastLine = `spawn error: ${err.message}`;
      entry.status = "crashed";
      emitMcpCrashed(resourceId, null, `spawn error: ${err.message}`);
      scheduleRestart(resourceId, entry);
    });

    child.on("exit", (code, signal) => {
      entry.exitCode = code;
      entry.status = "crashed";
      emitMcpCrashed(resourceId, code, signal ? `signal ${signal}` : `exit code ${code}`);
      scheduleRestart(resourceId, entry, signal ? `signal ${signal}` : `exit code ${code}`);
    });

    return { success: true, message: `pid=${child.pid}` };
  } catch (e) {
    entry.status = "crashed";
    return { success: false, message: e instanceof Error ? e.message : String(e) };
  }
}

function scheduleRestart(resourceId: string, entry: ManagedProcess, reason?: string): void {
  const now = Date.now();
  // 清理超过 10 分钟的旧崩溃记录
  entry.crashTimestamps = entry.crashTimestamps.filter((t) => now - t < 10 * 60 * 1000);
  entry.crashTimestamps.push(now);
  entry.crashCount = entry.crashTimestamps.length;

  if (entry.crashCount > MAX_RESTARTS_PER_10MIN) {
    // 停止自动重启，标记为 unhealthy，需要手动干预
    entry.stderrLastLine = `[AACP] 超过 ${MAX_RESTARTS_PER_10MIN} 次重启限制，已停止自动恢复。最后原因: ${reason || "unknown"}`;
    return;
  }

  // 指数退避: 1s → 2s → 4s → 8s → 16s
  const backoffMs = Math.min(16000, Math.pow(2, entry.crashCount - 1) * 1000);

  if (entry.restartTimer) clearTimeout(entry.restartTimer);
  entry.restartTimer = setTimeout(() => {
    // 只有当进程确实已死时才重启
    if (entry.process && entry.process.exitCode === null) return;
    // 重新 spawn（复用相同 spec）
    spawnMcp(resourceId, entry.spec);
  }, backoffMs);
}

function parseCommand(command: string, extraArgs: string[]): { cmd: string; args: string[] } {
  // 简单解析: "npx mcp-grep --foo" → ["npx", "mcp-grep", "--foo"]
  // 不处理复杂引用（MVP 够用）
  const parts = command.trim().split(/\s+/);
  if (parts.length === 0) return { cmd: command, args: extraArgs };
  return { cmd: parts[0], args: [...parts.slice(1), ...extraArgs] };
}

// Cleanup on process exit
process.on("exit", () => stopAllMcps());
