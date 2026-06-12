// ============================================================
// AACP CLI - 交互式命令行（MVP Test Harness）
//
// 用法:
//   node dist/index.js [command]
//
// 命令:
//   (无参数)          → 交互式 TUI
//   list-providers    → 显示所有 Provider
//   list-apps         → 显示所有 Application
//   health            → 显示 Provider 健康度
//   check <id>        → 对单个 Provider 做健康检查
//   check-all         → 对所有 enabled Provider 做健康检查
//   cost              → 显示成本统计
//   logs [N]          → 显示最近 N 条同步日志
//   acceptance        → 运行完整验收测试
//   help              → 显示帮助
// ============================================================

import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

import {
  listProviders,
  createProvider,
  getProvider,
  updateProvider,
  deleteProvider,
  listApplications,
  createApplication,
  bindApplication,
  listResources,
  checkProviderHealth,
  runAllHealthChecks,
  getProviderHealth,
  listProviderHealth,
  getCostSummary,
  listSyncLogs,
  startHealthCheckScheduler,
  startMcp,
  stopMcp,
  listMcpStatus,
} from "@aacp/core";

import { gatewayChat, testProvider as gatewayTestProvider } from "@aacp/gateway";
import { syncApplicationProvider } from "@aacp/runtime";
import { runChaosSuite } from "./chaos.js";
import { runRecoveryTests } from "./recovery.js";

// ============================================================
// Formatting
// ============================================================
const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};

const ok = (s: string) => console.log(`  ${C.green}✓${C.reset} ${s}`);
const warn = (s: string) => console.log(`  ${C.yellow}!${C.reset} ${s}`);
const err = (s: string) => console.log(`  ${C.red}✗${C.reset} ${s}`);
const info = (s: string) => console.log(`  ${C.cyan}ℹ${C.reset} ${s}`);
const hr = () => console.log(`${C.gray}${"─".repeat(72)}${C.reset}`);

// ============================================================
// Entry Point
// ============================================================
async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === "--help" || cmd === "help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "--version" || cmd === "-v") {
    console.log("AACP (AI Agent Control Platform) v2.5");
    return;
  }

  // 子命令模式
  if (cmd && !cmd.startsWith("-")) {
    await runCommand(cmd, args.slice(1));
    return;
  }

  // 交互模式
  await interactiveLoop();
}

function printHelp() {
  console.log();
  hr();
  console.log(`  ${C.bold}AACP CLI${C.reset} — AI Agent Control Platform Command Line`);
  hr();
  console.log();
  console.log(`  用法:`);
  console.log(`    node dist/index.js              → 交互式界面`);
  console.log(`    node dist/index.js <command>    → 直接执行命令`);
  console.log();
  console.log(`  命令:`);
  console.log(`    list-providers              显示所有 Provider`);
  console.log(`    list-apps                   显示所有 Application`);
  console.log(`    health                      显示 Provider 健康度概览`);
  console.log(`    check <id>                  对单个 Provider 做健康检查`);
  console.log(`    check-all                   对所有 enabled Provider 做健康检查`);
  console.log(`    mcp list                    显示所有 MCP Resource`);
  console.log(`    mcp start <id>              启动一个 MCP 子进程`);
  console.log(`    mcp stop <id>               停止一个 MCP 子进程`);
  console.log(`    mcp status                  显示所有 MCP 子进程健康状态`);
  console.log(`    cost                        显示成本统计`);
  console.log(`    logs [N=20]                 显示最近 N 条同步日志`);
  console.log(`    acceptance                  运行完整验收测试 (21 test cases)`);
  console.log(`    chaos [选项]                运行 Chaos Test (P14) — 故障注入综合测试`);
  console.log(`                                  --scenario <name>  指定场景`);
  console.log(`                                  --requests <N>      自定义请求数`);
  console.log(`                                  --concurrency <N>   自定义并发数`);
  console.log(`    recovery [选项]             运行 Recovery Test (P15) — 灾难性故障恢复测试`);
  console.log(`                                  --scenario <name>  指定场景 (db_corruption/key_loss/key_corruption/config_corruption/mcp_crash)`);
  console.log(`    help                        显示本帮助`);
  console.log();
  console.log(`  示例:`);
  console.log(`    node dist/index.js health`);
  console.log(`    node dist/index.js check prov_xxx`);
  console.log(`    node dist/index.js acceptance`);
  console.log();
}

