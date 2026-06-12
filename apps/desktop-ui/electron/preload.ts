// ============================================================
// AACP Desktop - Preload Script
// 暴露给 UI 的安全 IPC API（contextIsolation = true）
// ============================================================

import { contextBridge, ipcRenderer } from "electron";

const api = {
  // Provider
  listProviders: () => ipcRenderer.invoke("provider:list"),
  getProvider: (id: string) => ipcRenderer.invoke("provider:get", id),
  createProvider: (data: any) => ipcRenderer.invoke("provider:create", data),
  updateProvider: (id: string, patch: any) => ipcRenderer.invoke("provider:update", id, patch),
  deleteProvider: (id: string) => ipcRenderer.invoke("provider:delete", id),
  testProvider: (id: string) => ipcRenderer.invoke("provider:test", id),

  // Application
  listApplications: () => ipcRenderer.invoke("app:list"),
  getApplication: (id: string) => ipcRenderer.invoke("app:get", id),
  createApplication: (data: any) => ipcRenderer.invoke("app:create", data),
  updateApplication: (id: string, patch: any) => ipcRenderer.invoke("app:update", id, patch),
  bindApplication: (id: string, binding: any) => ipcRenderer.invoke("app:bind", id, binding),
  syncApplication: (id: string) => ipcRenderer.invoke("app:sync", id),
  getPredefinedApplications: () => ipcRenderer.invoke("app:predefined"),

  // Resources (MCP/Prompt/Skill/Agent)
  listResources: (kind?: string) => ipcRenderer.invoke("resource:list", kind),
  listMCPs: () => ipcRenderer.invoke("resource:mcp:list"),
  createMCP: (name: string, spec: any) => ipcRenderer.invoke("resource:mcp:create", name, spec),
  createPrompt: (name: string, spec: any) => ipcRenderer.invoke("resource:prompt:create", name, spec),
  createSkill: (name: string, spec: any) => ipcRenderer.invoke("resource:skill:create", name, spec),
  updateResource: (id: string, patch: any) => ipcRenderer.invoke("resource:update", id, patch),
  deleteResource: (id: string) => ipcRenderer.invoke("resource:delete", id),
  parseMCPSpec: (id: string) => ipcRenderer.invoke("resource:mcp:parse", id),

  // Policy / Profile
  listPolicies: () => ipcRenderer.invoke("policy:list"),
  createPolicy: (data: any) => ipcRenderer.invoke("policy:create", data),
  activatePolicy: (id: string) => ipcRenderer.invoke("policy:activate", id),

  // Gateway
  chat: (request: any) => ipcRenderer.invoke("gateway:chat", request),
  gatewayStats: () => ipcRenderer.invoke("gateway:stats"),

  // Logs
  getSyncLogs: (limit: number = 100) => ipcRenderer.invoke("logs:sync", limit),
  getCostSummary: () => ipcRenderer.invoke("logs:cost:summary"),
  getDailyCost: (days: number = 7) => ipcRenderer.invoke("logs:cost:daily", days),

  // Meta
  platform: () => ipcRenderer.invoke("meta:platform"),
  appName: () => ipcRenderer.invoke("meta:appName"),
  version: () => ipcRenderer.invoke("meta:version"),
};

contextBridge.exposeInMainWorld("aacp", api);

export type AACPApi = typeof api;
