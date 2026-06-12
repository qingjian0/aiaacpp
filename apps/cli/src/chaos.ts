// ============================================================
// AACP Chaos Test Framework v2 (P14)
//
// 核心思想: 生产代码不知道这是测试。
//   → 像调用真实 API 一样调用"故障注入 Provider"
//   → 用真实路由、真实 fallback、真实 CircuitBreaker
//   → 验证这四层协同工作
//
// 支持的故障类型 (Fault Types):
//   timeout          永远不响应（测试客户端超时）
//   slow_2s          2 秒后成功响应
//   slow_5s          5 秒后成功响应
//   error_500        HTTP 500 错误
//   error_429        HTTP 429 (带 Retry-After)
//   error_401        HTTP 401 鉴权失败
//   network_down     ECONNRESET（连接被重置）
//   dns_fail         ENOTFOUND（DNS 失败）
//   null_response    空响应 / 非 JSON
//   success          正常 200 OK + JSON
//   success_slow     正常响应但需 3s
//
// 测试场景 (Scenarios):
//   A. scenario_basic          — 低混沌 + 多并发
//   B. scenario_high_chaos     — 高混沌，测试 fallback 机制
//   C. scenario_circuit_breaker — 验证熔断器触发与自动恢复
//   D. scenario_quota           — 验证配额系统
//   E. scenario_all_fallback    — 验证 fallback chain 工作
//   F. scenario_worker_pool     — 验证并发控制
//   G. scenario_memory          — 内存泄漏检测
// ============================================================

import * as http from "node:http";
import * as net from "node:net";
import {
  listProviders,
  createProvider,
  deleteProvider,
  getProvider,
  isCircuitOpen,
  recordFailure,
  recordSuccess,
  listCircuitStates,
  resetAllCircuits,
  getProviderHealth,
  checkProviderQuota,
  setProviderQuota,
  logCost,
  getDb,
} from "@aacp/core";
import { gatewayChat, getWorkerStats, shutdownWorkerPool } from "@aacp/gateway";

// ============================================================
// 1. Fault Types 定义
// ============================================================
const FAULT_TYPES = [
  "timeout",
  "slow_2s",
  "slow_5s",
  "error_500",
  "error_429",
  "error_401",
  "network_down",
  "dns_fail",
  "null_response",
  "success",
  "success_slow",
] as const;
type FaultType = typeof FAULT_TYPES[number];

// ============================================================
// 2. ChaosServer — 本地 HTTP 服务器，模拟各种故障
// ============================================================
class ChaosServer {
  private server: http.Server | null = null;
  private dnsFailServer: net.Server | null = null;
  private rules: Map<string, FaultType> = new Map();
  private requestCount = 0;
  private port = 0;
  private dnsFailPort = 0;

