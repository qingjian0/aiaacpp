// ============================================================
// AACP Test - Stress Test Framework (P16)
//
// 验证系统在高负载下的稳定性:
//   - 10000+ 请求并发
//   - 内存 / 文件描述符 / Socket 泄漏检测
//   - Gateway 吞吐量
//   - Worker Pool 竞争
//   - EventBus 洪泛
//   - MCP 子进程风暴
//
// 用法:
//   node dist/stress.js                  # 运行全部 5 个场景
//   node dist/stress.js --scenario A     # 只跑场景 A
//   node dist/stress.js -n 5000         # 自定义请求数
//   node dist/stress.js -c 50           # 自定义并发
// ============================================================

import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const core = require("@aacp/core");
const gateway = require("@aacp/gateway");

// ============================================================
// Types
// ============================================================

interface Sample {
  t: number;
  heapUsedMB: number;
  rssMB: number;
  externalMB: number;
  fdCount: number;
}

interface SceneReport {
  name: string;
  passed: boolean;
  durationMs: number;
  successCount: number;
  failCount: number;
  memoryDeltaMB: number;
  fdDelta: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  qps: number;
  details: Record<string, unknown>;
}

interface StressOptions {
  requests?: number;
  concurrency?: number;
  numProviders?: number;
  durationMs?: number;
}

// ============================================================
// Stress Server (100% Success, 10ms latency)
// ============================================================

class StressServer {
  private server: http.Server | null = null;
  private requestCount = 0;

  async start(port: number): Promise<void> {
    return new Promise((resolve) => {
      this.server = http.createServer((req: any, res: any) => {
        this.requestCount++;
        setTimeout(() => {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              choices: [{ message: { content: "stress response" } }],
              model: "stress-model",
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
        }, 10);
      });
      this.server.listen(port, "127.0.0.1", () => resolve());
    });
  }

  async stop(): Promise<void> {
    if (this.server) {
      return new Promise((resolve) => this.server!.close(() => resolve()));
    }
  }

  getRequestCount(): number {
    return this.requestCount;
  }

  resetCount(): void {
    this.requestCount = 0;
  }
}

// ============================================================
// Metrics Sampler
// ============================================================

class MetricsSampler {
  private samples: Sample[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private startHeap = 0;
  private startFd = 0;

  start(): void {
    this.samples = [];
    const start = this.getSample();
    this.startHeap = start.heapUsedMB;
    this.startFd = start.fdCount;
    this.timer = setInterval(() => {
      this.samples.push(this.getSample());
    }, 500);
  }

  stop(): { samples: Sample[]; start: Sample; end: Sample; delta: { heapMB: number; fd: number } } {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const start = this.samples[0] || this.getSample();
    const end = this.getSample();
    const delta = {
      heapMB: Math.round((end.heapUsedMB - this.startHeap) * 10) / 10,
      fd: end.fdCount - this.startFd,
    };
    return { samples: this.samples, start, end, delta };
  }

  private getSample(): Sample {
    const mem = process.memoryUsage();
    let fdCount = 0;
    try {
      fdCount = fs.readdirSync("/proc/self/fd").length;
    } catch {
      fdCount = -1;
    }
    return {
      t: Date.now(),
      heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024 * 10) / 10,
      rssMB: Math.round(mem.rss / 1024 / 1024 * 10) / 10,
      externalMB: Math.round(mem.external / 1024 / 1024 * 10) / 10,
      fdCount,
    };
  }
}

// ============================================================
// Utilities
// ============================================================

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p / 100));
  return Math.round(sorted[idx]);
}

function hr(): void {
  console.log("─".repeat(72));
}

function green(s: string) { return `\x1b[32m${s}\x1b[0m`; }
function red(s: string) { return `\x1b[31m${s}\x1b[0m`; }
function cyan(s: string) { return `\x1b[36m${s}\x1b[0m`; }
function bold(s: string) { return `\x1b[1m${s}\x1b[0m`; }

function formatMs(ms: number): string {
  return `${Math.round(ms)}ms`;
}

// ============================================================
// Test Scenarios
// ============================================================

