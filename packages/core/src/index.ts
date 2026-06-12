// ============================================================
// AACP Core - Public API
// ============================================================

export * from "./types";

export {
  listProviders,
  getProvider,
  createProvider,
  updateProvider,
  deleteProvider,
  getProviderApiKey,
  getProviderDefaultEndpoint,
  checkProviderHealth,
  runAllHealthChecks,
  getProviderHealth,
  listProviderHealth,
  startHealthCheckScheduler,
  stopHealthCheckScheduler,
} from "./provider-repo";

export {
  listApplications,
  getApplication,
  createApplication,
  updateApplication,
  bindApplication,
  deleteApplication,
  getPredefinedApplications,
} from "./application-repo";

export {
  listResources,
  getResource,
  createMCPResource,
  getMCPResources,
  createPromptResource,
  getPromptResources,
  createSkillResource,
  getSkillResources,
  createAgentResource,
  getAgentResources,
  updateResource,
  deleteResource,
  parseMCPSpec,
  parsePromptSpec,
  parseSkillSpec,
  parseAgentSpec,
} from "./resource-repo";

export {
  listPolicyBundles,
  getActivePolicyBundle,
  createPolicyBundle,
  activatePolicyBundle,
  deletePolicyBundle,
  logSync,
  listSyncLogs,
  logCost,
  getCostSummary,
  getDailyCost,
  getProviderQuota,
  setProviderQuota,
  checkProviderQuota,
  listProviderQuotas,
  disableProviderQuota,
} from "./policy-repo";

export { getDb, closeDb, getDataDir, getDbPath } from "./db";

export {
  startMcp,
  stopMcp,
  stopAllMcps,
  healthCheckMcp,
  listMcpStatus,
  sendToMcp,
  getMcpCapabilities,
} from "./mcp-manager";

export {
  isCircuitOpen,
  recordSuccess,
  recordFailure,
  listCircuitStates,
  resetCircuit,
  resetAllCircuits,
  startCircuitSync,
  stopCircuitSync,
} from "./provider-circuit";

export {
  eventBus,
  emitProviderCreated,
  emitProviderDeleted,
  emitApplicationBound,
  emitApplicationSynced,
  emitApplicationSyncFailed,
  emitMcpStarted,
  emitMcpStopped,
  emitMcpCrashed,
  emitGatewayCalled,
  emitCircuitOpened,
  emitCircuitClosed,
  emitCircuitHalfOpen,
  emitQuotaExceeded,
  emitCostLogged,
  emitHealthDegraded,
  emitHealthUnhealthy,
  emitHealthRecovered,
  listEventNames,
} from "./event-bus";