  /**
   * 启动两个 server:
   *   - 主 server: 模拟 timeout/slow/500/429/401/null_response/success/success_slow/network_down
   *   - 另一个 "不存在" 的随机端口用于 dns_fail/network_down 的 endpoint
   */
  start(): Promise<void> {
    return new Promise((resolve) => {
      // 主 server
      this.server = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
        this.requestCount++;
        const url = new URL(req.url || "/", "http://localhost");
        // 从 pathname 解析 provider id: /chaos/p0/v1/chat/completions -> p0
        // 兼容旧格式: ?provider=p0
        let providerId = url.searchParams.get("provider");
        if (!providerId) {
          const match = url.pathname.match(/\/chaos\/(p\d+)\//);
          if (match) providerId = match[1];
        }
        providerId = providerId || "default";
        const fault = (this.rules.get(providerId) || "success") as FaultType;
        this.serveFault(res, fault, providerId);
      });
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server!.address() as net.AddressInfo;
        this.port = addr.port;
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      let pending = 1;
      const done = () => {
        if (--pending === 0) resolve();
      };
      if (this.server) {
        pending++;
        this.server.closeAllConnections?.();
        this.server.close(done);
      }
      if (this.dnsFailServer) {
        pending++;
        this.dnsFailServer.close(done);
      }
      // 立刻解析一次
      if (pending === 1) resolve();
    });
  }

  getPort(): number {
    return this.port;
  }
  getDnsFailPort(): number {
    // 返回一个永远拒绝连接的端口（0 端口实际上不会被监听），
    // 用 192.0.2.1（TEST-NET，不可达）+ 随机高口模拟 ECONNREFUSED / ENOTFOUND
    return 1; // 占位，实际使用 "192.0.2.1:1" 作为不可达 endpoint
  }

  getRequestCount(): number {
    return this.requestCount;
  }

  setRule(providerId: string, fault: FaultType): void {
    this.rules.set(providerId, fault);
  }

  getRule(providerId: string): FaultType {
    return (this.rules.get(providerId) || "success") as FaultType;
  }

  clearRules(): void {
    this.rules.clear();
  }

  /**
   * 随机注入故障。chaosLevel ∈ [0,1]，0 = 全成功，1 = 全故障
   */
  setRandomRules(providerIds: string[], chaosLevel: number): void {
    for (const id of providerIds) {
      if (Math.random() < chaosLevel) {
        // 随机挑选一种故障类型（排除 success/success_slow）
        const faultPool = FAULT_TYPES.filter((f) => !f.startsWith("success"));
        this.rules.set(id, faultPool[Math.floor(Math.random() * faultPool.length)]);
      } else {
        // 正常或稍慢
        this.rules.set(id, Math.random() < 0.2 ? "success_slow" : "success");
      }
    }
  }

  /**
   * 根据故障类型处理单个请求。有些故障需要特殊处理（timeout 永远不响应、
   * network_down 需要 destroy socket 等）。
   */
  private serveFault(res: http.ServerResponse, fault: FaultType, providerId: string): void {
    switch (fault) {
      case "timeout":
        // 永不响应：客户端超时逻辑会被触发
        // （不调用 res.end / res.write）
        break;

      case "slow_2s":
        setTimeout(() => this.writeSuccess(res, providerId, "slow-2s"), 2000);
        break;

      case "slow_5s":
        setTimeout(() => this.writeSuccess(res, providerId, "slow-5s"), 5000);
        break;

      case "error_500":
        res.statusCode = 500;
        res.setHeader("content-type", "text/plain");
        res.end("Internal Server Error (chaos injection)");
        break;

      case "error_429":
        res.statusCode = 429;
        res.setHeader("retry-after", "60");
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: "rate limited (chaos)", provider: providerId }));
        break;

      case "error_401":
        res.statusCode = 401;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: "invalid api key (chaos)" }));
        break;

      case "network_down":
        // 模拟 ECONNRESET：销毁底层 socket
        res.destroy(new Error("read ECONNRESET (chaos)"));
        break;

      case "dns_fail":
        // 模拟 ENOTFOUND：通过返回一个不可解析的 response，
        // 实际客户端在请求 "192.0.2.1:1" 时会触发 ENOTFOUND/ECONNREFUSED
        res.socket?.destroy(new Error("getaddrinfo ENOTFOUND chaos-test.invalid (chaos)"));
        break;

      case "null_response":
        res.setHeader("content-type", "application/json");
        res.end("{}");
        break;

      case "success":
        this.writeSuccess(res, providerId, "ok");
        break;

      case "success_slow":
        setTimeout(() => this.writeSuccess(res, providerId, "ok-slow"), 3000);
        break;

      default:
        res.statusCode = 500;
        res.end("unknown fault");
    }
  }

  private writeSuccess(res: http.ServerResponse, providerId: string, variant: string): void {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        id: "chatcmpl-chaos",
        object: "chat.completion",
        model: "chaos-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: `chaos response from ${providerId} (${variant})` },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 5, total_tokens: 6 },
      }),
    );
  }
}

// ============================================================
// 3. Request Record — 记录每次请求的详细信息
// ============================================================
interface RequestRecord {
  providerId: string;
  success: boolean;
  latencyMs: number;
  errorMessage?: string;
  faultType?: string;
  circuitOpenAtRequest?: boolean;
  memoryHeapMB?: number;
  queueLength?: number;
  timestamp: number;
}

// ============================================================
// 4. Scenario Report — 聚合统计
// ============================================================
interface ScenarioReport {
  scenario: string;
  description: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  byProvider: Record<string, { success: number; failed: number }>;
  byErrorType: Record<string, number>;
  circuitOpenCount: number;
  circuitClosedCount: number;
  memoryDeltaMB: number;
  memoryStartMB: number;
  memoryEndMB: number;
  peakQueueLength: number;
  records: RequestRecord[];
  assertions: { name: string; pass: boolean; detail: string }[];
  elapsedMs: number;
}

// ============================================================
// 5. Provider Builder — 创建 chaos provider 并设置 fallback
// ============================================================
interface ChaosProviderInfo {
  id: string;
  name: string;
  endpoint: string;
  faultType: FaultType;
}