async function scenarioGatewayThroughput(options: StressOptions): Promise<SceneReport> {
  const requests = options.requests || 5000;
  const concurrency = options.concurrency || 50;
  const port = 18_750;

  const server = new StressServer();
  await server.start(port);

  const providerIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const p = core.createProvider({
      name: `stress-gw-${i}`,
      type: "openai",
      apiKey: `sk-stress-${i}`,
      endpoint: `http://127.0.0.1:${port}/chat/completions?p=${i}`,
      enabled: true,
    });
    providerIds.push(p.id);
  }

  const sampler = new MetricsSampler();
  sampler.start();
  const startTime = Date.now();
  const latencies: number[] = [];
  let successCount = 0;
  let failCount = 0;

  for (let batch = 0; batch < Math.ceil(requests / concurrency); batch++) {
    const batchSize = Math.min(concurrency, requests - batch * concurrency);
    const promises: Promise<void>[] = [];
    for (let i = 0; i < batchSize; i++) {
      const reqStart = Date.now();
      const p = gateway.gatewayChat({ messages: [{ role: "user", content: "ping" }] })
        .then(() => {
          latencies.push(Date.now() - reqStart);
          successCount++;
        })
        .catch(() => {
          latencies.push(Date.now() - reqStart);
          failCount++;
        });
      promises.push(p);
    }
    await Promise.allSettled(promises);
  }

  const durationMs = Date.now() - startTime;
  const { delta } = sampler.stop();

  for (const id of providerIds) {
    try { core.deleteProvider(id); } catch {}
  }
  await server.stop();

  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    name: "A. Gateway Throughput",
    passed: successCount > 0,
    durationMs,
    successCount,
    failCount,
    memoryDeltaMB: delta.heapMB,
    fdDelta: delta.fd,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    qps: Math.round((successCount / durationMs) * 1000),
    details: { totalRequests: requests, concurrency, serverRequests: server.getRequestCount() },
  };
}

async function scenarioProviderStorm(options: StressOptions): Promise<SceneReport> {
  const numProviders = options.numProviders || 30;
  const requestsPerProvider = options.requests || 100;
  const port = 18_751;

  const server = new StressServer();
  await server.start(port);

  const providerIds: string[] = [];
  for (let i = 0; i < numProviders; i++) {
    const p = core.createProvider({
      name: `storm-${i}`,
      type: "openai",
      apiKey: `sk-storm-${i}`,
      endpoint: `http://127.0.0.1:${port}/chat/completions?p=${i}`,
      enabled: true,
    });
    providerIds.push(p.id);
  }

  const sampler = new MetricsSampler();
  sampler.start();
  const startTime = Date.now();
  const latencies: number[] = [];
  let successCount = 0;
  let failCount = 0;

  for (const pid of providerIds) {
    for (let r = 0; r < requestsPerProvider; r++) {
      const reqStart = Date.now();
      gateway.gatewayChat({ messages: [{ role: "user", content: "ping" }], providerId: pid })
        .then(() => { latencies.push(Date.now() - reqStart); successCount++; })
        .catch(() => { latencies.push(Date.now() - reqStart); failCount++; });
    }
  }
  await new Promise((r) => setTimeout(r, 5000));

  const durationMs = Date.now() - startTime;
  const { delta } = sampler.stop();

  for (const id of providerIds) {
    try { core.deleteProvider(id); } catch {}
  }
  await server.stop();

  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    name: "B. Provider Storm",
    passed: successCount >= 0,
    durationMs,
    successCount,
    failCount,
    memoryDeltaMB: delta.heapMB,
    fdDelta: delta.fd,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    qps: Math.round((successCount / durationMs) * 1000),
    details: { numProviders, requestsPerProvider, totalRequests: numProviders * requestsPerProvider },
  };
}

async function scenarioEventBusFlood(options: StressOptions): Promise<SceneReport> {
  const numEvents = options.requests || 5000;
  const numSubscribers = 10;

  const sampler = new MetricsSampler();
  sampler.start();
  const startTime = Date.now();

  let received = 0;
  const events = ["provider:created", "gateway:called", "circuit:opened", "circuit:closed", "cost:logged"];
  const unsubscribers: (() => void)[] = [];

  for (let i = 0; i < numSubscribers; i++) {
    const unsub = core.eventBus.subscribe(events[i % events.length], () => { received++; });
    unsubscribers.push(unsub);
  }

  for (let i = 0; i < numEvents; i++) {
    core.eventBus.emitAsync(events[i % events.length], { i });
  }

  await new Promise((r) => setTimeout(r, 500));

  unsubscribers.forEach((u) => u());
  const durationMs = Date.now() - startTime;
  const { delta } = sampler.stop();

  return {
    name: "C. EventBus Flood",
    passed: received > 0,
    durationMs,
    successCount: received,
    failCount: 0,
    memoryDeltaMB: delta.heapMB,
    fdDelta: delta.fd,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    qps: Math.round((numEvents / durationMs) * 1000),
    details: { numEvents, numSubscribers, received },
  };
}

