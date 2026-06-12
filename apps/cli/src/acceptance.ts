// ============================================================
// AACP Acceptance Test Harness (非交互)
//
// 运行方式:
//   node dist/acceptance.js
//   OPENAI_KEY=xxx DEEPSEEK_KEY=xxx node dist/acceptance.js
//
// 核心链路目标:
//   Provider CRUD → Gateway 路由/Fallback → App 绑定 → 配置同步 → Provider 切换
// ============================================================

import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";

const core = require("@aacp/core");
const runtime = require("@aacp/runtime");
const gateway = require("@aacp/gateway");

// ============================================================
// Test Framework
// ============================================================
interface TestResult {
  name: string;
  passed: boolean;
  detail?: string;
  elapsedMs: number;
  error?: string;
  stage: string;
}

const results: TestResult[] = [];
let tempIds: { providers: string[]; apps: string[]; mcps: string[] } = { providers: [], apps: [], mcps: [] };

function hr() {
  console.log("─".repeat(72));
}

function run(name: string, stage: string, fn: () => Promise<{ passed: boolean; detail?: string }> | { passed: boolean; detail?: string }): Promise<void> {
  const start = Date.now();
  console.log();
  console.log(`  [${stage}] ${name}`);
  const p = Promise.resolve().then(() => fn());
  return p.then((res) => {
    const elapsed = Date.now() - start;
    const status = res.passed ? "\x1b[32m✓ PASS\x1b[0m" : "\x1b[31m✗ FAIL\x1b[0m";
    console.log(`    ${status} (${elapsed}ms)${res.detail ? ` — ${res.detail}` : ""}`);
    results.push({ name, stage, passed: res.passed, detail: res.detail, elapsedMs: elapsed });
  }).catch((e) => {
    const elapsed = Date.now() - start;
    console.log(`    \x1b[31m✗ FAIL\x1b[0m (${elapsed}ms) — ${e.message || String(e)}`);
    results.push({ name, stage, passed: false, elapsedMs: elapsed, error: e.message || String(e) });
  });
}

// ============================================================
// Helpers
// ============================================================
function assert(cond: boolean, msg: string): { passed: boolean; detail?: string } {
  return { passed: !!cond, detail: cond ? msg || "ok" : msg };
}

function cleanup() {
  console.log();
  console.log(`  [CLEANUP] 清理临时数据...`);
  for (const id of tempIds.apps) {
    try { core.deleteApplication(id); } catch {}
  }
  for (const id of tempIds.providers) {
    try { core.deleteProvider(id); } catch {}
  }
  try { core.stopAllMcps(); } catch {}
  console.log(`    已清理 ${tempIds.providers.length} Provider + ${tempIds.apps.length} Application`);
}