// ============================================================
// Chaos Test Subcommand
// ============================================================
async function runChaosCommand(args: string[]) {
  let scenario: string | undefined;
  let requests: number | undefined;
  let concurrency: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--scenario" || a === "-s") scenario = args[++i];
    else if (a === "--requests" || a === "-n") requests = parseInt(args[++i], 10);
    else if (a === "--concurrency" || a === "-c") concurrency = parseInt(args[++i], 10);
  }
  const reports = await runChaosSuite({ scenario, requests, concurrency });
  const failed = reports.some((r) => r.assertions.some((a: any) => !a.pass));
  if (failed) process.exit(1);
}

// ============================================================
// Recovery Test Subcommand (P15)
// ============================================================
async function runRecoveryCommand(args: string[]) {
  let scenario: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--scenario" || a === "-s") scenario = args[++i];
  }
  const reports = await runRecoveryTests({ scenario });
  const failed = reports.some((r) => !r.pass);
  if (failed) process.exit(1);
}

// ============================================================
// Command dispatcher
// ============================================================
async function runCommand(cmd: string, args: string[]) {
  // 支持: mcp list|start|stop|status
  if (cmd === "mcp") {
    await runMcpCommand(args[0], args.slice(1));
    return;
  }
  switch (cmd) {
    case "list-providers":
      cmdListProviders();
      break;
    case "list-apps":
      cmdListApps();
      break;
    case "health":
      cmdHealth();
      break;
    case "check":
      await cmdCheck(args[0]);
      break;
    case "check-all":
      await cmdCheckAll();
      break;
    case "cost":
      cmdCost();
      break;
    case "logs":
      cmdLogs(args[0] ? parseInt(args[0], 10) : 20);
      break;
    case "acceptance":
      await import("./acceptance.js");
      break;
    case "chaos":
      await runChaosCommand(args);
      break;
    case "recovery":
      await runRecoveryCommand(args);
      break;
    default:
      console.log(`未知命令: ${cmd}`);
      console.log(`运行 'node dist/index.js help' 查看可用命令`);
      process.exit(1);
  }
}

function cmdListProviders() {
  const list = listProviders();
  console.log();
  console.log(`  共 ${list.length} 个 Provider:`);
  for (const p of list) {
    const status = p.enabled ? `${C.green}enabled${C.reset}` : `${C.gray}disabled${C.reset}`;
    console.log(`    - ${p.name} (${p.type}) [${p.id}] ${status}`);
    if ((p as any).endpoints?.[0]?.url) {
      console.log(`      endpoint: ${(p as any).endpoints[0].url}`);
    }
  }
  console.log();
}

function cmdListApps() {
  const list = listApplications();
  console.log();
  console.log(`  共 ${list.length} 个 Application:`);
  for (const a of list) {
    const providerId = (a as any).desiredState?.providerId || "(未绑定)";
    console.log(`    - ${a.name} (${a.type}) [${a.id}]`);
    console.log(`      configPath: ${(a as any).configPath || "(未设置)"}`);
    console.log(`      provider: ${providerId}`);
  }
  console.log();
}

function cmdHealth() {
  const list = listProviders();
  if (list.length === 0) {
    console.log();
    warn("无 Provider。请先添加。");
    return;
  }
  console.log();
  console.log(`  Provider 健康度:`);
  console.log();
  console.log(
    `  ${C.cyan}NAME${" ".repeat(20)}${C.reset} ${C.cyan}TYPE${" ".repeat(10)}${C.reset} ${C.cyan}STATUS${" ".repeat(6)}${C.reset} ${C.cyan}LATENCY${C.reset}`
  );
  console.log(`  ${"─".repeat(70)}`);
  for (const p of list) {
    const h = getProviderHealth(p.id);
    const status = h?.status || "unknown";
    const statusColor =
      status === "healthy"
        ? C.green
        : status === "degraded"
          ? C.yellow
          : status === "unhealthy"
            ? C.red
            : C.gray;
    const latencyStr = h && h.latencyMs > 0 ? `${h.latencyMs}ms` : "—";
    const namePad = " ".repeat(Math.max(0, 24 - p.name.length));
    const typePad = " ".repeat(Math.max(0, 14 - p.type.length));
    const statusPad = " ".repeat(Math.max(0, 10 - status.length));
    console.log(`  ${p.name}${namePad} ${p.type}${typePad} ${statusColor}${status}${C.reset}${statusPad} ${latencyStr}`);
  }
  console.log();
  console.log(`  ${C.dim}提示: 运行 'node dist/index.js check-all' 立即重新检查所有 Provider${C.reset}`);
  console.log();
}