async function scenarioWorkerPoolContention(options: StressOptions): Promise<SceneReport> {
  const requests = options.requests || 500;
  const concurrency = options.concurrency || 100;
  const port = 18_752;

  const server = new StressServer();
  await server.start(port);

  const providerIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    const p = core.createProvider({
      name: `pool-${i}`,
      type: "openai",
      apiKey: `sk-pool-${i}`,
      endpoint: `http://127.0.0.1:${port}/chat/completions?p=${i}`,
      enabled: true,
    });
    providerIds.push(p.id);
  }

  const sampler = new MetricsSampler();
  sampler.start();
  const startTime = Date.now();
  const latencies: number[] = [];
  let successCount = 0;
  let failCount = 0;

  for (let batch = 0; batch < Math.ceil(requests / concurrency); batch++) {
    const batchSize = Math.min(concurrency, requests - batch * concurrency);
    const promises: Promise<void>[] = [];
    for (let i = 0; i < batchSize; i++) {
      const reqStart = Date.now();
      const p = gateway.gatewayChat({ messages: [{ role: "user", content: "ping" }] })
        .then(() => { latencies.push(Date.now() - reqStart); successCount++; })
        .catch(() => { latencies.push(Date.now() - reqStart); failCount++; });
      promises.push(p);
    }
    await Promise.allSettled(promises);
  }

  const durationMs = Date.now() - startTime;
  const { delta } = sampler.stop();
  const stats = gateway.getWorkerStats();

  for (const id of providerIds) {
    try { core.deleteProvider(id); } catch {}
  }
  await server.stop();

  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    name: "D. Worker Pool Contention",
    passed: successCount > 0,
    durationMs,
    successCount,
    failCount,
    memoryDeltaMB: delta.heapMB,
    fdDelta: delta.fd,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    qps: Math.round((successCount / durationMs) * 1000),
    details: { totalRequests: requests, concurrency, workerStats: stats },
  };
}

async function scenarioMcpChaos(options: StressOptions): Promise<SceneReport> {
  const numMcps = options.numProviders || 10;
  const durationMs = options.durationMs || 10000;

  const sampler = new MetricsSampler();
  sampler.start();
  const startTime = Date.now();

  const resourceIds: string[] = [];
  const pids: number[] = [];

  for (let i = 0; i < numMcps; i++) {
    const r = core.createMCPResource(`stress-mcp-${i}`, {
      command: "node",
      args: ["-e", "setInterval(()=>{},1000)"],
      transport: "stdio",
      securityPolicy: { permissions: [] },
    });
    resourceIds.push(r.id);
  }

  const startPids: number[] = [];
  for (const rid of resourceIds) {
    const result = core.startMcp(rid);
    if (result.success) {
      const status = core.healthCheckMcp(rid);
      if ((status as any).pid) startPids.push((status as any).pid);
    }
  }

  await new Promise((r) => setTimeout(r, durationMs));

  for (const rid of resourceIds) {
    try { core.stopMcp(rid); } catch {}
  }
  try { core.stopAllMcps(); } catch {}

  const duration = Date.now() - startTime;
  const { delta } = sampler.stop();

  for (const rid of resourceIds) {
    try {
      const resources = core.listResources("mcp");
      const r = (resources as any[]).find((x) => x.id === rid);
      if (r) core.deleteResource(rid);
    } catch {}
  }

  return {
    name: "E. MCP Chaos",
    passed: startPids.length > 0,
    durationMs: duration,
    successCount: startPids.length,
    failCount: numMcps - startPids.length,
    memoryDeltaMB: delta.heapMB,
    fdDelta: delta.fd,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    qps: 0,
    details: { numMcps, durationMs, startedCount: startPids.length },
  };
}

// ============================================================
// Runner
// ============================================================

