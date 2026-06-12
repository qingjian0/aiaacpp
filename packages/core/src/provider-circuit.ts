// ============================================================
// AACP Core - Provider Circuit Breaker (P9)
//
// 功能:
//   - 防止级联故障：当一个 Provider 持续失败时，自动"熔断"不再发送请求
//   - 状态机: closed → open → half_open → closed | open
//
// 状态说明:
//   closed    正常状态，failure_count 清零，流量正常通过
//   open      熔断状态，failure_count ≥ FAILURE_THRESHOLD，拒绝所有请求
//   half_open 尝试恢复，OPEN_DURATION_MS 后允许一个测试请求，成功则 closed，失败则 reopen
//
// 参数:
//   FAILURE_THRESHOLD  = 5 次连续失败 → open
//   OPEN_DURATION_MS   = 5 分钟 → half_open
//   HALF_OPEN_SUCCESS_THRESHOLD = 1 次成功 → closed
//
// 设计决策:
//   - 熔断状态缓存在内存中（避免每次查 SQLite）
//   - 内存状态定期同步到 SQLite（每 30s 或每次状态变化时）
//   - 重启进程后从 SQLite 恢复熔断状态
//   - SQLite 是持久化存储，内存是性能缓存
// ============================================================

import { getDb } from "./db";
import { listProviders } from "./provider-repo";
import { emitCircuitOpened, emitCircuitClosed, emitCircuitHalfOpen } from "./event-bus";

// -------------------- Constants --------------------
const FAILURE_THRESHOLD = 5;
const OPEN_DURATION_MS = 5 * 60 * 1000;       // 5 分钟
const SYNC_INTERVAL_MS = 30 * 1000;           // 内存 → SQLite 同步间隔

export type CircuitState = "closed" | "open" | "half_open";

interface CircuitRecord {
  providerId: string;
  state: CircuitState;
  failureCount: number;
  consecutiveSuccesses: number;
  openedAt: number;
  halfOpenAt: number;   // 允许进入 half_open 的时间戳
  updatedAt: number;
}

// 内存缓存: providerId → CircuitRecord
const _cache = new Map<string, CircuitRecord>();
let _syncTimer: NodeJS.Timeout | null = null;
let _initialized = false;

// -------------------- Public API --------------------

/**
 * 检查 Provider 熔断器状态
 *
 * 返回:
 *   { open: true, reason: "circuit_open", retryAfterMs }  → 熔断中，拒绝请求
 *   { open: false }                                        → 可以请求
 */
export function isCircuitOpen(providerId: string): {
  open: boolean;
  reason?: string;
  retryAfterMs?: number;
} {
  ensureInitialized();
  const record = getOrCreateRecord(providerId);
  const now = Date.now();

  switch (record.state) {
    case "closed":
      return { open: false };

    case "open": {
      // 检查是否应该进入 half_open
      if (now >= record.halfOpenAt) {
        // 时间到了，自动进入 half_open
        transitionTo(providerId, "half_open");
        return { open: false };
      }
      const retryAfterMs = record.halfOpenAt - now;
      return {
        open: true,
        reason: "circuit_open",
        retryAfterMs,
      };
    }

    case "half_open":
      // half_open 时允许一个请求通过（测试用）
      return { open: false };
  }
}

/**
 * 记录一次成功的 Provider 调用
 *  → closed 状态: 清零 failure_count
 *  → half_open 状态: 1 次成功即 close
 */
export function recordSuccess(providerId: string): void {
  ensureInitialized();
  const record = getOrCreateRecord(providerId);

  if (record.state === "half_open") {
    record.consecutiveSuccesses++;
    if (record.consecutiveSuccesses >= 1) {
      transitionTo(providerId, "closed");
    }
  } else if (record.state === "closed") {
    if (record.failureCount > 0) {
      record.failureCount = 0;
      persistRecord(providerId, record);
    }
  }
}

/**
 * 记录一次失败的 Provider 调用
 *  → closed 状态: failure_count++，超过阈值则 open
 *  → half_open 状态: 立即 reopen
 */
export function recordFailure(providerId: string): void {
  ensureInitialized();
  const record = getOrCreateRecord(providerId);
  const now = Date.now();

  if (record.state === "half_open") {
    // half_open 时失败，立即 reopen
    record.failureCount = 1;
    record.consecutiveSuccesses = 0;
    record.openedAt = now;
    record.halfOpenAt = now + OPEN_DURATION_MS;
    transitionTo(providerId, "open", record);
    return;
  }

  if (record.state === "closed") {
    record.failureCount++;
    if (record.failureCount >= FAILURE_THRESHOLD) {
      record.openedAt = now;
      record.halfOpenAt = now + OPEN_DURATION_MS;
      record.consecutiveSuccesses = 0;
      transitionTo(providerId, "open", record);
    } else {
      persistRecord(providerId, record);
    }
  }
}