async function cmdCheck(id?: string) {
  if (!id) {
    console.log();
    err("用法: node dist/index.js check <provider_id>");
    cmdListProviders();
    process.exit(1);
  }
  const p = getProvider(id);
  if (!p) {
    err(`Provider ${id} 不存在`);
    process.exit(1);
  }
  console.log();
  info(`检查 ${p.name} (${p.type})...`);
  const h = await checkProviderHealth(id);
  const color =
    h.status === "healthy"
      ? C.green
      : h.status === "degraded"
        ? C.yellow
        : C.red;
  console.log(`  ${color}status:${C.reset}  ${h.status}`);
  console.log(`  ${color}latency:${C.reset} ${h.latencyMs}ms`);
  if (h.error) console.log(`  ${color}error:${C.reset}  ${h.error}`);
  console.log();
}

async function cmdCheckAll() {
  console.log();
  info(`并行健康检查中...`);
  const results = await runAllHealthChecks();
  console.log();
  console.log(`  共检查 ${results.length} 个 Provider:`);
  for (const h of results) {
    const p = getProvider(h.providerId);
    const name = p?.name || h.providerId;
    const color =
      h.status === "healthy"
        ? C.green
        : h.status === "degraded"
          ? C.yellow
          : C.red;
    console.log(`    ${color}●${C.reset} ${name} (${h.status}) ${h.latencyMs}ms`);
  }
  console.log();
}

function cmdCost() {
  const cost = getCostSummary();
  console.log();
  console.log(`  成本统计:`);
  console.log(`    总调用次数: ${cost.requestCount}`);
  console.log(`    总成本:     $${(cost.totalCost || 0).toFixed(6)}`);
  console.log(`    平均延迟:   ${cost.avgLatency || 0}ms`);
  console.log();
}

function cmdLogs(n: number) {
  const logs = listSyncLogs(n);
  if (!logs || (logs as any[]).length === 0) {
    console.log();
    info("暂无日志。");
    return;
  }
  console.log();
  console.log(`  最近 ${Math.min(n, (logs as any[]).length)} 条同步日志:`);
  for (const log of logs as any[]) {
    const color = log.status === "success" ? C.green : log.status === "failed" ? C.red : C.gray;
    console.log(`    [${new Date(log.created_at || Date.now()).toLocaleString()}] ${color}${log.status}${C.reset} ${log.event_type} ${log.target || ""}`);
    if (log.detail) console.log(`      ${C.dim}${log.detail}${C.reset}`);
  }
  console.log();
}

// ---------- MCP Commands ----------
async function runMcpCommand(sub: string, args: string[]) {
  switch (sub) {
    case "list":
      cmdListMcps();
      break;
    case "status":
      cmdMcpStatus();
      break;
    case "start":
      await cmdMcpStart(args[0]);
      break;
    case "stop":
      cmdMcpStop(args[0]);
      break;
    default:
      console.log();
      console.log(`  用法: node dist/index.js mcp <list|status|start <id>|stop <id>>`);
      console.log();
      process.exit(1);
  }
}

function cmdListMcps() {
  const list = listResources("mcp");
  console.log();
  console.log(`  共 ${list.length} 个 MCP Resource:`);
  for (const r of list as any[]) {
    console.log(`    - ${r.name} [${r.id}]`);
    try {
      const spec = typeof r.spec === "string" ? JSON.parse(r.spec) : r.spec;
      console.log(`      command: ${spec.command || "(none)"}`);
      console.log(`      transport: ${spec.transport || "-"}`);
    } catch {}
  }
  console.log();
}

