// ============================================================
// AACP Runtime — Application Adapters
// 将 Provider/MCP 配置同步到各 AI 应用的配置文件
// ============================================================

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { Provider, Resource } from "@aacp/core";
import { parseMCPSpec, getProviderApiKey, getProviderDefaultEndpoint } from "@aacp/core";

// ------------------------------
// 工具函数
// ------------------------------
export function expandHome(p: string): string {
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  if (p.startsWith("~" + path.sep)) return path.join(os.homedir(), p.slice(2));
  return p;
}

function readJsonFile(filePath: string): any {
  const fullPath = expandHome(filePath);
  if (!fs.existsSync(fullPath)) return {};
  try {
    const content = fs.readFileSync(fullPath, "utf-8");
    return JSON.parse(content);
  } catch {
    return {};
  }
}

// P4: 原子写文件 + JSON 验证 + 回滚
//
//   流程:
//     1. 目录已存在（自动创建）
//     2. 目标文件存在 → backup 到 .aacp-backup.<ts>
//     3. 写 tmp 文件（<path>.aacp.tmp.<pid>）
//     4. 验证 JSON 可解析
//     5. 原子 rename: tmp → 目标
//     6. 失败 → 如果有 backup，恢复 backup；删除 tmp
//
//   为什么:
//     - 避免 Claude Code 启动时读到半写文件而挂起
//     - 写坏配置是 AI CLI 工具最常见的 support 工单来源
function writeJsonFile(filePath: string, data: unknown, indent: number = 2): void {
  const fullPath = expandHome(filePath);
  const dir = path.dirname(fullPath);
  const backupPath = `${fullPath}.aacp-backup.${Date.now()}`;
  const tmpPath = `${fullPath}.aacp.tmp.${process.pid}`;
  let hasBackup = false;

  try {
    // 1. 目录创建
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // 2. 有旧文件 → 先备份
    if (fs.existsSync(fullPath)) {
      fs.copyFileSync(fullPath, backupPath);
      hasBackup = true;
    }

    // 3. 写 tmp 文件（JSON 字符串）
    const jsonStr = JSON.stringify(data, null, indent);
    fs.writeFileSync(tmpPath, jsonStr, "utf-8");

    // 4. 验证 tmp 文件可被正确解析
    try {
      const reparsed = JSON.parse(fs.readFileSync(tmpPath, "utf-8"));
      if (reparsed === undefined || reparsed === null) {
        throw new Error("JSON parse resulted in null/undefined");
      }
    } catch (parseErr) {
      // 写到一半磁盘满 / 格式错误
      throw new Error(`JSON write verification failed: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
    }

    // 5. 原子 rename（POSIX 上是原子操作；Windows 上 fs.renameSync 也覆盖目标）
    fs.renameSync(tmpPath, fullPath);

    // 6. 成功：保留最近 1 个 backup，清理过旧的
    tryCleanupOldBackups(fullPath);
  } catch (err) {
    // 失败：先删除 tmp，再尝试恢复 backup
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    if (hasBackup) {
      try {
        fs.copyFileSync(backupPath, fullPath);
      } catch {
        // 恢复失败也不崩溃，让上层 syncProvider 捕获并报告
      }
    }
    throw err; // 让上层处理
  }
}

function tryCleanupOldBackups(fullPath: string): void {
  // 只保留最近 3 个 backup 文件，避免磁盘垃圾
  try {
    const dir = path.dirname(fullPath);
    const base = path.basename(fullPath);
    const prefix = `${base}.aacp-backup.`;
    const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix));
    if (files.length <= 3) return;
    // 按时间戳排序，老的在前
    files.sort();
    for (let i = 0; i < files.length - 3; i++) {
      try {
        fs.unlinkSync(path.join(dir, files[i]));
      } catch {}
    }
  } catch {
    // 静默忽略——清理失败不影响主流程
  }
}

function backupFile(filePath: string): string | null {
  const fullPath = expandHome(filePath);
  if (!fs.existsSync(fullPath)) return null;
  const backupPath = `${fullPath}.aacp-backup.${Date.now()}`;
  fs.copyFileSync(fullPath, backupPath);
  return backupPath;
}

// ------------------------------
// 统一 Adapter 接口
// ------------------------------
export interface AppRuntimeAdapter {
  readonly type: string;
  readonly displayName: string;
  readonly defaultConfigPath: (platform: NodeJS.Platform) => string;
  syncProvider(configPath: string, provider: Provider, options?: { model?: string }): SyncResult;
  syncMCP?(configPath: string, mcps: Resource[]): SyncResult;
}

export interface SyncResult {
  success: boolean;
  message: string;
  modifiedFiles: string[];
}

// ------------------------------
// Claude Code Adapter
// 配置文件: ~/.anthropic/claude.json
// 格式: { anthropicApiKey, provider: { provider: "anthropic" | "openai-compatible", ... } }
// ------------------------------
export const ClaudeCodeAdapter: AppRuntimeAdapter = {
  type: "claude-code",
  displayName: "Claude Code",

  defaultConfigPath: (platform) => path.join(os.homedir(), ".anthropic", "claude.json"),

  syncProvider(configPath: string, provider: Provider, options: { model?: string } = {}): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    // 不同 Provider 类型生成不同配置
    let newConfig: Record<string, unknown> = { ...existing };

    switch (provider.type) {
      case "anthropic":
        newConfig = {
          ...existing,
          anthropicApiKey: resolveApiKey(provider),
          apiBaseUrl: getEndpointUrl(provider),
          model: options.model || "claude-3-5-sonnet-20241022",
        };
        break;

      case "openai":
      case "deepseek":
      case "openrouter":
      case "siliconflow":
      case "groq":
      case "together":
      case "fireworks":
      case "ollama":
      case "lmstudio":
      case "vllm":
      case "localai":
        // OpenAI 兼容格式（Claude Code 支持 openai-compatible provider）
        newConfig = {
          ...existing,
          provider: {
            type: "openai-compatible",
            baseUrl: getEndpointUrl(provider),
            apiKey: resolveApiKey(provider),
            model: options.model || getDefaultModel(provider.type),
            defaultModel: options.model || getDefaultModel(provider.type),
          },
        };
        break;

      case "gemini":
        newConfig = {
          ...existing,
          provider: {
            type: "google",
            apiKey: resolveApiKey(provider),
            model: options.model || "gemini-2.0-flash",
          },
        };
        break;
    }

    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Claude Code 配置已同步至 ${configPath}`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },

  syncMCP(configPath: string, mcps: Resource[]): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const mcpServers: Record<string, { command: string; args: string[] }> = {};
    for (const mcp of mcps) {
      const spec = parseMCPSpec(mcp);
      if (spec) {
        // 将 "-y\n@modelcontextprotocol/..." 形式的 args 转为数组
        const args = Array.isArray(spec.args)
          ? spec.args
          : String(spec.args || "").split(/\s+/).filter(Boolean);

        mcpServers[`aacp_${mcp.id}`] = {
          command: spec.command || "npx",
          args,
        };
      }
    }

    const newConfig = {
      ...existing,
      mcpServers,
    };

    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Claude Code MCP 已同步（${Object.keys(mcpServers).length} 个服务器）`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },
};

// ------------------------------
// Codex Adapter（OpenAI 兼容 CLI）
// 配置文件: ~/.codex/config.json
// ------------------------------
export const CodexAdapter: AppRuntimeAdapter = {
  type: "codex",
  displayName: "OpenAI Codex",

  defaultConfigPath: (platform) => path.join(os.homedir(), ".codex", "config.json"),

  syncProvider(configPath: string, provider: Provider, options: { model?: string } = {}): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const newConfig = {
      ...existing,
      apiKey: resolveApiKey(provider),
      baseUrl: getEndpointUrl(provider),
      model: options.model || getDefaultModel(provider.type),
      providerType: provider.type,
    };

    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Codex 配置已同步至 ${configPath}`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },

  syncMCP(configPath: string, mcps: Resource[]): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const mcpList: Array<{ name: string; command: string; args: string[] }> = [];
    for (const mcp of mcps) {
      const spec = parseMCPSpec(mcp);
      if (spec) {
        const args = Array.isArray(spec.args)
          ? spec.args
          : String(spec.args || "").split(/\s+/).filter(Boolean);

        mcpList.push({ name: mcp.id, command: spec.command || "npx", args });
      }
    }

    const newConfig = { ...existing, mcpServers: mcpList };
    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Codex MCP 已同步（${mcpList.length} 个服务器）`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },
};

// ------------------------------
// Gemini CLI Adapter
// 配置文件: ~/.gemini/config.json
// ------------------------------
export const GeminiCLIAdapter: AppRuntimeAdapter = {
  type: "gemini-cli",
  displayName: "Gemini CLI",

  defaultConfigPath: (platform) => path.join(os.homedir(), ".gemini", "config.json"),

  syncProvider(configPath: string, provider: Provider, options: { model?: string } = {}): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const newConfig = {
      ...existing,
      apiKey: resolveApiKey(provider),
      apiEndpoint: getEndpointUrl(provider),
      model: options.model || "gemini-2.0-flash",
      providerType: provider.type,
    };

    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Gemini CLI 配置已同步至 ${configPath}`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },

  syncMCP(configPath: string, mcps: Resource[]): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const mcpList: Array<{ name: string; command: string; args: string[] }> = [];
    for (const mcp of mcps) {
      const spec = parseMCPSpec(mcp);
      if (spec) {
        const args = Array.isArray(spec.args)
          ? spec.args
          : String(spec.args || "").split(/\s+/).filter(Boolean);

        mcpList.push({ name: mcp.id, command: spec.command || "npx", args });
      }
    }

    const newConfig = { ...existing, mcp: { servers: mcpList } };
    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Gemini CLI MCP 已同步（${mcpList.length} 个服务器）`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },
};

// ------------------------------
// OpenCode Adapter
// 配置文件: ~/.opencode/config.json
// ------------------------------
export const OpenCodeAdapter: AppRuntimeAdapter = {
  type: "opencode",
  displayName: "OpenCode",

  defaultConfigPath: (platform) => path.join(os.homedir(), ".opencode", "config.json"),

  syncProvider(configPath: string, provider: Provider, options: { model?: string } = {}): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const newConfig = {
      ...existing,
      providers: [
        {
          id: provider.id,
          type: provider.type,
          apiKey: resolveApiKey(provider),
          baseUrl: getEndpointUrl(provider),
          defaultModel: options.model || getDefaultModel(provider.type),
          enabled: true,
        },
      ],
      activeProvider: provider.id,
    };

    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `OpenCode 配置已同步至 ${configPath}`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },
};

// ------------------------------
// OpenClaw Adapter（开源 AI 代码编辑器）
// 配置文件: ~/.openclaw/config.json
// ------------------------------
export const OpenClawAdapter: AppRuntimeAdapter = {
  type: "openclaw",
  displayName: "OpenClaw",

  defaultConfigPath: (platform) => path.join(os.homedir(), ".openclaw", "config.json"),

  syncProvider(configPath: string, provider: Provider, options: { model?: string } = {}): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const newConfig = {
      ...existing,
      ai: {
        provider: provider.type,
        apiKey: resolveApiKey(provider),
        baseUrl: getEndpointUrl(provider),
        model: options.model || getDefaultModel(provider.type),
        enabled: true,
      },
    };

    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `OpenClaw 配置已同步至 ${configPath}`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },

  syncMCP(configPath: string, mcps: Resource[]): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const mcpList: Array<{ name: string; command: string; args: string[] }> = [];
    for (const mcp of mcps) {
      const spec = parseMCPSpec(mcp);
      if (spec) {
        const args = Array.isArray(spec.args)
          ? spec.args
          : String(spec.args || "").split(/\s+/).filter(Boolean);

        mcpList.push({ name: mcp.id, command: spec.command || "npx", args });
      }
    }

    const newConfig = { ...existing, mcp: { tools: mcpList } };
    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `OpenClaw MCP 已同步（${mcpList.length} 个工具）`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },
};

// ------------------------------
// Hermes Adapter（本地 AI 代理框架）
// 配置文件: ~/.hermes/config.json
// ------------------------------
export const HermesAdapter: AppRuntimeAdapter = {
  type: "hermes",
  displayName: "Hermes Agent",

  defaultConfigPath: (platform) => path.join(os.homedir(), ".hermes", "config.json"),

  syncProvider(configPath: string, provider: Provider, options: { model?: string } = {}): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const newConfig = {
      ...existing,
      agents: {
        default: {
          provider: provider.type,
          apiKey: resolveApiKey(provider),
          endpoint: getEndpointUrl(provider),
          model: options.model || getDefaultModel(provider.type),
        },
      },
    };

    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Hermes 配置已同步至 ${configPath}`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },

  syncMCP(configPath: string, mcps: Resource[]): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const mcpList: Array<{ name: string; command: string; args: string[] }> = [];
    for (const mcp of mcps) {
      const spec = parseMCPSpec(mcp);
      if (spec) {
        const args = Array.isArray(spec.args)
          ? spec.args
          : String(spec.args || "").split(/\s+/).filter(Boolean);

        mcpList.push({ name: mcp.id, command: spec.command || "npx", args });
      }
    }

    const newConfig = { ...existing, tools: mcpList };
    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Hermes MCP 已同步（${mcpList.length} 个工具）`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },
};

// ------------------------------
// Cursor Adapter（AI 代码编辑器）
// 配置文件: ~/.cursor/config.json
// ------------------------------
export const CursorAdapter: AppRuntimeAdapter = {
  type: "cursor",
  displayName: "Cursor Editor",

  defaultConfigPath: (platform) => path.join(os.homedir(), ".cursor", "config.json"),

  syncProvider(configPath: string, provider: Provider, options: { model?: string } = {}): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const newConfig = {
      ...existing,
      providers: {
        [provider.type]: {
          apiKey: resolveApiKey(provider),
          baseUrl: getEndpointUrl(provider),
          model: options.model || getDefaultModel(provider.type),
        },
      },
      activeProvider: provider.type,
    };

    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Cursor 配置已同步至 ${configPath}`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },

  syncMCP(configPath: string, mcps: Resource[]): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const mcpList: Array<{ name: string; command: string; args: string[] }> = [];
    for (const mcp of mcps) {
      const spec = parseMCPSpec(mcp);
      if (spec) {
        const args = Array.isArray(spec.args)
          ? spec.args
          : String(spec.args || "").split(/\s+/).filter(Boolean);

        mcpList.push({ name: mcp.id, command: spec.command || "npx", args });
      }
    }

    const newConfig = { ...existing, mcpTools: mcpList };
    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Cursor MCP 已同步（${mcpList.length} 个工具）`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },
};

// ------------------------------
// Windsor Adapter（AI 协作编辑器）
// 配置文件: ~/.windsor/config.json
// ------------------------------
export const WindsorAdapter: AppRuntimeAdapter = {
  type: "windsor",
  displayName: "Windsor",

  defaultConfigPath: (platform) => path.join(os.homedir(), ".windsor", "config.json"),

  syncProvider(configPath: string, provider: Provider, options: { model?: string } = {}): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const newConfig = {
      ...existing,
      llm: {
        type: provider.type,
        apiKey: resolveApiKey(provider),
        apiBase: getEndpointUrl(provider),
        model: options.model || getDefaultModel(provider.type),
      },
    };

    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Windsor 配置已同步至 ${configPath}`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },

  syncMCP(configPath: string, mcps: Resource[]): SyncResult {
    const backup = backupFile(configPath);
    const existing = readJsonFile(configPath);

    const mcpList: Array<{ name: string; command: string; args: string[] }> = [];
    for (const mcp of mcps) {
      const spec = parseMCPSpec(mcp);
      if (spec) {
        const args = Array.isArray(spec.args)
          ? spec.args
          : String(spec.args || "").split(/\s+/).filter(Boolean);

        mcpList.push({ name: mcp.id, command: spec.command || "npx", args });
      }
    }

    const newConfig = { ...existing, extensions: mcpList };
    writeJsonFile(configPath, newConfig);

    return {
      success: true,
      message: `Windsor MCP 已同步（${mcpList.length} 个扩展）`,
      modifiedFiles: [configPath, ...(backup ? [backup] : [])],
    };
  },
};