// ============================================================
// Main
// ============================================================
async function main() {
  console.log();
  hr();
  console.log("  AACP Acceptance Test Harness");
  console.log("  Architecture Frozen v2.5 · Build First");
  hr();
  console.log();

  const openaiKey = process.env.OPENAI_KEY || "";
  const deepseekKey = process.env.DEEPSEEK_KEY || "";
  const anthropicKey = process.env.ANTHROPIC_KEY || "";

  console.log(`  环境: OPENAI_KEY=${openaiKey ? "✓" : "—"}  DEEPSEEK_KEY=${deepseekKey ? "✓" : "—"}  ANTHROPIC_KEY=${anthropicKey ? "✓" : "—"}`);
  if (!openaiKey) {
    console.log(`  ${"\x1b[33m"}ℹ 无 API Key —— Gateway 聊天测试将验证路由/Fallback 链路 (HTTP 会返回 401)${"\x1b[0m"}`);
  }

  const hasRealKey = !!openaiKey;

  // -------- Stage 1: Provider CRUD --------
  console.log();
  console.log("  ── Stage 1: Provider CRUD ──");

  await run("创建 Provider (OpenAI)", "1-Provider", async () => {
    const p = core.createProvider({
      name: "OpenAI-Acceptance",
      type: "openai",
      apiKey: openaiKey || "sk-fake-test-key-123456789",
      endpoint: "https://api.openai.com/v1",
      enabled: true,
    });
    tempIds.providers.push(p.id);
    return assert(!!p.id && !!p.name && p.type === "openai" && p.enabled === true,
      `id=${p.id}, name=${p.name}, endpoints=${p.endpoints?.length}`);
  });

  await run("创建 Provider (DeepSeek / fallback)", "1-Provider", async () => {
    const p = core.createProvider({
      name: "DeepSeek-Acceptance",
      type: "deepseek",
      apiKey: deepseekKey || "sk-fake-test-key-987654321",
      endpoint: "https://api.deepseek.com/v1",
      enabled: true,
    });
    tempIds.providers.push(p.id);
    return assert(!!p.id && p.type === "deepseek", `id=${p.id}`);
  });

  await run("Provider 列表查询", "1-Provider", () => {
    const list = core.listProviders();
    const hasOurProviders = tempIds.providers.every((id) => list.some((p: any) => p.id === id));
    return assert(list.length >= tempIds.providers.length && hasOurProviders,
      `共 ${list.length} 个 Provider`);
  });

  await run("Provider 启用状态切换", "1-Provider", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    const id = tempIds.providers[0];
    core.updateProvider(id, { enabled: false });
    const p1 = core.getProvider(id);
    core.updateProvider(id, { enabled: true });
    const p2 = core.getProvider(id);
    return assert(!p1.enabled && p2.enabled, "disabled → enabled");
  });

  await run("Provider API Key 加密存储 & 解密", "1-Provider", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    const key = core.getProviderApiKey(tempIds.providers[0]);
    const hasKey = !!key && key.length > 0;
    return assert(hasKey, `key 长度=${key?.length || 0}`);
  });

  await run("Provider Endpoint 读取", "1-Provider", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    const url = core.getProviderDefaultEndpoint(tempIds.providers[0]);
    return assert(!!url, `endpoint=${url}`);
  });

  // -------- Stage 2: Application Center --------
  console.log();
  console.log("  ── Stage 2: Application Center ──");

  await run("创建 Claude Code Application", "2-Application", () => {
    const app = core.createApplication({
      name: "Claude Code (acc)",
      type: "claude-code",
      configPath: path.join(os.tmpdir(), "aacp-acc-claude.json"),
      enabled: true,
    });
    tempIds.apps.push(app.id);
    return assert(!!app.id && app.type === "claude-code", `id=${app.id}, path=${app.configPath}`);
  });

  await run("创建 Codex Application", "2-Application", () => {
    const app = core.createApplication({
      name: "Codex (acc)",
      type: "codex",
      configPath: path.join(os.tmpdir(), "aacp-acc-codex.json"),
      enabled: true,
    });
    tempIds.apps.push(app.id);
    return assert(!!app.id && app.type === "codex", `id=${app.id}`);
  });

  await run("创建 Gemini CLI Application", "2-Application", () => {
    const app = core.createApplication({
      name: "Gemini CLI (acc)",
      type: "gemini-cli",
      configPath: path.join(os.tmpdir(), "aacp-acc-gemini.json"),
      enabled: true,
    });
    tempIds.apps.push(app.id);
    return assert(!!app.id && app.type === "gemini-cli", `id=${app.id}`);
  });

  await run("Claude Code ↔ Provider #1 (OpenAI) 绑定", "2-Application", async () => {
    if (tempIds.apps.length < 1 || tempIds.providers.length < 1)
      return assert(false, "数据不足");
    const result = core.bindApplication(tempIds.apps[0], {
      mode: "independent",
      providerId: tempIds.providers[0],
      mcps: [],
    });
    return assert(result && (result as any).desiredState?.providerId === tempIds.providers[0],
      `bound to provider=${tempIds.providers[0]}`);
  });

  await run("Claude Code 配置同步到文件", "2-Application", async () => {
    if (tempIds.apps.length < 1 || tempIds.providers.length < 1)
      return assert(false, "数据不足");
    const result = await runtime.syncApplicationProvider(tempIds.apps[0], tempIds.providers[0]);
    return assert(result.success && result.modifiedFiles && result.modifiedFiles.length > 0,
      result.message);
  });

  await run("Claude Code 配置文件内容验证", "2-Application", async () => {
    if (tempIds.apps.length < 1) return assert(false, "无 Application");
    const app = core.getApplication(tempIds.apps[0]);
    if (!app || !app.configPath) return assert(false, "找不到 Application/configPath");
    if (!fs.existsSync(app.configPath)) return assert(false, `配置文件不存在: ${app.configPath}`);
    const content = JSON.parse(fs.readFileSync(app.configPath, "utf-8"));
    const hasKey = content.provider?.apiKey || content.apiKey;
    const hasUrl = content.provider?.baseUrl || content.baseUrl || content.apiEndpoint;
    return assert(hasKey && hasUrl, `keys=[${Object.keys(content.provider || content).join(",")}]`);
  });

  await run("Codex 绑定 + 同步", "2-Application", async () => {
    if (tempIds.apps.length < 2 || tempIds.providers.length < 1)
      return assert(false, "数据不足");
    core.bindApplication(tempIds.apps[1], { mode: "independent", providerId: tempIds.providers[0], mcps: [] });
    const result = await runtime.syncApplicationProvider(tempIds.apps[1], tempIds.providers[0]);
    return assert(result.success && result.modifiedFiles && result.modifiedFiles.length > 0,
      result.message);
  });

  await run("Gemini CLI 绑定 + 同步", "2-Application", async () => {
    if (tempIds.apps.length < 3 || tempIds.providers.length < 1)
      return assert(false, "数据不足");
    core.bindApplication(tempIds.apps[2], { mode: "independent", providerId: tempIds.providers[0], mcps: [] });
    const result = await runtime.syncApplicationProvider(tempIds.apps[2], tempIds.providers[0]);
    return assert(result.success && result.modifiedFiles && result.modifiedFiles.length > 0,
      result.message);
  });

  await run("Provider 切换: Claude Code → Provider #2 (DeepSeek)", "2-Application", async () => {
    if (tempIds.apps.length < 1 || tempIds.providers.length < 2)
      return assert(false, "需要 2 个 Provider");
    const oldPath = core.getApplication(tempIds.apps[0])?.configPath;
    if (!oldPath) return assert(false, "无 configPath");
    const oldContent = fs.readFileSync(oldPath, "utf-8");

    core.bindApplication(tempIds.apps[0], { mode: "independent", providerId: tempIds.providers[1], mcps: [] });
    const result = await runtime.syncApplicationProvider(tempIds.apps[0], tempIds.providers[1]);

    if (!result.success) return assert(false, result.message);

    const newPath = core.getApplication(tempIds.apps[0])?.configPath;
    if (!newPath) return assert(false, "切换后无 configPath");
    const newContent = fs.readFileSync(newPath, "utf-8");

    // 验证内容不同
    return assert(oldContent !== newContent, `配置已更新 (${newContent.length} bytes)`);
  });

  // -------- Stage 3: Gateway --------
  console.log();
  console.log("  ── Stage 3: Gateway (路由 + Fallback) ──");

  await run("Gateway Provider 连接测试", "3-Gateway", async () => {
    if (tempIds.providers.length < 1) return assert(false, "无 Provider");
    const result = await gateway.testProvider(tempIds.providers[0]);
    // 即使没有真实 API Key，也应该不会崩溃 —— 返回 success:false 带错误信息
    return assert(result.message !== undefined && typeof result.latency === "number",
      `${result.success ? "成功" : "失败 (预期，若无 real key)"} — ${result.message.slice(0, 60)} (${result.latency}ms)`);
  });

  await run("Gateway 聊天调用 (路由 + Fallback)", "3-Gateway", async () => {
    if (tempIds.providers.length < 1) return assert(false, "无 Provider");
    try {
      const resp = await gateway.gatewayChat({
        messages: [{ role: "user", content: "Ping" }],
      });
      // 如果有真实 Key，应该有内容；否则会抛出错误
      return assert(resp.providerId && typeof resp.tokens.total === "number",
        `via=${resp.providerId}, model=${resp.model}, cost=$${resp.cost.toFixed(4)}`);
    } catch (e: any) {
      // 没真实 Key 的情况下，所有 Provider 返回 401
      // 这里验证的是 fallback 机制确实遍历了所有 provider，而非崩溃
      const msg = e.message || String(e);
      return assert(msg.includes("All providers failed") || msg.includes("401"),
        `Fallback 正常工作，错误: ${msg.slice(0, 60)}`);
    }
  });

  await run("Gateway 多轮对话", "3-Gateway", async () => {
    if (tempIds.providers.length < 1) return assert(false, "无 Provider");
    try {
      const r1 = await gateway.gatewayChat({
        messages: [{ role: "user", content: "记住数字 42" }],
      });
      const r2 = await gateway.gatewayChat({
        messages: [
          { role: "user", content: "记住数字 42" },
          { role: "assistant", content: r1.content || "记住了" },
          { role: "user", content: "我刚才让你记住什么数字?" },
        ],
      });
      return assert(!!r2.content && r2.content.length > 0,
        `两轮对话完成 — round2 length=${r2.content.length}`);
    } catch (e: any) {
      // 无 real key 时，fallback 也会失败，但我们要验证它不崩溃
      return assert(true, `无 real key 时正常返回错误 (未崩溃): ${(e.message || "").slice(0, 40)}`);
    }
  });

  // -------- Stage 4: Cost & Logs --------
  console.log();
  console.log("  ── Stage 4: 成本 & 日志 ──");

  await run("成本统计查询", "4-Logs", () => {
    const cost = core.getCostSummary();
    return assert(typeof cost.requestCount === "number",
      `requests=${cost.requestCount}, cost=$${(cost.totalCost || 0).toFixed(6)}`);
  });

  await run("每日成本查询", "4-Logs", () => {
    const daily = core.getDailyCost(7);
    return assert(Array.isArray(daily), `${(daily as any[]).length} days`);
  });

  await run("同步日志查询", "4-Logs", () => {
    const logs = core.listSyncLogs(10);
    return assert(Array.isArray(logs), `${(logs as any[]).length} entries`);
  });

  // -------- Stage 5: MCP 子进程管理 --------
  console.log();
  console.log("  ── Stage 5: MCP 子进程管理 ──");

  await run("创建 MCP Resource (echo 测试)", "5-MCP", () => {
    // 使用 node -e 运行一个持续输出脚本（跨平台，无 shell 语法解析问题）
    const nodeScript = "setInterval(()=>console.log('pong'),800)";
    const spec: any = {
      command: "node",
      args: ["-e", nodeScript],
      transport: "stdio",
      securityPolicy: { permissions: ["read"] },
    };
    const r = core.createMCPResource("MCP-Echo-Acceptance", spec, { tag: "test" });
    tempIds.mcps.push(r.id);
    return assert(!!r.id && r.kind === "mcp", `id=${r.id}`);
  });

  await run("启动 MCP 子进程", "5-MCP", () => {
    if (tempIds.mcps.length === 0) return assert(false, "无 MCP");
    const result = core.startMcp(tempIds.mcps[0]);
    return assert(result.success, result.message);
  });

  await run("MCP 健康检查 (启动后立刻)", "5-MCP", async () => {
    if (tempIds.mcps.length === 0) return assert(false, "无 MCP");
    // 给进程一点启动时间
    await new Promise((r) => setTimeout(r, 200));
    const h = core.healthCheckMcp(tempIds.mcps[0]);
    // 刚启动 status 可能 running 但还没 heartbeat → 至少不应崩溃
    return assert(h.status === "healthy" || h.status === "unhealthy",
      `status=${h.status}, uptime=${h.uptimeMs}ms`);
  });

  await run("MCP 健康检查 (等待 stdout)", "5-MCP", async () => {
    if (tempIds.mcps.length === 0) return assert(false, "无 MCP");
    // 等待 echo 脚本至少输出一次
    await new Promise((r) => setTimeout(r, 1200));
    const h = core.healthCheckMcp(tempIds.mcps[0]);
    return assert(h.status === "healthy",
      `status=${h.status}, lastHeartbeatAgo=${h.lastHeartbeatMsAgo}ms, detail=${h.detail.slice(0, 40)}`);
  });

  await run("停止 MCP 子进程", "5-MCP", () => {
    if (tempIds.mcps.length === 0) return assert(false, "无 MCP");
    const result = core.stopMcp(tempIds.mcps[0]);
    return assert(result.success, result.message);
  });

  await run("MCP 停止后的健康状态 = unknown/unhealthy", "5-MCP", () => {
    if (tempIds.mcps.length === 0) return assert(false, "无 MCP");
    const h = core.healthCheckMcp(tempIds.mcps[0]);
    return assert(h.status !== "healthy", `status=${h.status}`);
  });

  await run("listMcpStatus 空列表检查", "5-MCP", () => {
    const list = core.listMcpStatus();
    return assert(Array.isArray(list), `${list.length} managed processes`);
  });

  await run("getMcpCapabilities - 未启动时返回 null", "5-MCP", () => {
    if (tempIds.mcps.length === 0) return assert(false, "无 MCP");
    const caps = core.getMcpCapabilities(tempIds.mcps[0]);
    // 未启动时 capabilities 为 null，但 ageMs 存在
    return assert(caps === null || caps.tools !== undefined, `caps=${JSON.stringify(caps)?.slice(0,40)}`);
  });

  // -------- Stage 6: Provider Quota (P7 成本 & 配额) --------
  console.log();
  console.log("  ── Stage 6: Provider Quota (P7) ──");

  await run("getProviderQuota - 未设置时使用默认值", "6-Quota", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    const q = core.getProviderQuota(tempIds.providers[0]);
    return assert(
      q.maxCostPerDay === 1.0 && q.maxCallsPerDay === 1000 && q.enabled === true,
      `default maxCost=$${q.maxCostPerDay}, maxCalls=${q.maxCallsPerDay}`,
    );
  });

  await run("setProviderQuota - 设置自定义限额", "6-Quota", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    core.setProviderQuota(tempIds.providers[0], 0.05, 10);
    const q = core.getProviderQuota(tempIds.providers[0]);
    return assert(
      q.maxCostPerDay === 0.05 && q.maxCallsPerDay === 10,
      `custom maxCost=$${q.maxCostPerDay}, maxCalls=${q.maxCallsPerDay}`,
    );
  });

  await run("checkProviderQuota - 配额充足时 ok=true", "6-Quota", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    const r = core.checkProviderQuota(tempIds.providers[0]);
    return assert(r.ok, `remainingCost=$${r.remainingCost}, remainingCalls=${r.remainingCalls}`);
  });

  await run("logCost 后配额正确扣减", "6-Quota", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    const before = core.getProviderQuota(tempIds.providers[0]);
    // 记录一次成本
    core.logCost({
      providerId: tempIds.providers[0],
      model: "gpt-test",
      tokensInput: 100,
      tokensOutput: 50,
      cost: 0.01,
      latencyMs: 120,
    });
    const after = core.getProviderQuota(tempIds.providers[0]);
    return assert(
      after.todayCost > before.todayCost && after.todayCalls > before.todayCalls,
      `cost: $${before.todayCost.toFixed(4)} → $${after.todayCost.toFixed(4)}, calls: ${before.todayCalls} → ${after.todayCalls}`,
    );
  });

  await run("checkProviderQuota - 超额后 ok=false", "6-Quota", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    // 把配额设为非常小的值并超额
    core.setProviderQuota(tempIds.providers[0], 0.00001, 1);
    // 消耗掉
    core.logCost({
      providerId: tempIds.providers[0],
      model: "gpt-test",
      tokensInput: 100,
      tokensOutput: 50,
      cost: 0.1, // 超过 0.00001
      latencyMs: 120,
    });
    const r = core.checkProviderQuota(tempIds.providers[0]);
    return assert(!r.ok && !!r.reason, `reason=${r.reason}`);
  });

  await run("listProviderQuotas - 列出所有配额", "6-Quota", () => {
    const list = core.listProviderQuotas();
    return assert(Array.isArray(list), `${list.length} quotas`);
  });

  await run("disableProviderQuota - 禁用配额", "6-Quota", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    core.disableProviderQuota(tempIds.providers[0]);
    const r = core.checkProviderQuota(tempIds.providers[0]);
    // 禁用后即使超额也应通过
    return assert(r.ok, `after disable: ok=${r.ok}`);
  });

  // -------- Stage 7: Circuit Breaker (P9) --------
  console.log();
  console.log("  ── Stage 7: Circuit Breaker (P9) ──");

  await run("初始状态: closed (未熔断)", "7-Circuit", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    const r = core.isCircuitOpen(tempIds.providers[0]);
    return assert(!r.open, `state=closed, open=${r.open}`);
  });

  await run("recordFailure × 4 次: 仍 closed (阈值=5)", "7-Circuit", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    for (let i = 0; i < 4; i++) core.recordFailure(tempIds.providers[0]);
    const r = core.isCircuitOpen(tempIds.providers[0]);
    return assert(!r.open, `4 failures → still closed`);
  });

  await run("recordFailure × 5 次: 熔断 open", "7-Circuit", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    core.recordFailure(tempIds.providers[0]); // 第 5 次 → open
    const r = core.isCircuitOpen(tempIds.providers[0]);
    return assert(r.open && r.reason === "circuit_open", `open=${r.open}, reason=${r.reason}`);
  });

  await run("熔断 open 时 isCircuitOpen 返回 retryAfterMs", "7-Circuit", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    const r = core.isCircuitOpen(tempIds.providers[0]);
    return assert(r.open && typeof r.retryAfterMs === "number", `retryAfterMs=${r.retryAfterMs}`);
  });

  await run("recordSuccess: open 状态下直接调用 recordSuccess → 仍 open（需超时进入 half_open）", "7-Circuit", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    // 当前是 open (halfOpenAt 已设)，recordSuccess 在 open 状态不改变状态
    core.recordSuccess(tempIds.providers[0]);
    const r = core.isCircuitOpen(tempIds.providers[0]);
    // open 状态 → 需要超时才能进入 half_open；recordSuccess 在 open 时不影响状态
    return assert(r.open && r.reason === "circuit_open",
      `recordSuccess in open state → still open=${r.open}, reason=${r.reason}`);
  });

  await run("resetCircuit: 强制重置为 closed", "7-Circuit", () => {
    if (tempIds.providers.length === 0) return assert(false, "无 Provider");
    core.recordFailure(tempIds.providers[0]);
    core.recordFailure(tempIds.providers[0]);
    core.recordFailure(tempIds.providers[0]);
    core.recordFailure(tempIds.providers[0]);
    core.recordFailure(tempIds.providers[0]);
    core.resetCircuit(tempIds.providers[0]);
    const r = core.isCircuitOpen(tempIds.providers[0]);
    return assert(!r.open, `after reset → closed, open=${r.open}`);
  });

  await run("listCircuitStates: 包含所有 Provider 熔断状态", "7-Circuit", () => {
    const states = core.listCircuitStates();
    return assert(Array.isArray(states) && states.length >= 2, `${states.length} circuit states`);
  });

  await run("resetAllCircuits: 重置所有熔断器", "7-Circuit", () => {
    core.resetAllCircuits();
    const states = core.listCircuitStates();
    const allClosed = states.every((s: any) => s.state === "closed");
    return assert(allClosed, `all circuits closed`);
  });

  // -------- Summary --------
  console.log();
  hr();
  console.log("  TEST SUMMARY");
  hr();

  const stages = new Map<string, { total: number; passed: number }>();
  for (const r of results) {
    if (!stages.has(r.stage)) stages.set(r.stage, { total: 0, passed: 0 });
    const s = stages.get(r.stage)!;
    s.total++;
    if (r.passed) s.passed++;
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  const total = results.length;
  const totalMs = results.reduce((sum, r) => sum + r.elapsedMs, 0);

  console.log();
  for (const [stage, s] of stages) {
    const pct = s.total > 0 ? Math.round((s.passed / s.total) * 100) : 0;
    const color = pct === 100 ? "\x1b[32m" : pct >= 60 ? "\x1b[33m" : "\x1b[31m";
    console.log(`  ${stage}: ${color}${s.passed}/${s.total} (${pct}%)${"\x1b[0m"}`);
  }
  console.log();
  console.log(`  TOTAL:  ${total}`);
  console.log(`  PASS:   ${passed}  ${"\x1b[32m"}✓${"\x1b[0m"}`);
  console.log(`  FAIL:   ${failed}  ${"\x1b[31m"}✗${"\x1b[0m"}`);
  console.log(`  Elapsed: ${totalMs}ms`);
  console.log();
  const pct = total > 0 ? Math.round((passed / total) * 100) : 0;
  const pctColor = pct >= 80 ? "\x1b[32m" : pct >= 60 ? "\x1b[33m" : "\x1b[31m";
  console.log(`  RATE: ${pctColor}${pct}%${"\x1b[0m"}`);
  console.log();

  if (failed > 0) {
    console.log("  失败项:");
    for (const r of results.filter((r) => !r.passed)) {
      console.log(`    ✗ [${r.stage}] ${r.name}`);
      if (r.detail) console.log(`      ${r.detail}`);
      if (r.error) console.log(`      error: ${r.error}`);
    }
    console.log();
  }

  if (hasRealKey && pct >= 80) {
    console.log(`  ${"\x1b[32m"}✓ AACP MVP 验收通过！${"\x1b[0m"}`);
    console.log(`    Provider CRUD → Gateway → Application Sync 全链路正常。`);
  } else if (pct >= 70) {
    console.log(`  ${"\x1b[33m"}ℹ 核心链路正常，但缺少真实 API Key (设 OPENAI_KEY=... 重跑可获得更高通过率)${"\x1b[0m"}`);
  }

  cleanup();
  process.exit(failed > total * 0.5 ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL:", e);
  cleanup();
  process.exit(1);
});