function cmdMcpStatus() {
  const list = listMcpStatus();
  console.log();
  console.log(`  MCP 子进程健康状态 (${list.length} 个):`);
  console.log();
  for (const h of list as any[]) {
    const color = h.status === "healthy" ? C.green : C.red;
    console.log(`    ${color}●${C.reset} ${h.resourceId}`);
    console.log(`      status=${h.status}  uptime=${h.uptimeMs}ms  crash=${h.crashCount10min}/10min`);
    console.log(`      detail: ${h.detail.slice(0, 80)}`);
  }
  if ((list as any[]).length === 0) {
    console.log(`    ${C.dim}(无运行中的 MCP 子进程)${C.reset}`);
  }
  console.log();
}

async function cmdMcpStart(id?: string) {
  if (!id) return console.log(`  用法: node dist/index.js mcp start <resourceId>`);
  const result = startMcp(id);
  console.log();
  if (result.success) ok(`MCP ${id} 已启动: ${result.message}`);
  else err(`启动失败: ${result.message}`);
  console.log();
}

function cmdMcpStop(id?: string) {
  if (!id) return console.log(`  用法: node dist/index.js mcp stop <resourceId>`);
  const result = stopMcp(id);
  console.log();
  if (result.success) ok(`MCP ${id} 已停止: ${result.message}`);
  else err(`停止失败: ${result.message}`);
  console.log();
}

// ============================================================
// Interactive TUI
// ============================================================
async function interactiveLoop() {
  console.clear();
  hr();
  console.log(`  ${C.bold}AACP - AI Agent Control Platform${C.reset}`);
  console.log(`  ${C.dim}Architecture Frozen v2.5 · Build First${C.reset}`);
  hr();
  console.log();
  console.log(`  ${C.dim}输入 'help' 查看命令，'q' 退出${C.reset}`);
  console.log();

  const rl = readline.createInterface({ input, output });

  try {
    while (true) {
      const choice = await menu(rl);
      if (choice === "exit") break;
      try {
        await handleChoice(choice, rl);
      } catch (e) {
        err(e instanceof Error ? e.message : String(e));
      }
      console.log();
      await rl.question(`${C.dim}按 Enter 继续...${C.reset}`);
      console.clear();
    }
  } finally {
    rl.close();
  }

  console.log();
  console.log(`${C.green}  再见。下次继续 Build First。${C.reset}`);
  console.log();
}

async function menu(rl: any): Promise<string> {
  const providers = listProviders();
  const apps = listApplications();
  const cost = getCostSummary();

  console.log(`  ${C.cyan}状态:${C.reset} ${providers.length} Provider · ${apps.length} Application · ${cost.requestCount || 0} 次调用`);
  console.log();
  console.log(`  ${C.bold}可用操作:${C.reset}`);
  console.log();
  console.log(`    ${C.cyan}1${C.reset}. Provider Center（管理 Provider）`);
  console.log(`    ${C.cyan}2${C.reset}. Application Center（绑定 + 同步配置）`);
  console.log(`    ${C.cyan}3${C.reset}. Gateway 测试（聊天）`);
  console.log(`    ${C.cyan}4${C.reset}. MCP Center（Filesystem / GitHub / Browser / Postgres）`);
  console.log(`    ${C.cyan}5${C.reset}. 日志 & 成本`);
  console.log(`    ${C.cyan}6${C.reset}. Provider 健康检查`);
  console.log();
  console.log(`    ${C.red}q / 0${C.reset}. 退出`);
  console.log();

  const ans = await rl.question(`  ${C.bold}选择 [1-6 / q]: ${C.reset}`);
  return ans.trim().toLowerCase();
}

async function handleChoice(choice: string, rl: any) {
  switch (choice) {
    case "1":
      await providerMenu(rl);
      break;
    case "2":
      await applicationMenu(rl);
      break;
    case "3":
      await gatewayMenu(rl);
      break;
    case "4":
      await mcpMenu(rl);
      break;
    case "5":
      cmdCost();
      cmdLogs(20);
      break;
    case "6":
      cmdHealth();
      const runCheck = (await rl.question(`  立即重新检查所有 Provider? [y/N]: `)).trim().toLowerCase();
      if (runCheck === "y") await cmdCheckAll();
      break;
    case "0":
    case "q":
    case "exit":
      process.exit(0);
    default:
      err("无效选项");
  }
}

