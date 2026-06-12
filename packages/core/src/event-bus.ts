// ============================================================
// AACP Core - Event Bus (P11)
//
// 功能:
//   - 解耦模块间通信：emit → 任意数量的 listener 异步处理
//   - 全局单例 EventEmitter，事件流统一管理
//
// 设计决策:
//   - MVP 用 Node.js 原生 EventEmitter，不引入事件总线库
//   - 事件分为「业务事件」和「系统事件」
//   - listener 是同步添加、异步 emit（不阻塞主流程）
//   - 所有事件 payload 包含 timestamp 和 sourceModule
//
// 为什么重要:
//   - 未来「日志聚合」「监控告警」「WebSocket 推送」全部监听事件
//   - 避免 provider 更新时硬编码调用 5 个不同的处理函数
// ============================================================

import { EventEmitter } from "node:events";

// -------------------- Types --------------------
export type AACPEvent =
  // Provider 生命周期
  | "provider:created"
  | "provider:updated"
  | "provider:deleted"
  | "provider:enabled"
  | "provider:disabled"
  // Application 生命周期
  | "application:created"
  | "application:bound"
  | "application:synced"
  | "application:sync_failed"
  // MCP 生命周期
  | "mcp:started"
  | "mcp:stopped"
  | "mcp:crashed"
  | "mcp:restarted"
  // Gateway
  | "gateway:called"
  | "gateway:failed"
  | "gateway:circuit_open"
  // Circuit Breaker
  | "circuit:opened"
  | "circuit:closed"
  | "circuit:half_open"
  // Cost / Quota
  | "quota:exceeded"
  | "cost:logged"
  // Health
  | "health:degraded"
  | "health:unhealthy"
  | "health:recovered";

export interface AACPEventPayload {
  event: AACPEvent;
  timestamp: number;
  source: string;
  data?: Record<string, unknown>;
}

type ListenerFn = (payload: AACPEventPayload) => void | Promise<void>;

// -------------------- Implementation --------------------
class AACPEventBus extends EventEmitter {
  private static _instance: AACPEventBus;

  static getInstance(): AACPEventBus {
    if (!AACPEventBus._instance) {
      AACPEventBus._instance = new AACPEventBus();
      // 提高 maxListeners 避免警告（AACP 事件较多）
      AACPEventBus._instance.setMaxListeners(50);
    }
    return AACPEventBus._instance;
  }

  /**
   * 发出事件（异步，所有 listener 并发执行）
   *  listener 抛出的错误不影响其他 listener 和主流程
   */
  emitAsync(event: AACPEvent, data?: Record<string, unknown>): void {
    const payload: AACPEventPayload = {
      event,
      timestamp: Date.now(),
      source: "aacp",
      data,
    };

    // 异步 emit，不阻塞主流程
    setImmediate(() => {
      this.emit(event, payload);
    });
  }

  /**
   * 订阅事件（返回取消订阅函数）
   */
  subscribe(event: AACPEvent, listener: ListenerFn): () => void {
    this.addListener(event, listener);
    return () => this.off(event, listener);
  }

  /**
   * 一次性订阅（自动取消）
   */
  subscribeOnce(event: AACPEvent, listener: ListenerFn): () => void {
    const wrapped: ListenerFn = (payload) => {
      this.off(event, wrapped);
      listener(payload);
    };
    this.addListener(event, wrapped);
    return () => this.off(event, wrapped);
  }
}

// -------------------- Singleton --------------------
export const eventBus = AACPEventBus.getInstance();

// -------------------- Convenience emitters --------------------
// 这些函数封装了常见的事件 emit，方便各模块调用

export function emitProviderCreated(providerId: string, name: string): void {
  eventBus.emitAsync("provider:created", { providerId, name });
}

export function emitProviderDeleted(providerId: string): void {
  eventBus.emitAsync("provider:deleted", { providerId });
}

export function emitApplicationBound(appId: string, providerId: string): void {
  eventBus.emitAsync("application:bound", { appId, providerId });
}

export function emitApplicationSynced(appId: string, modifiedFiles: string[]): void {
  eventBus.emitAsync("application:synced", { appId, modifiedFiles });
}

export function emitApplicationSyncFailed(appId: string, error: string): void {
  eventBus.emitAsync("application:sync_failed", { appId, error });
}

export function emitMcpStarted(resourceId: string): void {
  eventBus.emitAsync("mcp:started", { resourceId });
}

export function emitMcpStopped(resourceId: string): void {
  eventBus.emitAsync("mcp:stopped", { resourceId });
}

export function emitMcpCrashed(resourceId: string, exitCode: number | null, reason?: string): void {
  eventBus.emitAsync("mcp:crashed", { resourceId, exitCode, reason });
}

export function emitGatewayCalled(providerId: string, latencyMs: number, success: boolean): void {
  eventBus.emitAsync("gateway:called", { providerId, latencyMs, success });
}

export function emitCircuitOpened(providerId: string, failureCount: number): void {
  eventBus.emitAsync("circuit:opened", { providerId, failureCount });
}

export function emitCircuitClosed(providerId: string): void {
  eventBus.emitAsync("circuit:closed", { providerId });
}

export function emitCircuitHalfOpen(providerId: string): void {
  eventBus.emitAsync("circuit:half_open", { providerId });
}

export function emitQuotaExceeded(providerId: string, reason: string): void {
  eventBus.emitAsync("quota:exceeded", { providerId, reason });
}

export function emitCostLogged(providerId: string, costUsd: number, tokens: number): void {
  eventBus.emitAsync("cost:logged", { providerId, costUsd, tokens });
}

export function emitHealthDegraded(providerId: string): void {
  eventBus.emitAsync("health:degraded", { providerId });
}

export function emitHealthUnhealthy(providerId: string, error?: string): void {
  eventBus.emitAsync("health:unhealthy", { providerId, error });
}

export function emitHealthRecovered(providerId: string): void {
  eventBus.emitAsync("health:recovered", { providerId });
}

// -------------------- Debug: list all event names --------------------
export function listEventNames(): AACPEvent[] {
  return [
    "provider:created",
    "provider:updated",
    "provider:deleted",
    "provider:enabled",
    "provider:disabled",
    "application:created",
    "application:bound",
    "application:synced",
    "application:sync_failed",
    "mcp:started",
    "mcp:stopped",
    "mcp:crashed",
    "mcp:restarted",
    "gateway:called",
    "gateway:failed",
    "gateway:circuit_open",
    "circuit:opened",
    "circuit:closed",
    "circuit:half_open",
    "quota:exceeded",
    "cost:logged",
    "health:degraded",
    "health:unhealthy",
    "health:recovered",
  ];
}