/**
 * 查询当前所有 Provider 的熔断状态
 */
export function listCircuitStates(): Array<{
  providerId: string;
  state: CircuitState;
  failureCount: number;
  retryAfterMs: number | null;
}> {
  ensureInitialized();
  const now = Date.now();
  const providers = listProviders();
  return providers.map((p) => {
    const record = _cache.get(p.id);
    const state = record?.state || "closed";
    const retryAfterMs =
      state === "open" && record
        ? Math.max(0, record.halfOpenAt - now)
        : null;
    return {
      providerId: p.id,
      state,
      failureCount: record?.failureCount || 0,
      retryAfterMs,
    };
  });
}

/**
 * 手动重置某个 Provider 的熔断器（管理员用）
 */
export function resetCircuit(providerId: string): void {
  ensureInitialized();
  transitionTo(providerId, "closed");
}

/**
 * 关闭所有 Provider 的熔断器
 */
export function resetAllCircuits(): void {
  ensureInitialized();
  for (const [id] of _cache) {
    transitionTo(id, "closed");
  }
}

/**
 * 启动后台同步定时器（进程启动时调用一次）
 */
export function startCircuitSync(): void {
  if (_syncTimer) return;
  ensureInitialized();
  _syncTimer = setInterval(() => {
    syncAllToSqlite();
  }, SYNC_INTERVAL_MS);
}

/**
 * 停止后台同步（进程退出时调用）
 */
export function stopCircuitSync(): void {
  if (_syncTimer) {
    clearInterval(_syncTimer);
    _syncTimer = null;
  }
  syncAllToSqlite(); // 最后一次同步
}

// -------------------- Internal --------------------

function ensureInitialized(): void {
  if (_initialized) return;
  _initialized = true;
  loadFromSqlite();
}

function getOrCreateRecord(providerId: string): CircuitRecord {
  if (_cache.has(providerId)) {
    return _cache.get(providerId)!;
  }
  const record: CircuitRecord = {
    providerId,
    state: "closed",
    failureCount: 0,
    consecutiveSuccesses: 0,
    openedAt: 0,
    halfOpenAt: 0,
    updatedAt: Date.now(),
  };
  _cache.set(providerId, record);
  return record;
}

function transitionTo(providerId: string, newState: CircuitState, record?: CircuitRecord): void {
  const r = record || getOrCreateRecord(providerId);
  const prevState = r.state;
  r.state = newState;
  r.updatedAt = Date.now();

  if (newState === "closed") {
    r.failureCount = 0;
    r.consecutiveSuccesses = 0;
    r.openedAt = 0;
    r.halfOpenAt = 0;
  }

  _cache.set(providerId, r);
  persistRecord(providerId, r);

  if (prevState !== newState) {
    console.log(
      `[CircuitBreaker] ${providerId}: ${prevState} → ${newState} (failures=${r.failureCount})`,
    );
    // P11: 发出事件（供日志聚合、监控告警、WebSocket 推送使用）
    if (newState === "open") emitCircuitOpened(providerId, r.failureCount);
    else if (newState === "closed") emitCircuitClosed(providerId);
    else if (newState === "half_open") emitCircuitHalfOpen(providerId);
  }
}

function persistRecord(providerId: string, record: CircuitRecord): void {
  try {
    const db = getDb();
    db.prepare(
      `INSERT INTO provider_circuit
         (provider_id, state, failure_count, consecutive_successes, opened_at, half_open_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider_id) DO UPDATE SET
         state=excluded.state,
         failure_count=excluded.failure_count,
         consecutive_successes=excluded.consecutive_successes,
         opened_at=excluded.opened_at,
         half_open_at=excluded.half_open_at,
         updated_at=excluded.updated_at`,
    ).run(
      providerId,
      record.state,
      record.failureCount,
      record.consecutiveSuccesses,
      record.openedAt,
      record.halfOpenAt,
      record.updatedAt,
    );
  } catch {}
}

function loadFromSqlite(): void {
  try {
    const db = getDb();
    const rows = db.prepare("SELECT * FROM provider_circuit").all() as any[];
    for (const row of rows) {
      const now = Date.now();
      let state: CircuitState = row.state;

      // 如果状态是 open 但已超时，自动转为 half_open
      if (state === "open" && row.half_open_at > 0 && now >= row.half_open_at) {
        state = "half_open";
      }

      _cache.set(row.provider_id, {
        providerId: row.provider_id,
        state,
        failureCount: row.failure_count || 0,
        consecutiveSuccesses: row.consecutive_successes || 0,
        openedAt: row.opened_at || 0,
        halfOpenAt: row.half_open_at || 0,
        updatedAt: row.updated_at || 0,
      });
    }
  } catch {}
}

function syncAllToSqlite(): void {
  for (const [id, record] of _cache) {
    try {
      persistRecord(id, record);
    } catch {}
  }
}