// ------------------------------
// Adapter Registry
// ------------------------------
const _registry: Map<string, AppRuntimeAdapter> = new Map();
_registry.set(ClaudeCodeAdapter.type, ClaudeCodeAdapter);
_registry.set(CodexAdapter.type, CodexAdapter);
_registry.set(GeminiCLIAdapter.type, GeminiCLIAdapter);
_registry.set(OpenCodeAdapter.type, OpenCodeAdapter);
_registry.set(OpenClawAdapter.type, OpenClawAdapter);
_registry.set(HermesAdapter.type, HermesAdapter);
_registry.set(CursorAdapter.type, CursorAdapter);
_registry.set(WindsorAdapter.type, WindsorAdapter);

export function getAdapter(type: string): AppRuntimeAdapter | null {
  return _registry.get(type) || null;
}

export function listAdapters(): AppRuntimeAdapter[] {
  return Array.from(_registry.values());
}

// ------------------------------
// 辅助函数
// ------------------------------
function resolveApiKey(provider: Provider): string {
  // 通过 core 层的 vault 解密
  const key = getProviderApiKey(provider.id);
  return key || "";
}

function getEndpointUrl(provider: Provider): string {
  const url = getProviderDefaultEndpoint(provider.id);
  return url || "";
}

function getDefaultModel(providerType: string): string {
  const map: Record<string, string> = {
    openai: "gpt-4o",
    anthropic: "claude-3-5-sonnet-20241022",
    gemini: "gemini-2.0-flash",
    deepseek: "deepseek-chat",
    ollama: "llama3",
    lmstudio: "local-model",
    vllm: "default",
    localai: "default",
    openrouter: "openai/auto",
    siliconflow: "Qwen/Qwen2.5-7B-Instruct",
    groq: "llama-3.3-70b-versatile",
    together: "meta-llama/Llama-3-8B-Instruct-Turbo",
    fireworks: "accounts/fireworks/models/llama-v3p1-405b-instruct",
  };
  return map[providerType] || "gpt-4o";
}