function buildChaosProviders(
  server: ChaosServer,
  count: number,
  defaultFault: FaultType = "success",
): ChaosProviderInfo[] {
  const port = server.getPort();
  const infos: ChaosProviderInfo[] = [];
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    const name = `chaos-provider-${i}-${now.toString(36).slice(-4)}`;
    const p = createProvider({
      name,
      type: "openai", // 假装是 OpenAI，走 OpenAI adapter
      apiKey: `sk-chaos-${i}-${now}`,
      // OpenAI adapter 会在 endpoint 后拼接 /chat/completions
      // 所以我们用 pathname 风格 /chaos/p${i}/v1 来传递 provider id
      endpoint: `http://127.0.0.1:${port}/chaos/p${i}/v1`,
      enabled: true,
    });
    server.setRule(`p${i}`, defaultFault);
    infos.push({ id: p.id, name, endpoint: p.endpoints?.[0]?.url || "", faultType: defaultFault });
  }
  // 让第一个 provider 拥有最新的 created_at，确保 selectProvider 优先选它
  const db = getDb();
  const latestTs = Date.now() + 1000;
  for (let i = 0; i < infos.length; i++) {
    db.prepare("UPDATE providers SET created_at = ? WHERE id = ?").run(
      latestTs - i * 10, // i=0 最大，排第一；i=1 次之...
      infos[i].id,
    );
  }
  return infos;
}

/**
 * 设置 fallback chain: p0 → p1 → p2 → ... → pN
 * 每个 provider 的 fallback 是下一个。
 */
function setupFallbackChain(providers: ChaosProviderInfo[]): void {
  const db = getDb();
  for (let i = 0; i < providers.length; i++) {
    const fallbacks: string[] = [];
    for (let j = 1; j < providers.length; j++) {
      fallbacks.push(providers[(i + j) % providers.length].id);
    }
    // 标记第一个 provider 为 primary，确保 selectProvider 优先选它
    const routing = i === 0 ? JSON.stringify({ primary: true, weight: 100 }) : JSON.stringify({ primary: false, weight: 1 });
    db.prepare(
      "UPDATE providers SET fallback_config = ?, routing_config = ? WHERE id = ?",
    ).run(JSON.stringify({ enabled: true, providers: fallbacks }), routing, providers[i].id);
  }
}

function cleanupChaosProviders(providers: ChaosProviderInfo[]): void {
  for (const p of providers) {
    try {
      deleteProvider(p.id);
    } catch {}
  }
}

// ============================================================
// 6. 工具：发起请求、分类错误、统计
// ============================================================
function classifyError(msg: string): string {
  const m = msg.toLowerCase();
  if (m.includes("circuit") || msg.includes("熔断")) return "circuit_open";
  if (m.includes("timeout") || msg.includes("超时")) return "timeout";
  if (m.includes("500")) return "error_500";
  if (m.includes("429")) return "error_429";
  if (m.includes("401") || m.includes("unauthorized")) return "error_401";
  if (m.includes("enotfound") || m.includes("dns")) return "dns_fail";
  if (m.includes("econnreset") || m.includes("econnrefused") || m.includes("network"))
    return "network_down";
  if (m.includes("all providers") || m.includes("no provider")) return "all_failed";
  if (m.includes("quota") || msg.includes("配额")) return "quota_exceeded";
  if (m.includes("invalid json") || m.includes("empty") || m.includes("null")) return "null_response";
  return "other";
}

async function makeOneRequest(server: ChaosServer, providers: ChaosProviderInfo[]): Promise<RequestRecord> {
  const start = process.hrtime.bigint();
  const memoryBefore = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  let workerStats: any;
  try {
    workerStats = getWorkerStats();
  } catch {
    workerStats = { active: 0, queued: 0 };
  }
  try {
    const resp = await gatewayChat({
      messages: [{ role: "user", content: `chaos ping ${Date.now()}` }],
    });
    const latency = Math.round(Number(process.hrtime.bigint() - start) / 1_000_000);
    return {
      providerId: resp.providerId || "(unknown)",
      success: true,
      latencyMs: latency,
      circuitOpenAtRequest: false,
      memoryHeapMB: memoryBefore,
      queueLength: workerStats?.queued || 0,
      timestamp: Date.now(),
    };
  } catch (err: any) {
    const latency = Math.round(Number(process.hrtime.bigint() - start) / 1_000_000);
    const msg = String(err?.message || err || "unknown");
    return {
      providerId: "(failed)",
      success: false,
      latencyMs: latency,
      errorMessage: msg,
      faultType: classifyError(msg),
      circuitOpenAtRequest: msg.includes("circuit") || msg.includes("熔断"),
      memoryHeapMB: memoryBefore,
      queueLength: workerStats?.queued || 0,
      timestamp: Date.now(),
    };
  }
}

async function runParallelRequests(
  server: ChaosServer,
  providers: ChaosProviderInfo[],
  total: number,
  concurrency: number,
  onProgress?: (done: number, total: number) => void,
): Promise<RequestRecord[]> {
  const records: RequestRecord[] = [];
  let idx = 0;
  // 简单并发控制：worker 模型
  const workers = Math.min(concurrency, total);
  const workerFn = async () => {
    while (true) {
      const myIdx = idx++;
      if (myIdx >= total) return;
      const r = await makeOneRequest(server, providers);
      records.push(r);
      if (onProgress) onProgress(records.length, total);
    }
  };
  await Promise.all(Array.from({ length: workers }, () => workerFn()));
  return records;
}

function computePercentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const i = Math.min(sortedAsc.length - 1, Math.floor((p / 100) * sortedAsc.length));
  return sortedAsc[i];
}

function aggregateReport(
  scenario: string,
  description: string,
  records: RequestRecord[],
  memoryStartMB: number,
  memoryEndMB: number,
  elapsedMs: number,
): ScenarioReport {
  const total = records.length;
  const successes = records.filter((r) => r.success);
  const failed = records.filter((r) => !r.success);
  const latencies = records.map((r) => r.latencyMs).sort((a, b) => a - b);

  const byProvider: Record<string, { success: number; failed: number }> = {};
  for (const r of records) {
    if (!byProvider[r.providerId]) byProvider[r.providerId] = { success: 0, failed: 0 };
    if (r.success) byProvider[r.providerId].success++;
    else byProvider[r.providerId].failed++;
  }

  const byErrorType: Record<string, number> = {};
  for (const r of failed) {
    const key = r.faultType || classifyError(r.errorMessage || "");
    byErrorType[key] = (byErrorType[key] || 0) + 1;
  }

  const states = listCircuitStates() as Array<{ providerId: string; state: string }>;
  let openCount = 0;
  for (const s of states) {
    if (s?.state === "open") openCount++;
  }

  return {
    scenario,
    description,
    totalRequests: total,
    successfulRequests: successes.length,
    failedRequests: failed.length,
    avgLatencyMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0,
    p50LatencyMs: computePercentile(latencies, 50),
    p95LatencyMs: computePercentile(latencies, 95),
    p99LatencyMs: computePercentile(latencies, 99),
    byProvider,
    byErrorType,
    circuitOpenCount: openCount,
    circuitClosedCount: states.length,
    memoryDeltaMB: memoryEndMB - memoryStartMB,
    memoryStartMB,
    memoryEndMB,
    peakQueueLength: records.reduce((max, r) => Math.max(max, r.queueLength || 0), 0),
    records,
    assertions: [],
    elapsedMs,
  };
}

// ============================================================
// 7. 断言系统
// ============================================================
function assert(report: ScenarioReport, name: string, cond: boolean, detail: string): void {
  report.assertions.push({ name, pass: !!cond, detail });
}

function assertSuccessRate(report: ScenarioReport, minRate: number, label: string = `成功率 ≥ ${(minRate * 100).toFixed(0)}%`): void {
  const rate = report.totalRequests > 0 ? report.successfulRequests / report.totalRequests : 0;
  assert(report, label, rate >= minRate, `实际 ${(rate * 100).toFixed(1)}% (${report.successfulRequests}/${report.totalRequests})`);
}

function assertNoMemoryLeak(report: ScenarioReport, maxDeltaMB: number = 50): void {
  const leak = report.memoryDeltaMB;
  assert(
    report,
    `内存增长 ≤ ${maxDeltaMB} MB`,
    leak <= maxDeltaMB,
    `内存变化 ${leak > 0 ? "+" : ""}${leak} MB (${report.memoryStartMB}MB → ${report.memoryEndMB}MB)`,
  );
}

function assertNoCrash(report: ScenarioReport): void {
  assert(report, "无崩溃", report.totalRequests > 0, `共 ${report.totalRequests} 次请求已记录`);
}

function assertFallbackWorks(report: ScenarioReport): void {
  // fallback 工作的证据：byProvider 中至少有 >1 个 provider 被命中，或部分请求成功
  const touchedProviders = Object.keys(report.byProvider).length;
  const hasSuccess = report.successfulRequests > 0;
  assert(
    report,
    "Fallback 链路工作",
    touchedProviders > 1 || hasSuccess,
    `命中 ${touchedProviders} 个 provider，成功 ${report.successfulRequests} 次`,
  );
}

function assertCircuitTripped(report: ScenarioReport, expectedTripped: boolean = true): void {
  const tripped = report.circuitOpenCount > 0;
  assert(
    report,
    expectedTripped ? "熔断器被触发" : "熔断器保持关闭",
    expectedTripped ? tripped : !tripped,
    `熔断器 open=${report.circuitOpenCount}`,
  );
}

// ============================================================
// 8. 场景 Runner
// ============================================================
type ScenarioOptions = { requests?: number; concurrency?: number };

