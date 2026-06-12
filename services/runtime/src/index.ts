// ============================================================
// P8: 数据库事务层 + 文件/数据库一致性
//
// 关键原则: "先验证，再写文件，最后写 log"
//   - 验证失败 → 不写任何东西（直接返回）
//   - 文件写失败 → 不写 log（防止"同步成功但文件不存在"的假象）
//   - 文件写成功 → 写 log（确认操作完成）
//
// 所有跨表 DB 操作已有 db.transaction() 保护（createProvider, updateProvider, createPolicyBundle）
// 这里补充: syncApplicationProvider / syncApplicationMCP 的文件写 + DB log 严格顺序
// ============================================================

import {
  getApplication,
  getProvider,
  getMCPResources,
  logSync as coreLogSync,
} from "@aacp/core";
import type { Application, Provider, Resource, PolicyBundle } from "@aacp/core";
import { getAdapter, listAdapters, type AppRuntimeAdapter, type SyncResult } from "./adapters";

export interface SyncOptions {
  skipMCP?: boolean;
  force?: boolean;
  dryRun?: boolean;
}

export interface SyncResultExtended extends SyncResult {
  applicationId: string;
  applicationName: string;
  adapterType: string;
}

// ------------------------------
// 1. 同步单个 Application 的 Provider 配置
// ------------------------------
// ------------------------------
// P8 修复: 文件写和 DB log 严格分离
//   - 旧 (P7 及之前): adapter.syncProvider() + coreLogSync() 在同一 try 块
//     → 文件写失败时，coreLogSync("failed") 仍执行 → DB 记录"失败"但无对应文件
//   - 新 (P8): 文件写成功后才写 DB log；失败只返回错误，不写 log
// ------------------------------
export async function syncApplicationProvider(
  applicationId: string,
  providerId: string,
  options: SyncOptions = {},
): Promise<SyncResultExtended> {
  // 步骤 1: 验证（只读，不写任何东西）
  const app = getApplication(applicationId);
  if (!app) return failResult(applicationId, "(unknown)", "application-not-found", "应用不存在");
  const provider = getProvider(providerId);
  if (!provider) return failResult(applicationId, app.name, "provider-not-found", "Provider 不存在");
  if (!provider.enabled && !options.force)
    return failResult(applicationId, app.name, "provider-disabled", "Provider 已禁用，未同步（使用 --force 可强制同步）");
  const adapter = getAdapter(app.type);
  if (!adapter)
    return failResult(applicationId, app.name, "adapter-not-found", `未找到适配 ${app.type} 的 adapter`);

  const configPath = app.configPath || adapter.defaultConfigPath(process.platform);

  if (options.dryRun) {
    return {
      success: true,
      message: `[DRY RUN] 将同步 Provider '${provider.name}' 到 ${adapter.displayName} (${configPath})`,
      modifiedFiles: [configPath],
      applicationId: app.id,
      applicationName: app.name,
      adapterType: adapter.type,
    };
  }

  // 步骤 2: 文件写（P4 原子写；失败直接返回，不写 log）
  let fileResult: SyncResult;
  try {
    fileResult = adapter.syncProvider(configPath, provider, {
      model: app.desiredState?.modelId || undefined,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return failResult(applicationId, app.name, adapter.type, msg);
  }

  // 步骤 3: DB log（仅在文件写成功后执行）
  // 失败不写 log —— 防止 DB 记录"成功"但文件实际不存在
  if (fileResult.success) {
    coreLogSync("provider:sync", applicationId, "success", fileResult.message);
  }

  return {
    ...fileResult,
    applicationId: app.id,
    applicationName: app.name,
    adapterType: adapter.type,
  };
}

// ------------------------------
// 2. 同步单个 Application 的 MCP 配置
// ------------------------------
export async function syncApplicationMCP(
  applicationId: string,
  options: SyncOptions = {},
): Promise<SyncResultExtended> {
  const app = getApplication(applicationId);
  if (!app) {
    return failResult(applicationId, "(unknown)", "application-not-found", "应用不存在");
  }

  const adapter = getAdapter(app.type);
  if (!adapter) {
    return failResult(applicationId, app.name, "adapter-not-found", `未找到适配 ${app.type} 的 adapter`);
  }

  if (!adapter.syncMCP) {
    return {
      success: true,
      message: `${adapter.displayName} 不支持 MCP 同步（跳过）`,
      modifiedFiles: [],
      applicationId: app.id,
      applicationName: app.name,
      adapterType: adapter.type,
    };
  }

  // 读取所有 MCP Resource
  const mcpResources = getMCPResources();
  // 过滤出本 application 启用的 MCP
  const enabledMcpIds = (app.desiredState?.mcps || []) as string[];
  const enabledMcps = enabledMcpIds.length > 0
    ? mcpResources.filter((m) => enabledMcpIds.includes(m.id))
    : mcpResources; // 默认同步所有 MCP

  const configPath = app.configPath || adapter.defaultConfigPath(process.platform);

  if (options.dryRun) {
    return {
      success: true,
      message: `[DRY RUN] 将同步 ${enabledMcps.length} 个 MCP 到 ${adapter.displayName} (${configPath})`,
      modifiedFiles: [configPath],
      applicationId: app.id,
      applicationName: app.name,
      adapterType: adapter.type,
    };
  }

  // 步骤 2: 文件写（失败直接返回，不写 log）
  let fileResult: SyncResult;
  try {
    fileResult = adapter.syncMCP(configPath, enabledMcps);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return failResult(applicationId, app.name, adapter.type, msg);
  }

  // 步骤 3: DB log（仅在文件写成功后执行）
  if (fileResult.success) {
    coreLogSync("mcp:sync", applicationId, "success", fileResult.message);
  }

  return {
    ...fileResult,
    applicationId: app.id,
    applicationName: app.name,
    adapterType: adapter.type,
  };
}

// ------------------------------
// 3. 一键全量同步（根据 Profile 批量同步到所有应用）
// ------------------------------
export async function syncAllApplications(
  bindingPairs: Array<{ applicationId: string; providerId: string }>,
  options: SyncOptions = {},
): Promise<SyncResultExtended[]> {
  const results: SyncResultExtended[] = [];
  for (const pair of bindingPairs) {
    const providerResult = await syncApplicationProvider(pair.applicationId, pair.providerId, options);
    results.push(providerResult);

    if (!options.skipMCP) {
      const mcpResult = await syncApplicationMCP(pair.applicationId, options);
      results.push(mcpResult);
    }
  }
  return results;
}

// ------------------------------
// 4. 基于 Policy Bundle 的同步
// ------------------------------
export async function syncFromPolicyBundle(
  applications: Application[],
  bundle: PolicyBundle,
  options: SyncOptions = {},
): Promise<SyncResultExtended[]> {
  // Policy 中指定的 Provider 选择策略
  // MVP：选择第一个 enabled 的 provider 作为默认
  const providers = bundle.policies?.routing?.fallbackProviders || [];
  if (providers.length === 0) {
    return applications.map((app) =>
      failResult(app.id, app.name, "no-provider-in-bundle", "Policy Bundle 中未指定 Provider"),
    );
  }

  const pairs = applications
    .filter((app) => app.enabled)
    .map((app) => ({
      applicationId: app.id,
      providerId: app.desiredState?.providerId || providers[0],
    }));

  return syncAllApplications(pairs, options);
}

// ------------------------------
// 辅助
// ------------------------------
function failResult(
  applicationId: string,
  applicationName: string,
  adapterType: string,
  message: string,
): SyncResultExtended {
  return {
    success: false,
    message,
    modifiedFiles: [],
    applicationId,
    applicationName,
    adapterType,
  };
}

// ------------------------------
// 导出
// ------------------------------
export { getAdapter, listAdapters };