const PROVIDER_TYPES = [
  { type: "openai", label: "OpenAI", defaultEndpoint: "https://api.openai.com/v1" },
  { type: "anthropic", label: "Anthropic", defaultEndpoint: "https://api.anthropic.com/v1" },
  { type: "gemini", label: "Google Gemini", defaultEndpoint: "https://generativelanguage.googleapis.com/v1beta" },
  { type: "deepseek", label: "DeepSeek", defaultEndpoint: "https://api.deepseek.com/v1" },
  { type: "ollama", label: "Ollama", defaultEndpoint: "http://localhost:11434/v1" },
];

async function providerMenu(rl: any) {
  console.clear();
  hr();
  console.log(`  ${C.bold}Provider Center${C.reset}`);
  hr();
  const providers = listProviders();
  if (providers.length === 0) {
    info("暂无 Provider");
  } else {
    providers.forEach((p: any, i: number) => {
      const status = p.enabled ? "启用" : "禁用";
      const color = p.enabled ? C.green : C.gray;
      console.log(`  ${C.cyan}[${i + 1}]${C.reset} ${p.name} ${C.dim}(${p.type})${C.reset}`);
      console.log(`      ${C.dim}endpoint:${C.reset} ${p.endpoints?.[0]?.url || "(未设置)"}`);
      console.log(`      ${color}状态: ${status}${C.reset}`);
      console.log();
    });
  }
  hr();
  console.log(`    ${C.cyan}a${C.reset}. 添加 Provider`);
  console.log(`    ${C.cyan}t${C.reset}. 测试连接`);
  console.log(`    ${C.cyan}e${C.reset}. 启用/禁用`);
  console.log(`    ${C.cyan}d${C.reset}. 删除`);
  console.log(`    ${C.red}q${C.reset}. 返回`);
  console.log();
  const ans = (await rl.question(`  操作: `)).trim().toLowerCase();
  if (ans === "q") return;
  if (ans === "a") await addProvider(rl);
  else if (ans === "t") await testProviders(rl);
  else if (ans === "e") await toggleProvider(rl);
  else if (ans === "d") await deleteProviderMenu(rl);
}

async function addProvider(rl: any) {
  console.log();
  PROVIDER_TYPES.forEach((p, i) => console.log(`    ${C.cyan}${i + 1}${C.reset}. ${p.label}`));
  const idx = parseInt(await rl.question(`  类型 [1-${PROVIDER_TYPES.length}]: `), 10);
  if (isNaN(idx) || idx < 1 || idx > PROVIDER_TYPES.length) return err("无效选项");
  const pt = PROVIDER_TYPES[idx - 1];
  const name = (await rl.question(`  名称 (默认: ${pt.label}): `)).trim() || pt.label;
  const apiKey = (await rl.question(`  API Key: `)).trim();
  if (!apiKey) return err("API Key 不能为空");
  const endpoint = (await rl.question(`  Endpoint (默认: ${pt.defaultEndpoint}): `)).trim() || pt.defaultEndpoint;
  const p = createProvider({ name, type: pt.type as any, apiKey, endpoint, enabled: true });
  ok(`已创建: ${p.name} (${p.id})`);
  const testNow = (await rl.question(`  现在测试? [y/N]: `)).trim().toLowerCase();
  if (testNow === "y") {
    const result = await gatewayTestProvider(p.id);
    console.log(`    结果: ${result.success ? "成功" : "失败"} (${result.latency}ms) — ${result.message}`);
  }
}

async function testProviders(rl: any) {
  const providers = listProviders();
  if (providers.length === 0) return warn("无 Provider");
  providers.forEach((p: any, i: number) => console.log(`  ${C.cyan}[${i + 1}]${C.reset} ${p.name}`));
  const idx = parseInt((await rl.question(`  选择 [0=全部]: `)).trim(), 10);
  const toTest = idx === 0 ? providers : [providers[idx - 1]];
  for (const p of toTest.filter(Boolean)) {
    info(`测试 ${p.name}...`);
    const result = await gatewayTestProvider(p.id);
    const color = result.success ? C.green : C.red;
    console.log(`    ${color}${result.success ? "成功" : "失败"}${C.reset} (${result.latency}ms) — ${result.message}`);
  }
}