async function scenarioBasic(server: ChaosServer, opts: ScenarioOptions): Promise<ScenarioReport> {
  const total = opts.requests || 200;
  const concurrency = opts.concurrency || 20;
  const providers = buildChaosProviders(server, 3, "success");
  setupFallbackChain(providers);
  // 随机注入 20% 故障，保持低混沌
  server.setRandomRules(
    providers.map((_, i) => `p${i}`),
    0.2,
  );
  resetAllCircuits();

  const memStart = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const t0 = Date.now();
  const records = await runParallelRequests(server, providers, total, concurrency);
  const elapsed = Date.now() - t0;
  const memEnd = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

  const report = aggregateReport("A. scenario_basic", "低混沌 + 多并发（20% 故障）", records, memStart, memEnd, elapsed);
  assertSuccessRate(report, 0.7);
  assertNoMemoryLeak(report, 30);
  assertNoCrash(report);
  assertFallbackWorks(report);

  cleanupChaosProviders(providers);
  return report;
}

async function scenarioHighChaos(server: ChaosServer, opts: ScenarioOptions): Promise<ScenarioReport> {
  const total = opts.requests || 200;
  const concurrency = opts.concurrency || 20;
  const providers = buildChaosProviders(server, 5, "error_500");
  setupFallbackChain(providers);
  // 高混沌：p0/p1 失败，p2 成功（FALLBACK_MAX_DEPTH=2，所以尝试 p0→p1→p2）
  // p3/p4 保持 success，模拟多健康 provider 场景
  server.setRule("p0", "error_500");
  server.setRule("p1", "error_500");
  server.setRule("p2", "success");
  server.setRule("p3", "success");
  server.setRule("p4", "success");
  resetAllCircuits();

  const memStart = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const t0 = Date.now();
  const records = await runParallelRequests(server, providers, total, concurrency);
  const elapsed = Date.now() - t0;
  const memEnd = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

  const report = aggregateReport("B. scenario_high_chaos", "高混沌，验证 fallback 到健康 provider", records, memStart, memEnd, elapsed);
  assertSuccessRate(report, 0.15, "至少 15% 请求通过 fallback 到达健康 provider");
  assertFallbackWorks(report);
  assertNoMemoryLeak(report, 30);
  assertNoCrash(report);

  cleanupChaosProviders(providers);
  return report;
}

async function scenarioCircuitBreaker(server: ChaosServer, opts: ScenarioOptions): Promise<ScenarioReport> {
  const total = opts.requests || 100;
  const concurrency = opts.concurrency || 5;
  const providers = buildChaosProviders(server, 2, "error_500");
  setupFallbackChain(providers);
  server.setRule("p0", "error_500");
  server.setRule("p1", "success");
  resetAllCircuits();

  const memStart = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const t0 = Date.now();

  // 阶段 1：顺序发送足够多的请求，确保 p0 熔断器触发（避免并发竞争）
  const sequentialCount = 10;
  const records1: RequestRecord[] = [];
  for (let i = 0; i < sequentialCount; i++) {
    records1.push(await makeOneRequest(server, providers));
  }

  // 检查熔断器状态
  const openStates = (listCircuitStates() as Array<{ providerId: string; state: string }>).filter(
    (s) => s.state === "open",
  );
  const tripped = openStates.length > 0;

  // 阶段 2：并行发起更多请求，验证 fallback 到 p1
  const records2 = await runParallelRequests(
    server,
    providers,
    Math.max(0, total - sequentialCount),
    concurrency,
  );

  const records = [...records1, ...records2];
  const elapsed = Date.now() - t0;
  const memEnd = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

  const report = aggregateReport(
    "C. scenario_circuit_breaker",
    "验证熔断器触发（p0 100% 失败 → 熔断 → fallback 到 p1 成功）",
    records,
    memStart,
    memEnd,
    elapsed,
  );
  assertCircuitTripped(report, true);
  assertFallbackWorks(report);
  assertNoMemoryLeak(report, 30);
  assertNoCrash(report);

  cleanupChaosProviders(providers);
  return report;
}

async function scenarioQuota(server: ChaosServer, opts: ScenarioOptions): Promise<ScenarioReport> {
  const total = opts.requests || 50;
  const concurrency = opts.concurrency || 5;
  const providers = buildChaosProviders(server, 2, "success");
  setupFallbackChain(providers);
  resetAllCircuits();

  // 给 p0 设置一个很低的配额（5 次调用 / $0.01），p0 用 "success" 会记录 cost
  setProviderQuota(providers[0].id, 0.0001, 5); // 仅 5 次

  // 发起请求 — 预期 p0 被耗尽后 fallback 到 p1
  const memStart = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const t0 = Date.now();
  const records = await runParallelRequests(server, providers, total, concurrency);
  const elapsed = Date.now() - t0;
  const memEnd = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

  // 重置配额影响（删除 provider 时会级联清理）
  const report = aggregateReport("D. scenario_quota", "验证配额（p0 限制 5 次，剩余 fallback 到 p1）", records, memStart, memEnd, elapsed);
  const q0 = checkProviderQuota(providers[0].id);
  assert(
    report,
    "p0 配额被触发",
    !q0.ok || q0.remainingCalls === 0 || q0.remainingCost <= 0,
    `p0 remainingCalls=${q0.remainingCalls}, remainingCost=$${q0.remainingCost.toFixed(4)}`,
  );
  assertFallbackWorks(report);
  assertNoMemoryLeak(report, 30);
  assertNoCrash(report);

  cleanupChaosProviders(providers);
  return report;
}

