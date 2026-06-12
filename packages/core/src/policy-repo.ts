// ============================================================
// AACP Core - Policy Bundle & Logging Repository
// ============================================================

import { getDb } from "./db";
import type { PolicyBundle, RoutingPolicy, CostPolicy, ToolPolicy, MCPPolicy } from "./types";
import { generateId, now } from "./types";

function rowToPolicyBundle(row: any): PolicyBundle {
  return {
    id: row.id,
    name: row.name,
    description: row.description || undefined,
    isActive: row.is_active === 1,
    policies: JSON.parse(row.policies || "{}"),
    createdAt: row.created_at,
  };
}

export function listPolicyBundles(): PolicyBundle[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM policy_bundles ORDER BY is_active DESC, created_at DESC")
    .all();
  return rows.map(rowToPolicyBundle);
}

export function getActivePolicyBundle(): PolicyBundle | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM policy_bundles WHERE is_active = 1 LIMIT 1").get();
  return row ? rowToPolicyBundle(row) : null;
}

export function createPolicyBundle(input: {
  name: string;
  description?: string;
  routing: RoutingPolicy;
  cost: CostPolicy;
  tool: ToolPolicy;
  mcp: MCPPolicy;
}): PolicyBundle {
  const db = getDb();
  const id = generateId("prof");
  const timestamp = now();

  db.prepare(
    `INSERT INTO policy_bundles (id, name, description, is_active, policies, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.name,
    input.description || null,
    0,
    JSON.stringify({
      routing: input.routing,
      cost: input.cost,
      tool: input.tool,
      mcp: input.mcp,
    }),
    timestamp,
  );

  return rowToPolicyBundle({
    id,
    name: input.name,
    description: input.description || null,
    is_active: 0,
    policies: JSON.stringify({
      routing: input.routing,
      cost: input.cost,
      tool: input.tool,
      mcp: input.mcp,
    }),
    created_at: timestamp,
  });
}

export function activatePolicyBundle(id: string): void {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare("UPDATE policy_bundles SET is_active = 0 WHERE is_active = 1").run();
    db.prepare("UPDATE policy_bundles SET is_active = 1 WHERE id = ?").run(id);
  });
  tx();
}

export function deletePolicyBundle(id: string): boolean {
  const db = getDb();
  const result = db.prepare("DELETE FROM policy_bundles WHERE id = ?").run(id);
  return result.changes > 0;
}

// --------------------
// Sync Logs
// --------------------
export function logSync(
  eventType: string,
  target: string,
  status: "success" | "failed" | "retrying",
  detail?: string,
): void {
  const db = getDb();
  db.prepare(
    "INSERT INTO sync_logs (event_type, target, status, detail, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(eventType, target, status, detail || null, now());
}

export function listSyncLogs(limit: number = 100): Array<{
  id: number;
  event_type: string;
  target: string;
  status: string;
  detail?: string;
  created_at: number;
}> {
  const db = getDb();
  return db
    .prepare("SELECT * FROM sync_logs ORDER BY created_at DESC LIMIT ?")
    .all(limit) as any[];
}

// --------------------
// Cost Logs
// --------------------
export function logCost(input: {
  providerId: string;
  model: string;
  tokensInput: number;
  tokensOutput: number;
  cost: number;
  latencyMs: number;
}): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO cost_logs (provider_id, model, tokens_input, tokens_output, tokens_total, cost, latency_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.providerId,
    input.model,
    input.tokensInput,
    input.tokensOutput,
    input.tokensInput + input.tokensOutput,
    input.cost,
    input.latencyMs,
    now(),
  );
}

export function getCostSummary(): {
  totalTokens: number;
  totalCost: number;
  requestCount: number;
  avgLatency: number;
} {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT SUM(tokens_total) as total_tokens, SUM(cost) as total_cost, COUNT(*) as cnt, AVG(latency_ms) as avg_latency
       FROM cost_logs`,
    )
    .get() as any;
  return {
    totalTokens: row?.total_tokens || 0,
    totalCost: row?.total_cost || 0,
    requestCount: row?.cnt || 0,
    avgLatency: Math.round(row?.avg_latency || 0),
  };
}