async function toggleProvider(rl: any) {
  const providers = listProviders();
  if (providers.length === 0) return warn("无 Provider");
  providers.forEach((p: any, i: number) => console.log(`  ${C.cyan}[${i + 1}]${C.reset} ${p.name}`));
  const idx = parseInt((await rl.question(`  选择: `)).trim(), 10);
  if (idx >= 1 && idx <= providers.length) {
    const p = providers[idx - 1];
    updateProvider(p.id, { enabled: !p.enabled });
    ok(`${p.name} 已${p.enabled ? "禁用" : "启用"}`);
  }
}

async function deleteProviderMenu(rl: any) {
  const providers = listProviders();
  if (providers.length === 0) return warn("无 Provider");
  providers.forEach((p: any, i: number) => console.log(`  ${C.cyan}[${i + 1}]${C.reset} ${p.name}`));
  const idx = parseInt((await rl.question(`  删除 [1-${providers.length}]: `)).trim(), 10);
  if (idx >= 1 && idx <= providers.length) {
    const p = providers[idx - 1];
    const confirm = (await rl.question(`  确认删除 ${p.name}? [y/N]: `)).trim().toLowerCase();
    if (confirm === "y") {
      deleteProvider(p.id);
      ok(`已删除 ${p.name}`);
    }
  }
}

// ============================================================
// Application Center
// ============================================================
const APP_TYPES = [
  { type: "claude-code", label: "Claude Code" },
  { type: "codex", label: "Codex (OpenAI)" },
  { type: "gemini-cli", label: "Gemini CLI" },
  { type: "opencode", label: "OpenCode" },
  { type: "openclaw", label: "OpenClaw" },
  { type: "hermes", label: "Hermes Agent" },
  { type: "cursor", label: "Cursor Editor" },
  { type: "windsor", label: "Windsor" },
];

async function applicationMenu(rl: any) {
  console.clear();
  hr();
  console.log(`  ${C.bold}Application Center${C.reset}`);
  hr();
  const apps = listApplications();
  if (apps.length === 0) {
    info("暂无 Application");
  } else {
    apps.forEach((a: any, i: number) => {
      console.log(`  ${C.cyan}[${i + 1}]${C.reset} ${a.name} (${a.type})`);
      console.log(`      configPath: ${a.configPath || "(未设置)"}`);
      console.log(`      provider: ${a.desiredState?.providerId || "(未绑定)"}`);
      console.log();
    });
  }
  hr();
  console.log(`    ${C.cyan}a${C.reset}. 添加 Application`);
  console.log(`    ${C.cyan}b${C.reset}. 绑定 Provider`);
  console.log(`    ${C.cyan}s${C.reset}. 立即同步配置`);
  console.log(`    ${C.red}q${C.reset}. 返回`);
  console.log();
  const ans = (await rl.question(`  操作: `)).trim().toLowerCase();
  if (ans === "q") return;
  if (ans === "a") await addApplication(rl);
  else if (ans === "b") await bindApp(rl);
  else if (ans === "s") await syncApp(rl);
}

async function addApplication(rl: any) {
  APP_TYPES.forEach((p, i) => console.log(`  ${C.cyan}[${i + 1}]${C.reset} ${p.label}`));
  const idx = parseInt(await rl.question(`  类型 [1-${APP_TYPES.length}]: `), 10);
  if (isNaN(idx) || idx < 1 || idx > APP_TYPES.length) return err("无效选项");
  const at = APP_TYPES[idx - 1];
  const name = (await rl.question(`  名称 (默认: ${at.label}): `)).trim() || at.label;
  const configPath = (await rl.question(`  配置文件路径: `)).trim();
  if (!configPath) return err("配置路径不能为空");
  const app = createApplication({ name, type: at.type as any, configPath, enabled: true });
  ok(`已添加 ${app.name} (${app.id})`);
}