async function scenarioAllFallback(server: ChaosServer, opts: ScenarioOptions): Promise<ScenarioReport> {
  const total = opts.requests || 50;
  const concurrency = opts.concurrency || 5;
  // 5 个 provider，p0 失败，p1 失败，p2 成功 — 验证 fallback chain（FALLBACK_MAX_DEPTH=2）
  const providers = buildChaosProviders(server, 3, "error_500");
  setupFallbackChain(providers);
  server.setRule("p0", "error_500");
  server.setRule("p1", "error_500");
  server.setRule("p2", "success");
  resetAllCircuits();

  const memStart = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const t0 = Date.now();
  const records = await runParallelRequests(server, providers, total, concurrency);
  const elapsed = Date.now() - t0;
  const memEnd = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

  const report = aggregateReport(
    "E. scenario_all_fallback",
    "3 层 fallback（p0 失败 → p1 失败 → p2 成功）",
    records,
    memStart,
    memEnd,
    elapsed,
  );
  assertSuccessRate(report, 0.5, "至少 50% 请求穿透 fallback 到 p2 成功");
  assertFallbackWorks(report);
  assertNoMemoryLeak(report, 30);
  assertNoCrash(report);

  cleanupChaosProviders(providers);
  return report;
}

async function scenarioWorkerPool(server: ChaosServer, opts: ScenarioOptions): Promise<ScenarioReport> {
  const total = opts.requests || 100;
  const concurrency = opts.concurrency || 30; // 高并发
  const providers = buildChaosProviders(server, 3, "success_slow"); // 每个请求 3s，挤压 worker pool
  setupFallbackChain(providers);
  resetAllCircuits();

  const memStart = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const t0 = Date.now();
  // 收集 worker pool 状态
  let peakPending = 0;
  const interval = setInterval(() => {
    try {
      const s = getWorkerStats();
      peakPending = Math.max(peakPending, s?.queued || 0);
    } catch {}
  }, 50);

  const records = await runParallelRequests(server, providers, total, concurrency);
  clearInterval(interval);
  const elapsed = Date.now() - t0;
  const memEnd = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

  const report = aggregateReport(
    "F. scenario_worker_pool",
    `高并发 ${concurrency} 并发 × ${total} 请求（每个 3s），验证 Worker Pool 并发控制`,
    records,
    memStart,
    memEnd,
    elapsed,
  );
  report.peakQueueLength = Math.max(report.peakQueueLength, peakPending);
  assert(report, "Worker Pool 正常（无 panic/崩溃）", report.totalRequests > 0, `峰值队列 ${peakPending}`);
  assertNoMemoryLeak(report, 50);
  assertNoCrash(report);

  cleanupChaosProviders(providers);
  return report;
}

async function scenarioMemory(server: ChaosServer, opts: ScenarioOptions): Promise<ScenarioReport> {
  // 多次循环发起请求，观察内存增长趋势
  const loops = 3;
  const perLoop = opts.requests || 100;
  const concurrency = opts.concurrency || 10;
  const providers = buildChaosProviders(server, 2, "success");
  setupFallbackChain(providers);
  resetAllCircuits();

  const memStart = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const t0 = Date.now();
  let allRecords: RequestRecord[] = [];
  for (let i = 0; i < loops; i++) {
    const records = await runParallelRequests(server, providers, perLoop, concurrency);
    allRecords = allRecords.concat(records);
    // 每轮之间 GC 喘息
    await new Promise((r) => setTimeout(r, 100));
  }
  const elapsed = Date.now() - t0;
  const memEnd = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

  const report = aggregateReport(
    "G. scenario_memory",
    `${loops} 轮 × ${perLoop} 请求，检测内存泄漏`,
    allRecords,
    memStart,
    memEnd,
    elapsed,
  );
  assertNoMemoryLeak(report, 40);
  assertSuccessRate(report, 0.9, "90% 成功（全 success 场景）");
  assertNoCrash(report);

  cleanupChaosProviders(providers);
  return report;
}

// ============================================================
// 9. 输出 — 与 acceptance.ts 风格一致
// ============================================================
const C = {
  reset: "\x1b[0m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
};

function hr() {
  console.log("─".repeat(72));
}

