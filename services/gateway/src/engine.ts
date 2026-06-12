// ============================================================
// AACP Gateway - Gateway Engine
// 核心：路由 + Fallback + 熔断 + 成本追踪 + Worker Pool
//
// P9 集成: Circuit Breaker 在 tryWithFallback 中实时生效
// P7 集成: 配额检查在路由和调用前双重生效
// P10 集成: Worker Pool 控制并发（默认 10），防止 100+ 并发打爆 Provider
// ============================================================
// 模块加载时启动熔断器后台同步
import { startCircuitSync } from "@aacp/core";
startCircuitSync();

import { getWorkerPool } from "./worker-pool";
import { recordRequest } from "./metrics";

import {
  listProviders,
  getProvider,
  getProviderApiKey,
  getProviderDefaultEndpoint,
  getActivePolicyBundle,
  logCost,
  getCostSummary,
  getProviderHealth,
  checkProviderQuota,
  isCircuitOpen,
  recordSuccess,
  recordFailure,
} from "@aacp/core";
import type {
  GatewayRequest,
  GatewayResponse,
  GatewayStats,
  Provider,
} from "@aacp/core";
import {
  getProviderAdapter,
  getDefaultModel,
  estimateCost,
} from "./adapters";

// ------------------------------
// 1. 路由引擎（P2 Health Check：优先选 healthy）
// ------------------------------
function selectProvider(request: GatewayRequest): { provider: Provider; model: string } {
  // 策略优先级：
  //   1. request.providerId 明确指定（如果有）
  //   2. 标记为 primary 且健康的 Provider
  //   3. 所有 enabled provider（按健康度排序：healthy > degraded > unknown > unhealthy）
  //   4. 第一个 enabled provider（保底）

  if (request.providerId) {
    const provider = getProvider(request.providerId);
    if (provider && provider.enabled) {
      return {
        provider,
        model: request.model || getDefaultModel(provider.type),
      };
    }
  }

  const profile = getActivePolicyBundle();
  const allProviders = listProviders();
  const enabledProviders = allProviders.filter((p) => p.enabled);

  // P2: 健康度排序 + P7: 配额检查
  // healthy(3) > degraded(2) > unknown(1) > unhealthy(0)
  const healthScore = (p: Provider): number => {
    const h = getProviderHealth(p.id);
    if (!h) return 1;
    switch (h.status) {
      case "healthy": return 3;
      case "degraded": return 2;
      case "unknown": return 1;
      case "unhealthy": return 0;
      default: return 1;
    }
  };

  // P7: 跳过配额已用尽的 provider
  const hasQuota = (p: Provider): boolean => checkProviderQuota(p.id).ok;

  if (profile?.policies?.routing?.defaultModel && request.taskType) {
    // 按任务类型路由（未来扩展）
  }

  // 先看 primary 是否健康 + 有配额
  const primary = enabledProviders.find((p) => p.routingConfig?.primary);
  if (primary && healthScore(primary) >= 2 && hasQuota(primary)) {
    return {
      provider: primary,
      model: request.model || getDefaultModel(primary.type),
    };
  }

  // 按健康度排序 + 过滤配额，选最高分的
  const sorted = [...enabledProviders]
    .filter((p) => hasQuota(p))
    .sort((a, b) => healthScore(b) - healthScore(a));
  if (sorted.length > 0 && healthScore(sorted[0]) >= 1) {
    return {
      provider: sorted[0],
      model: request.model || getDefaultModel(sorted[0].type),
    };
  }

  // 降级：有配额但不健康的
  const anyWithQuota = [...enabledProviders].find((p) => hasQuota(p));
  if (anyWithQuota) {
    return {
      provider: anyWithQuota,
      model: request.model || getDefaultModel(anyWithQuota.type),
    };
  }

  // 终极兜底：任何 enabled（即使配额用尽也给一个更明确的错误）
  if (enabledProviders.length > 0) {
    const first = enabledProviders[0];
    return {
      provider: first,
      model: request.model || getDefaultModel(first.type),
    };
  }

  throw new Error("No enabled provider available. Please add and enable a provider first.");
}