async function bindApp(rl: any) {
  const apps = listApplications();
  const providers = listProviders().filter((p: any) => p.enabled);
  if (apps.length === 0 || providers.length === 0) return warn("请先添加 Provider 与 Application");

  apps.forEach((a: any, i: number) => console.log(`  ${C.cyan}[${i + 1}]${C.reset} ${a.name}`));
  const aIdx = parseInt((await rl.question(`  Application: `)).trim(), 10);
  if (aIdx < 1 || aIdx > apps.length) return;

  providers.forEach((p: any, i: number) => console.log(`  ${C.cyan}[${i + 1}]${C.reset} ${p.name}`));
  const pIdx = parseInt((await rl.question(`  Provider: `)).trim(), 10);
  if (pIdx < 1 || pIdx > providers.length) return;

  const result = bindApplication(apps[aIdx - 1].id, {
    mode: "independent",
    providerId: providers[pIdx - 1].id,
    mcps: [],
  });
  ok(`已绑定: ${apps[aIdx - 1].name} ← ${providers[pIdx - 1].name}`);

  // 立即同步
  const syncRes = await syncApplicationProvider(apps[aIdx - 1].id, providers[pIdx - 1].id);
  if (syncRes.success) ok(`配置已同步: ${syncRes.modifiedFiles?.join(", ")}`);
  else err(`同步失败: ${syncRes.message}`);
}

async function syncApp(rl: any) {
  const apps = listApplications();
  if (apps.length === 0) return warn("无 Application");
  apps.forEach((a: any, i: number) => console.log(`  ${C.cyan}[${i + 1}]${C.reset} ${a.name}`));
  console.log(`  ${C.cyan}[0]${C.reset} 全部同步`);
  const idx = parseInt((await rl.question(`  选择: `)).trim(), 10);

  const toSync = idx === 0 ? apps : [apps[idx - 1]];
  for (const a of toSync) {
    const pid = (a as any).desiredState?.providerId;
    if (!pid) {
      warn(`${a.name}: 未绑定 Provider，跳过`);
      continue;
    }
    info(`同步 ${a.name}...`);
    const res = await syncApplicationProvider(a.id, pid);
    if (res.success) ok(`${a.name}: ${res.message}`);
    else err(`${a.name}: ${res.message}`);
  }
}

// ============================================================
// Gateway Chat (Interactive)
// ============================================================
async function gatewayMenu(rl: any) {
  console.clear();
  hr();
  console.log(`  ${C.bold}Gateway Chat${C.reset} (输入 'quit' 退出)`);
  hr();
  console.log();
  const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
  while (true) {
    const q = await rl.question(`  ${C.cyan}你: ${C.reset}`);
    if (!q.trim()) continue;
    if (q.trim().toLowerCase() === "quit" || q.trim().toLowerCase() === "exit") break;
    messages.push({ role: "user", content: q });
    info("Gateway 调用中... (超时 10s)");
    try {
      const resp = await gatewayChat({ messages });
      console.log(`  ${C.green}Assistant:${C.reset} ${resp.content}`);
      console.log(`  ${C.dim}via ${resp.providerId} · model=${resp.model} · ${resp.tokens.total} tokens · $${resp.cost.toFixed(4)}${C.reset}`);
      messages.push({ role: "assistant", content: resp.content });
    } catch (e: any) {
      err(`Gateway 失败: ${e.message || String(e)}`);
    }
    console.log();
  }
}

// ============================================================
// MCP Center (Interactive)
// ============================================================
async function mcpMenu(rl: any) {
  console.clear();
  hr();
  console.log(`  ${C.bold}MCP Center${C.reset}`);
  hr();

  // 1. 列出所有 MCP Resource
  const resources = listResources("mcp");
  console.log();
  if ((resources as any[]).length === 0) {
    info("暂无 MCP Resource。可用 'node dist/index.js mcp start <id>' 启动。");
  } else {
    console.log(`  MCP Resources:`);
    for (const r of resources as any[]) {
      console.log(`    - ${r.name} [${r.id}]`);
      try {
        const spec = typeof r.spec === "string" ? JSON.parse(r.spec) : r.spec;
        console.log(`      command: ${spec.command || "(none)"}`);
      } catch {}
    }
  }

  // 2. 列出运行中的 MCP 子进程
  const running = listMcpStatus();
  console.log();
  console.log(`  运行中的子进程 (${running.length}):`);
  for (const h of running as any[]) {
    const color = h.status === "healthy" ? C.green : C.red;
    console.log(`    ${color}●${C.reset} ${h.resourceId} (${h.status})`);
    console.log(`      uptime=${h.uptimeMs}ms  crash=${h.crashCount10min}/10min`);
  }
  if ((running as any[]).length === 0) {
    console.log(`    ${C.dim}(无运行中的 MCP 子进程)${C.reset}`);
  }
  console.log();
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
