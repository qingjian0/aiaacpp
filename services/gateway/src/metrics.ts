// ============================================================
// AACP Gateway - Observability / Prometheus Metrics (P12)
//
// 功能:
//   - Prometheus Text Exposition Format 输出
//   - 覆盖 Gateway 请求、Provider 成本、Circuit 状态、MCP 进程
//
// 设计决策:
//   - 放在 gateway 服务而非 core（避免循环依赖）
//   - MVP 简化格式：无 labels 无多维度（未来可扩展）
//   - 每 60s 定时刷新 + getMetrics() 实时调用
//
// 暴露指标:
//
//   aacp_gateway_requests_total          Counter
//   aacp_gateway_requests_success         Counter
//   aacp_gateway_requests_failed          Counter
//   aacp_gateway_latency_ms_avg          Gauge
//
//   aacp_circuit_open_count               Gauge
//   aacp_mcp_running                      Gauge
// ============================================================

import {
  listProviders,
  getProviderHealth,
  getProviderQuota,
  listCircuitStates,
  listMcpStatus,
  getCostSummary,
} from "@aacp/core";

// -------------------- Counters & Gauges --------------------
const _counters = new Map<string, number>();
const _gauges = new Map<string, number>();

function getC(name: string) { return _counters.get(name) ?? 0; }
function getG(name: string) { return _gauges.get(name) ?? 0; }
function incC(name: string, d = 1) { _counters.set(name, getC(name) + d); }
function setG(name: string, v: number) { _gauges.set(name, v); }

// -------------------- Record: 在 gateway engine 的 gatewayChat 中调用 --------------------
export function recordRequest(providerId: string, latencyMs: number, success: boolean): void {
  incC("aacp_gateway_requests_total");
  if (success) incC("aacp_gateway_requests_success");
  else incC("aacp_gateway_requests_failed");
  incC("aacp_gateway_latency_ms_total", latencyMs);
}

// -------------------- 刷新所有指标 --------------------
export function refreshMetrics(): void {
  // Gateway latency avg
  const totalLatency = getC("aacp_gateway_latency_ms_total");
  const totalReqs = getC("aacp_gateway_requests_total");
  setG("aacp_gateway_latency_ms_avg", totalReqs > 0 ? Math.round(totalLatency / totalReqs) : 0);

  // Circuit
  try {
    const states = listCircuitStates();
    setG("aacp_circuit_open_count", states.filter((s) => s.state === "open").length);
  } catch {}

  // MCP
  try {
    setG("aacp_mcp_running", listMcpStatus().length);
  } catch {}
}

// -------------------- Prometheus Text Format --------------------
function stateToNum(state: string): number {
  switch (state) {
    case "closed": return 0;
    case "half_open": return 1;
    case "open": return 2;
    default: return -1;
  }
}

function promLines(): string[] {
  const lines: string[] = [];
  const add = (name: string, help: string, type: string, value: string) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
    lines.push(`${name} ${value}`);
  };

  add("aacp_gateway_requests_total", "Total gateway requests", "counter", String(getC("aacp_gateway_requests_total")));
  add("aacp_gateway_requests_success", "Successful gateway requests", "counter", String(getC("aacp_gateway_requests_success")));
  add("aacp_gateway_requests_failed", "Failed gateway requests", "counter", String(getC("aacp_gateway_requests_failed")));
  add("aacp_gateway_latency_ms_avg", "Average gateway latency in ms", "gauge", String(getG("aacp_gateway_latency_ms_avg")));
  add("aacp_circuit_open_count", "Number of providers with open circuit breaker", "gauge", String(getG("aacp_circuit_open_count")));
  add("aacp_mcp_running", "Number of running MCP subprocesses", "gauge", String(getG("aacp_mcp_running")));

  // Per-provider
  try {
    for (const p of listProviders()) {
      const circuit = listCircuitStates().find((c) => c.providerId === p.id);
      const quota = getProviderQuota(p.id);
      lines.push(`# HELP aacp_provider_${p.id}_state Circuit state (0=closed, 1=half_open, 2=open)`);
      lines.push(`# TYPE aacp_provider_${p.id}_state gauge`);
      lines.push(`aacp_provider_${p.id}_state ${circuit ? stateToNum(circuit.state) : 0}`);
      lines.push(`# HELP aacp_provider_${p.id}_cost_today Today's cost in USD`);
      lines.push(`# TYPE aacp_provider_${p.id}_cost_today gauge`);
      lines.push(`aacp_provider_${p.id}_cost_today ${quota.todayCost}`);
    }
  } catch {}

  return lines;
}

export function getMetrics(): string {
  refreshMetrics();
  return promLines().join("\n") + "\n";
}

export function getMetricsJson(): Record<string, unknown> {
  refreshMetrics();
  return {
    gateway_requests_total: getC("aacp_gateway_requests_total"),
    gateway_requests_success: getC("aacp_gateway_requests_success"),
    gateway_requests_failed: getC("aacp_gateway_requests_failed"),
    gateway_latency_ms_avg: getG("aacp_gateway_latency_ms_avg"),
    circuit_open_count: getG("aacp_circuit_open_count"),
    mcp_running: getG("aacp_mcp_running"),
  };
}

// -------------------- 自动刷新 --------------------
let _timer: NodeJS.Timeout | null = null;

export function startMetricsRefresh(intervalMs = 60_000): void {
  if (_timer) return;
  refreshMetrics();
  _timer = setInterval(refreshMetrics, intervalMs);
}

export function stopMetricsRefresh(): void {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}