// ------------------------------
// Fallback 配置（P1: 显式链路，不做全局扫描）
// ------------------------------
const FALLBACK_MAX_DEPTH = 2;   // 最多 fallback 2 次（即总共尝试 3 个 Provider）
const REQUEST_TIMEOUT_MS = 10000; // 单 Provider 调用超时 10s

// ------------------------------
// 2. Fallback 引擎 - 显式链路（P1 重构）
// ------------------------------
async function tryWithFallback(
  providers: Provider[],
  model: string,
  request: GatewayRequest,
): Promise<{ provider: Provider; response: { content: string; model: string; tokens: { input: number; output: number; total: number } } }> {
  const errors: string[] = [];

  for (const provider of providers) {
    try {
      // P9: Circuit Breaker — 检查是否熔断中
      const cb = isCircuitOpen(provider.id);
      if (cb.open) {
        errors.push(`${provider.name}: circuit_open (retry in ${Math.round((cb.retryAfterMs || 0) / 1000)}s)`);
        console.warn(`[Gateway] Provider ${provider.name} circuit open, skipping. Retry after ${Math.round((cb.retryAfterMs || 0) / 1000)}s`);
        continue;
      }

      // P7: 先检查配额（避免发送已明显超限的请求）
      const quota = checkProviderQuota(provider.id);
      if (!quota.ok) {
        errors.push(`${provider.name}: ${quota.reason}`);
        console.warn(`[Gateway] Provider ${provider.name} quota exhausted: ${quota.reason}`);
        continue;
      }

      const apiKey = getProviderApiKey(provider.id);
      const endpoint = getProviderDefaultEndpoint(provider.id);

      if (!apiKey) {
        errors.push(`${provider.name}: no API key configured`);
        console.warn(`[Gateway] Provider ${provider.name}: no API key, skipping.`);
        continue;
      }

      if (!endpoint) {
        errors.push(`${provider.name}: no endpoint configured`);
        continue;
      }

      const adapter = getProviderAdapter(provider.type);

      // 超时控制：使用 Promise.race，10s 上限
      let response: any;
      try {
        response = await Promise.race([
          adapter.chat(apiKey, endpoint, {
            messages: request.messages,
            model,
            temperature: request.temperature,
            maxTokens: request.maxTokens,
          }),
          new Promise<never>((_res, reject) =>
            setTimeout(() => reject(new Error(`timeout after ${REQUEST_TIMEOUT_MS}ms`)), REQUEST_TIMEOUT_MS),
          ),
        ]);
      } catch (callErr) {
        // HTTP 调用失败（超时/网络/401 等）→ 记录熔断
        recordFailure(provider.id);
        throw callErr;
      }

      // 成功 → 记录熔断恢复
      recordSuccess(provider.id);
      return { provider, response };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${provider.name}: ${msg}`);
      console.warn(`[Gateway] Provider ${provider.name} failed: ${msg}, trying next fallback...`);
    }
  }

  throw new Error(`All ${providers.length} candidate providers failed:\n${errors.join("\n")}`);
}

// ------------------------------
// 3. 主入口 - 显式 fallback 链路 + Worker Pool（P1+P10）
// ------------------------------
export async function gatewayChat(request: GatewayRequest): Promise<GatewayResponse> {
  // P10: Worker Pool 控制并发（超过 10 个并发时，请求进入 FIFO 队列，最多等 30s）
  return getWorkerPool().run(async () => {
    try {
      return await _gatewayChatCore(request);
    } catch (err) {
      // P12: 即使全部 provider 失败也记录失败指标
      recordRequest("(all)", 0, false);
      throw err;
    }
  });
}

// 核心逻辑（Worker Pool 包装后的实际执行函数）
async function _gatewayChatCore(request: GatewayRequest): Promise<GatewayResponse> {
  const startTime = Date.now();

  // Step 1: 选择主 provider
  const { provider: primaryProvider, model: primaryModel } = selectProvider(request);

  // Step 2: 构造候选 provider 列表（P1 关键修复：只走显式链路，不全局扫描）
  //   [primaryProvider] + [primaryProvider.fallbackConfig.providers 中前 FALLBACK_MAX_DEPTH 个]
  //
  // 前（生产环境致命问题）：primary + 其 fallback + 所有其他 enabled provider → 全局扫描 → 30s
  // 后（当前实现）：primary + 其显式 fallback → 最多 3 次 → 2~4s
  const candidateProviders: Provider[] = [primaryProvider];

  const explicitFallbacks = primaryProvider.fallbackConfig?.providers || [];
  for (let i = 0; i < Math.min(explicitFallbacks.length, FALLBACK_MAX_DEPTH); i++) {
    const fb = getProvider(explicitFallbacks[i]);
    if (fb && fb.enabled) {
      candidateProviders.push(fb);
    }
  }

  // 注意：**不再** 把所有 enabled provider 都加入候选
  // 以前：30s+，且每个失败都让用户等一次
  // 现在：最多 3 次调用，通常 1~2 次

  // Step 3: 依次尝试
  const { provider, response } = await tryWithFallback(
    candidateProviders,
    primaryModel,
    request,
  );

  // Step 4: 成本 + 日志
  const cost = estimateCost(provider.type, response.model, response.tokens.input, response.tokens.output);
  const latency = Date.now() - startTime;

  logCost({
    providerId: provider.id,
    model: response.model,
    tokensInput: response.tokens.input,
    tokensOutput: response.tokens.output,
    cost,
    latencyMs: latency,
  });

  // P12: 记录 Prometheus 指标
  recordRequest(provider.id, latency, true);

  return {
    content: response.content,
    providerId: provider.id,
    model: response.model,
    tokens: response.tokens,
    cost,
    latency,
  };
}

// ------------------------------
// 4. 统计
// ------------------------------
export function getGatewayStats(): GatewayStats {
  const allProviders = listProviders();
  const enabled = allProviders.filter((p) => p.enabled);

  // 从 cost_logs 聚合
  const summary = getAggregateCostStats();

  return {
    requests: summary.requestCount,
    successfulRequests: summary.requestCount, // MVP：假设成功
    failedRequests: 0,
    totalTokens: summary.totalTokens,
    totalCost: summary.totalCost,
    avgLatency: summary.avgLatency,
    activeProviders: enabled.map((p) => p.id),
  };
}

function getAggregateCostStats(): {
  requestCount: number;
  totalTokens: number;
  totalCost: number;
  avgLatency: number;
} {
  // 直接使用 core 层导出的 getCostSummary
  try {
    return getCostSummary();
  } catch {
    return { requestCount: 0, totalTokens: 0, totalCost: 0, avgLatency: 0 };
  }
}

// ------------------------------
// 5. 便利函数：测试 Provider 连接（带超时保护）
// ------------------------------
export async function testProvider(providerId: string): Promise<{
  success: boolean;
  message: string;
  latency: number;
}> {
  const provider = getProvider(providerId);
  if (!provider) {
    return { success: false, message: "Provider not found", latency: 0 };
  }

  const apiKey = getProviderApiKey(providerId);
  const endpoint = getProviderDefaultEndpoint(providerId);

  if (!apiKey || apiKey.length < 3) {
    return { success: false, message: "API Key not configured", latency: 0 };
  }

  const startTime = Date.now();

  try {
    const adapter = getProviderAdapter(provider.type);
    const response = await Promise.race([
      adapter.chat(apiKey, endpoint || "", {
        messages: [{ role: "user", content: "Respond with only the word 'OK'" }],
        model: getDefaultModel(provider.type),
        temperature: 0,
        maxTokens: 10,
      }),
      new Promise<never>((_res, reject) =>
        setTimeout(() => reject(new Error(`timeout after ${REQUEST_TIMEOUT_MS}ms`)), REQUEST_TIMEOUT_MS),
      ),
    ]);

    return {
      success: response.content.length > 0,
      message: `Provider connection successful (${getDefaultModel(provider.type)})`,
      latency: Date.now() - startTime,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: msg,
      latency: Date.now() - startTime,
    };
  }
}