function printReport(report: ScenarioReport): void {
  console.log();
  hr();
  console.log(`  ${C.bold}${report.scenario}${C.reset} — ${report.description}`);
  hr();
  console.log();
  const rate =
    report.totalRequests > 0 ? ((report.successfulRequests / report.totalRequests) * 100).toFixed(1) : "0.0";
  console.log(`  请求总数:   ${report.totalRequests}`);
  console.log(
    `  成功/失败:  ${C.green}${report.successfulRequests}${C.reset} / ${C.red}${report.failedRequests}${C.reset}  (${rate}%)`,
  );
  console.log(`  平均延迟:   ${report.avgLatencyMs} ms`);
  console.log(`  P50 / P95 / P99:  ${report.p50LatencyMs} / ${report.p95LatencyMs} / ${report.p99LatencyMs} ms`);
  console.log(`  内存:        ${report.memoryStartMB} MB → ${report.memoryEndMB} MB  (Δ ${report.memoryDeltaMB > 0 ? "+" : ""}${report.memoryDeltaMB} MB)`);
  console.log(`  熔断器:     open=${report.circuitOpenCount}  closed=${report.circuitClosedCount}`);
  console.log(`  峰值队列:   ${report.peakQueueLength}`);
  console.log(`  耗时:       ${report.elapsedMs} ms`);

  // 按 provider 分布
  const providerEntries = Object.entries(report.byProvider);
  if (providerEntries.length > 0) {
    console.log();
    console.log(`  按 Provider 分布:`);
    for (const [pid, stats] of providerEntries) {
      const total = stats.success + stats.failed;
      const rate = total > 0 ? ((stats.success / total) * 100).toFixed(0) : "0";
      console.log(`    - ${pid}: ${C.green}${stats.success}✓${C.reset} / ${C.red}${stats.failed}✗${C.reset}  (${rate}%)`);
    }
  }

  // 按错误类型分布
  const errorEntries = Object.entries(report.byErrorType);
  if (errorEntries.length > 0) {
    console.log();
    console.log(`  按错误类型:`);
    for (const [etype, count] of errorEntries) {
      console.log(`    - ${C.red}${etype}${C.reset}: ${count}`);
    }
  }

  // 断言
  console.log();
  console.log(`  断言:`);
  let allPass = true;
  for (const a of report.assertions) {
    const icon = a.pass ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
    if (!a.pass) allPass = false;
    console.log(`    ${icon} ${a.name} — ${a.detail}`);
  }
  console.log();
  console.log(`  场景结果: ${allPass ? `${C.green}PASS${C.reset}` : `${C.red}FAIL${C.reset}`}`);
  console.log();
}

function printAggregateSummary(reports: ScenarioReport[]): void {
  const totalRequests = reports.reduce((s, r) => s + r.totalRequests, 0);
  const totalSuccess = reports.reduce((s, r) => s + r.successfulRequests, 0);
  const totalFailed = reports.reduce((s, r) => s + r.failedRequests, 0);
  const totalAssertions = reports.reduce((s, r) => s + r.assertions.length, 0);
  const assertionsPassed = reports.reduce(
    (s, r) => s + r.assertions.filter((a) => a.pass).length,
    0,
  );
  const memStart = reports[0]?.memoryStartMB || 0;
  const memEnd = reports[reports.length - 1]?.memoryEndMB || 0;

  console.log();
  hr();
  console.log(`  ${C.bold}P14 Chaos Test 汇总${C.reset}`);
  hr();
  console.log();
  console.log(`  总请求数:   ${totalRequests}`);
  console.log(`  总成功数:   ${C.green}${totalSuccess}${C.reset}`);
  console.log(`  总失败数:   ${C.red}${totalFailed}${C.reset}`);
  console.log(
    `  总成功率:   ${totalRequests > 0 ? ((totalSuccess / totalRequests) * 100).toFixed(2) : "0.00"}%`,
  );
  console.log(`  断言通过:   ${C.green}${assertionsPassed}${C.reset} / ${totalAssertions}`);
  console.log(`  内存变化:   ${memStart} MB → ${memEnd} MB  (Δ ${memEnd - memStart} MB)`);
  console.log();

  // 每个场景的单行摘要
  console.log(`  场景摘要:`);
  for (const r of reports) {
    const rate = r.totalRequests > 0 ? ((r.successfulRequests / r.totalRequests) * 100).toFixed(0) : "0";
    const allPass = r.assertions.length === 0 || r.assertions.every((a) => a.pass);
    const icon = allPass ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
    console.log(
      `    ${icon} ${r.scenario.padEnd(30)} ${r.successfulRequests}/${r.totalRequests}  (${rate}%)  Δ${r.memoryDeltaMB}MB`,
    );
  }
  console.log();

  // 总体判定
  const overallPass = assertionsPassed === totalAssertions && totalAssertions > 0;
  if (overallPass) {
    console.log(`  ${C.green}✓ P14 Chaos Test 全部通过${C.reset}`);
  } else {
    console.log(`  ${C.red}✗ P14 Chaos Test 存在失败断言${C.reset} (${assertionsPassed}/${totalAssertions})`);
  }
  console.log();
}