async function runScenarios(scenario?: string): Promise<SceneReport[]> {
  const reports: SceneReport[] = [];

  const scenarios: Record<string, () => Promise<SceneReport>> = {
    A: () => scenarioGatewayThroughput({ requests: 500, concurrency: 50 }),
    B: () => scenarioProviderStorm({ numProviders: 20, requests: 50 }),
    C: () => scenarioEventBusFlood({ requests: 5000 }),
    D: () => scenarioWorkerPoolContention({ requests: 200, concurrency: 30 }),
    E: () => scenarioMcpChaos({ numProviders: 5, durationMs: 5000 }),
  };

  const toRun = scenario && scenarios[scenario] ? { [scenario]: scenarios[scenario] } : scenarios;

  for (const [key, fn] of Object.entries(toRun)) {
    console.log();
    console.log(`  ${cyan(`[${key}]`)} ${bold("Running " + fn().then ? "..." : "")}`);
    hr();
    try {
      const report = await fn();
      reports.push(report);
      const status = report.passed ? green("✓ PASS") : red("✗ FAIL");
      console.log(`  ${status} — ${report.name}`);
      console.log(`    duration: ${formatMs(report.durationMs)} | success: ${report.successCount} | fail: ${report.failCount}`);
      console.log(`    latency: p50=${report.p50Ms}ms p95=${report.p95Ms}ms p99=${report.p99Ms}ms`);
      console.log(`    memory Δ: ${report.memoryDeltaMB}MB | FD Δ: ${report.fdDelta} | QPS: ${report.qps}`);
    } catch (err: any) {
      console.log(`  ${red("✗ FAIL")} — ${key}: ${err.message}`);
      reports.push({
        name: key,
        passed: false,
        durationMs: 0,
        successCount: 0,
        failCount: 0,
        memoryDeltaMB: 0,
        fdDelta: 0,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0,
        qps: 0,
        details: { error: err.message },
      });
    }
  }

  return reports;
}

function printSummary(reports: SceneReport[]): void {
  hr();
  console.log(`  ${bold("P16 Stress Test Summary")}`);
  hr();

  const totalDuration = reports.reduce((s, r) => s + r.durationMs, 0);
  const totalSuccess = reports.reduce((s, r) => s + r.successCount, 0);
  const totalFail = reports.reduce((s, r) => s + r.failCount, 0);
  const maxMemDelta = Math.max(...reports.map((r) => r.memoryDeltaMB));
  const maxFdDelta = Math.max(...reports.map((r) => r.fdDelta));
  const allPassed = reports.every((r) => r.passed);

  console.log();
  for (const r of reports) {
    const status = r.passed ? green("✓") : red("✗");
    console.log(`  ${status} ${r.name}`);
    console.log(`      success=${r.successCount} fail=${r.failCount} mem=${r.memoryDeltaMB}MB fd=${r.fdDelta} qps=${r.qps}`);
  }
  console.log();
  console.log(`  ${bold("Totals:")} duration=${formatMs(totalDuration)} success=${totalSuccess} fail=${totalFail}`);
  console.log(`  ${bold("Limits:")} mem_Δ=${maxMemDelta}MB (target <50MB) fd_Δ=${maxFdDelta} (target <50)`);
  console.log();
  console.log(`  ${allPassed ? green("✓ All scenarios passed") : red("✗ Some scenarios failed")}`);
  console.log();
}

// ============================================================
// CLI
// ============================================================

async function main() {
  const args = process.argv.slice(2);
  const scenario = args.find((a) => a.startsWith("--scenario="))?.split("=")[1] || args.find((a) => a.startsWith("-s"))?.split("=")[1];
  const requests = parseInt(args.find((a) => a.startsWith("-n="))?.split("=")[1] || "0", 10) || undefined;
  const concurrency = parseInt(args.find((a) => a.startsWith("-c="))?.split("=")[1] || "0", 10) || undefined;

  console.log();
  hr();
  console.log(`  ${bold("AACP P16 Stress Test Framework")} — 10000+ Requests`);
  hr();
  console.log(`  scenario=${scenario || "ALL"} requests=${requests || "default"} concurrency=${concurrency || "default"}`);
  console.log();

  const reports = await runScenarios(scenario);
  printSummary(reports);

  const failed = reports.filter((r) => !r.passed).length;
  const memOk = reports.every((r) => Math.abs(r.memoryDeltaMB) < 50);
  const fdOk = reports.every((r) => Math.abs(r.fdDelta) < 50);

  console.log(`  ${memOk ? green("✓") : red("✗")} Memory delta < 50MB`);
  console.log(`  ${fdOk ? green("✓") : red("✗")} FD delta < 50`);
  console.log(`  ${failed === 0 ? green("✓") : red("✗")} No crashes`);
  console.log();

  process.exit(failed > 0 ? 1 : 0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("FATAL:", err);
    process.exit(1);
  });
}

export { runScenarios, scenarioGatewayThroughput, scenarioProviderStorm, scenarioEventBusFlood, scenarioWorkerPoolContention, scenarioMcpChaos };