export function getDailyCost(lastDays: number = 7): Array<{
  day: string;
  totalCost: number;
  totalTokens: number;
}> {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT DATE(created_at / 1000, 'unixepoch') as day,
              SUM(cost) as total_cost, SUM(tokens_total) as total_tokens
       FROM cost_logs
       WHERE created_at >= ?
       GROUP BY day
       ORDER BY day DESC`,
    )
    .all(Date.now() - lastDays * 24 * 60 * 60 * 1000) as any[];
  return rows.map((r) => ({
    day: r.day,
    totalCost: r.total_cost || 0,
    totalTokens: r.total_tokens || 0,
  }));
}

// ============================================================
// P7: Provider Quota Management
// ============================================================

export function getProviderQuota(providerId: string): {
  providerId: string;
  maxCostPerDay: number;
  maxCallsPerDay: number;
  enabled: boolean;
  todayCost: number;
  todayCalls: number;
  remainingCost: number;
  remainingCalls: number;
} {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM provider_quotas WHERE provider_id = ?")
    .get(providerId) as any;

  const maxCost = row?.max_cost_per_day ?? 1.0;
  const maxCalls = row?.max_calls_per_day ?? 1000;
  const enabled = row ? row.enabled === 1 : true;

  // 今天的聚合
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const todayRow = db
    .prepare(
      `SELECT SUM(cost) as cost, COUNT(*) as cnt FROM cost_logs WHERE provider_id = ? AND created_at >= ?`,
    )
    .get(providerId, dayStart.getTime()) as any;

  const todayCost = todayRow?.cost || 0;
  const todayCalls = todayRow?.cnt || 0;

  return {
    providerId,
    maxCostPerDay: maxCost,
    maxCallsPerDay: maxCalls,
    enabled,
    todayCost,
    todayCalls,
    remainingCost: Math.max(0, maxCost - todayCost),
    remainingCalls: Math.max(0, maxCalls - todayCalls),
  };
}

export function setProviderQuota(providerId: string, maxCostPerDay: number, maxCallsPerDay: number): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO provider_quotas (provider_id, max_cost_per_day, max_calls_per_day, enabled, updated_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(provider_id) DO UPDATE SET
       max_cost_per_day=excluded.max_cost_per_day,
       max_calls_per_day=excluded.max_calls_per_day,
       enabled=1,
       updated_at=excluded.updated_at`,
  ).run(providerId, maxCostPerDay, maxCallsPerDay, Date.now());
}

export function disableProviderQuota(providerId: string): void {
  const db = getDb();
  db.prepare("UPDATE provider_quotas SET enabled=0, updated_at=? WHERE provider_id=?").run(Date.now(), providerId);
}

export function checkProviderQuota(providerId: string): {
  ok: boolean;
  reason?: string;
  remainingCost: number;
  remainingCalls: number;
} {
  const q = getProviderQuota(providerId);
  if (!q.enabled) return { ok: true, remainingCost: q.remainingCost, remainingCalls: q.remainingCalls };
  if (q.todayCost >= q.maxCostPerDay) {
    return {
      ok: false,
      reason: `每日成本配额已用尽 ($${q.todayCost.toFixed(4)} / $${q.maxCostPerDay.toFixed(4)})`,
      remainingCost: 0,
      remainingCalls: q.remainingCalls,
    };
  }
  if (q.todayCalls >= q.maxCallsPerDay) {
    return {
      ok: false,
      reason: `每日调用次数配额已用尽 (${q.todayCalls} / ${q.maxCallsPerDay})`,
      remainingCost: q.remainingCost,
      remainingCalls: 0,
    };
  }
  return {
    ok: true,
    remainingCost: q.remainingCost,
    remainingCalls: q.remainingCalls,
  };
}

export function listProviderQuotas(): ReturnType<typeof getProviderQuota>[] {
  const db = getDb();
  const rows = db.prepare("SELECT provider_id FROM provider_quotas").all() as any[];
  return rows.map((r) => getProviderQuota(r.provider_id));
}