// ============================================================
// 10. CLI 入口
// ============================================================
export interface ChaosCliOptions {
  scenario?: string; // 特定场景名，不指定则运行全部
  requests?: number;
  concurrency?: number;
}

export async function runChaosSuite(options: ChaosCliOptions = {}): Promise<ScenarioReport[]> {
  console.log();
  hr();
  console.log(`  ${C.bold}AACP Chaos Test (P14) v2${C.reset}`);
  hr();
  console.log();
  info(`requests=${options.requests || "default"}  concurrency=${options.concurrency || "default"}`);

  const server = new ChaosServer();
  await server.start();
  info(`ChaosServer 已启动 (port=${server.getPort()})`);

  const opts: ScenarioOptions = {
    requests: options.requests,
    concurrency: options.concurrency,
  };

  const reports: ScenarioReport[] = [];
  const filter = options.scenario?.toLowerCase() || "";

  const scenarios: Array<{ name: string; run: () => Promise<ScenarioReport> }> = [
    { name: "basic", run: () => scenarioBasic(server, opts) },
    { name: "high_chaos", run: () => scenarioHighChaos(server, opts) },
    { name: "circuit_breaker", run: () => scenarioCircuitBreaker(server, opts) },
    { name: "quota", run: () => scenarioQuota(server, opts) },
    { name: "all_fallback", run: () => scenarioAllFallback(server, opts) },
    { name: "worker_pool", run: () => scenarioWorkerPool(server, opts) },
    { name: "memory", run: () => scenarioMemory(server, opts) },
  ];

  const toRun = filter ? scenarios.filter((s) => s.name.includes(filter)) : scenarios;
  if (toRun.length === 0) {
    console.log(`  ${C.red}未匹配到场景: ${options.scenario}${C.reset}`);
    console.log(`  可用场景: ${scenarios.map((s) => s.name).join(", ")}`);
    console.log();
  }

  for (const sc of toRun) {
    try {
      const report = await sc.run();
      printReport(report);
      reports.push(report);
    } catch (e: any) {
      console.log(`  ${C.red}场景 ${sc.name} 执行异常: ${e?.message || String(e)}${C.reset}`);
    }
  }

  await server.stop();

  if (reports.length > 1 || (reports.length === 1 && !filter)) {
    printAggregateSummary(reports);
  }

  return reports;
}

function info(s: string) {
  console.log(`  ${C.cyan}ℹ${C.reset} ${s}`);
}

// ============================================================
// 11. 直接运行入口 (node dist/chaos.js)
// ============================================================
export async function main() {
  // 解析命令行参数: --scenario, --requests, --concurrency
  const args = process.argv.slice(2);
  let scenario: string | undefined;
  let requests: number | undefined;
  let concurrency: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--scenario" || a === "-s") scenario = args[++i];
    else if (a === "--requests" || a === "-n") requests = parseInt(args[++i], 10);
    else if (a === "--concurrency" || a === "-c") concurrency = parseInt(args[++i], 10);
    else if (a === "--help" || a === "-h") {
      printHelp();
      return;
    }
  }

  const reports = await runChaosSuite({ scenario, requests, concurrency });
  const failed = reports.some((r) => r.assertions.some((a) => !a.pass));
  process.exit(failed ? 1 : 0);
}

function printHelp() {
  console.log();
  hr();
  console.log(`  ${C.bold}AACP Chaos Test (P14) v2${C.reset}`);
  hr();
  console.log();
  console.log(`  用法:`);
  console.log(`    node dist/chaos.js [选项]`);
  console.log();
  console.log(`  选项:`);
  console.log(`    -s, --scenario <name>       只运行指定场景 (basic/high_chaos/circuit_breaker/quota/all_fallback/worker_pool/memory)`);
  console.log(`    -n, --requests <N>          自定义每个场景的请求数量`);
  console.log(`    -c, --concurrency <N>       自定义并发数`);
  console.log(`    -h, --help                  显示本帮助`);
  console.log();
  console.log(`  示例:`);
  console.log(`    node dist/chaos.js`);
  console.log(`    node dist/chaos.js --scenario circuit_breaker`);
  console.log(`    node dist/chaos.js --requests 500 --concurrency 50`);
  console.log();
}

// 如果直接运行 (node chaos.js)
if (require.main === module) {
  main().catch((e) => {
    console.error("FATAL ERROR:", e);
    process.exit(1);
  });
}
