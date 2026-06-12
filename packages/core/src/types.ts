// ============================================================
// AACP Core - Domain Models
// ============================================================

// ------------------------------
// Provider Domain
// ------------------------------

export type ProviderType =
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "ollama"
  | "lmstudio"
  | "vllm"
  | "localai"
  | "openrouter"
  | "siliconflow"
  | "groq"
  | "together"
  | "fireworks";

export interface Endpoint {
  id: string;
  url: string;
  organization?: string;
  project?: string;
  proxy?: string;
  isDefault: boolean;
}

export interface Model {
  id: string;
  name: string;
  providerId: string;
  contextWindow: number;
  capabilities: ("chat" | "vision" | "tool-calling" | "streaming")[];
  pricing?: {
    input: number;
    output: number;
  };
}

export interface Provider {
  id: string;
  name: string;
  type: ProviderType;
  endpoints: Endpoint[];
  credentialRef: string; // vault://xxx 引用
  enabled: boolean;
  routingConfig: {
    primary: boolean;
    weight: number;
  };
  fallbackConfig: {
    enabled: boolean;
    providers: string[]; // fallback provider IDs
  };
  createdAt: number;
  updatedAt: number;
}

// ------------------------------
// Application Domain
// ------------------------------

export type ApplicationType =
  | "claude-code"
  | "codex"
  | "gemini-cli"
  | "opencode"
  | "openclaw"
  | "hermes"
  | "cursor"
  | "windsor";

export type AppStatus = "installed" | "running" | "stopped" | "not-installed";

export interface AppDesiredState {
  bindingMode: "global" | "independent";
  providerId?: string; // independent 模式下使用
  modelId?: string;
  mcps: string[]; // 启用的 MCP resource ID 列表
  customConfig?: Record<string, unknown>;
}

export interface Application {
  id: string;
  name: string;
  type: ApplicationType;
  status: AppStatus;
  configPath?: string;
  installPath?: string;
  desiredState: AppDesiredState;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

// ------------------------------
// Resource Domain (统一 CRD)
// ------------------------------

export type ResourceKind = "mcp" | "prompt" | "skill" | "agent";

export interface Resource {
  id: string;
  kind: ResourceKind;
  name: string;
  spec: string; // JSON string - 根据 kind 解析
  metadata: string; // JSON string - tags/description
  version: string;
  createdAt: number;
  updatedAt: number;
}

export interface MCPSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  transport: "stdio" | "sse" | "http";
  securityPolicy?: {
    allowedPaths?: string[];
    allowedDomains?: string[];
    permissions: string[];
  };
}

export interface PromptSpec {
  title: string;
  content: string;
  category?: string;
  variables?: string[];
}

export interface SkillSpec {
  description: string;
  type: string;
  content: string;
}

export interface AgentSpec {
  capabilities: string[];
  boundRuntimeId?: string;
  memory?: {
    shortTermWindow: number;
    longTermEnabled: boolean;
  };
}

// ------------------------------
// Profile / Policy Bundle
// ------------------------------

export interface PolicyBundle {
  id: string;
  name: string;
  description?: string;
  isActive: boolean;
  policies: {
    routing: RoutingPolicy;
    cost: CostPolicy;
    tool: ToolPolicy;
    mcp: MCPPolicy;
  };
  createdAt: number;
}

export interface RoutingPolicy {
  defaultModel?: string;
  fallbackProviders: string[];
}

export interface CostPolicy {
  monthlyBudget?: number; // USD
  alertThreshold: number; // percentage
}

export interface ToolPolicy {
  allowedTools: string[];
  deniedTools: string[];
}

export interface MCPPolicy {
  allowedServers: string[];
  deniedServers: string[];
}

// ------------------------------
// AI Gateway
// ------------------------------

export interface GatewayRequest {
  messages: GatewayMessage[];
  model?: string;
  taskType?: string;
  temperature?: number;
  maxTokens?: number;
  providerId?: string;
}

export interface GatewayMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface GatewayResponse {
  content: string;
  providerId: string;
  model: string;
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  cost: number;
  latency: number; // ms
}

export interface GatewayStats {
  requests: number;
  successfulRequests: number;
  failedRequests: number;
  totalTokens: number;
  totalCost: number;
  avgLatency: number;
  activeProviders: string[];
}

// ------------------------------
// Agent Domain (MVP)
// ------------------------------

export interface Agent {
  id: string;
  name: string;
  capabilities: string[];
  boundApplicationId?: string;
  status: "idle" | "running";
  createdAt: number;
}

export interface AgentTask {
  id: string;
  description: string;
  status: "pending" | "running" | "completed" | "failed";
  assignedAgentId?: string;
  result?: string;
  createdAt: number;
  completedAt?: number;
}

// ------------------------------
// Utilities
// ------------------------------

export function generateId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function now(): number {
  return Date.now();
}
