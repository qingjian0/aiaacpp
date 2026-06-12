// ============================================================
// AACP Core - Provider Repository
// ============================================================

import { getDb } from "./db";
import type { Provider, ProviderType, Endpoint } from "./types";
import { generateId, now } from "./types";

function rowToProvider(row: any): Provider {
  return {
    id: row.id,
    name: row.name,
    type: row.type as ProviderType,
    endpoints: JSON.parse(row.endpoints || "[]"),
    credentialRef: row.credential_ref,
    enabled: row.enabled === 1,
    routingConfig: JSON.parse(row.routing_config || "{}"),
    fallbackConfig: JSON.parse(row.fallback_config || "{}"),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listProviders(): Provider[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM providers ORDER BY created_at DESC").all();
  return rows.map(rowToProvider);
}

export function getProvider(id: string): Provider | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM providers WHERE id = ?").get(id);
  return row ? rowToProvider(row) : null;
}

export function createProvider(input: {
  name: string;
  type: ProviderType;
  apiKey: string;
  endpoint?: string;
  enabled?: boolean;
}): Provider {
  const db = getDb();
  const id = generateId("prov");
  const timestamp = now();
  const endpoint: Endpoint = {
    id: generateId("ep"),
    url: input.endpoint || defaultEndpointForType(input.type),
    isDefault: true,
  };
  const credId = generateId("cred");

  const tx = db.transaction(() => {
    // Store encrypted credential
    db.prepare("INSERT INTO credentials (id, encrypted_value, created_at) VALUES (?, ?, ?)").run(
      credId,
      encryptCred(input.apiKey),
      timestamp,
    );

    db.prepare(
      `INSERT INTO providers (id, name, type, endpoints, credential_ref, enabled, routing_config, fallback_config, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name,
      input.type,
      JSON.stringify([endpoint]),
      `vault://${credId}`,
      input.enabled !== false ? 1 : 0,
      JSON.stringify({ primary: false, weight: 1 }),
      JSON.stringify({ enabled: false, providers: [] }),
      timestamp,
      timestamp,
    );
  });
  tx();

  return getProvider(id)!;
}

export function updateProvider(
  id: string,
  patch: {
    name?: string;
    type?: ProviderType;
    endpoint?: string;
    apiKey?: string;
    enabled?: boolean;
  },
): Provider | null {
  const db = getDb();
  const existing = getProvider(id);
  if (!existing) return null;

  const timestamp = now();
  let setClauses: string[] = [];
  let params: any[] = [];

  if (patch.name !== undefined) {
    setClauses.push("name = ?");
    params.push(patch.name);
  }
  if (patch.type !== undefined) {
    setClauses.push("type = ?");
    params.push(patch.type);
  }
  if (patch.enabled !== undefined) {
    setClauses.push("enabled = ?");
    params.push(patch.enabled ? 1 : 0);
  }
  if (patch.endpoint) {
    const newEndpoints = existing.endpoints.map((e) =>
      e.isDefault ? { ...e, url: patch.endpoint! } : e,
    );
    setClauses.push("endpoints = ?");
    params.push(JSON.stringify(newEndpoints));
  }
  if (patch.apiKey) {
    const credId = existing.credentialRef.replace("vault://", "");
    db.prepare("UPDATE credentials SET encrypted_value = ? WHERE id = ?").run(
      encryptCred(patch.apiKey),
      credId,
    );
  }

  setClauses.push("updated_at = ?");
  params.push(timestamp);
  params.push(id);

  db.prepare(`UPDATE providers SET ${setClauses.join(", ")} WHERE id = ?`).run(...params);
  return getProvider(id);
}

export function deleteProvider(id: string): boolean {
  const db = getDb();
  const existing = getProvider(id);
  if (!existing) return false;

  const tx = db.transaction(() => {
    db.prepare("DELETE FROM providers WHERE id = ?").run(id);
    const credId = existing.credentialRef.replace("vault://", "");
    db.prepare("DELETE FROM credentials WHERE id = ?").run(credId);
  });
  tx();
  return true;
}

export function getProviderApiKey(providerId: string): string | null {
  const db = getDb();
  const provider = getProvider(providerId);
  if (!provider) return null;
  const credId = provider.credentialRef.replace("vault://", "");
  const row = db.prepare("SELECT encrypted_value FROM credentials WHERE id = ?").get(credId) as {
    encrypted_value: string;
  } | undefined;
  return row ? decryptCred(row.encrypted_value) : null;
}

export function getProviderDefaultEndpoint(providerId: string): string | null {
  const provider = getProvider(providerId);
  if (!provider) return null;
  const def = provider.endpoints.find((e) => e.isDefault);
  return def?.url || null;
}

// --------------------
// Helpers
// --------------------

function defaultEndpointForType(type: ProviderType): string {
  const map: Record<ProviderType, string> = {
    openai: "https://api.openai.com/v1",
    anthropic: "https://api.anthropic.com/v1",
    gemini: "https://generativelanguage.googleapis.com/v1beta",
    deepseek: "https://api.deepseek.com/v1",
    ollama: "http://localhost:11434/v1",
    lmstudio: "http://localhost:1234/v1",
    vllm: "http://localhost:8000/v1",
    localai: "http://localhost:8080/v1",
    openrouter: "https://openrouter.ai/api/v1",
    siliconflow: "https://api.siliconflow.cn/v1",
    groq: "https://api.groq.com/openai/v1",
    together: "https://api.together.xyz/v1",
    fireworks: "https://api.fireworks.ai/inference/v1",
  };
  return map[type] || "";
}

// ------------------------------
// P3: Secret 管理（替换原 base64 "加密"）
//
//   master.key: ~/.aacp/master.key
//   - 首次启动自动生成 32 字节随机 key
//   - chmod 600，与数据库分离
//   - 数据库中仅存 iv:authTag:ciphertext
//
//   加密算法: AES-256-GCM（业界标准）
//   存储格式: <base64(iv)>:<base64(authTag)>:<base64(ciphertext)>
// ------------------------------

import * as crypto from "node:crypto";
import { getDataDir } from "./db";
import * as fs from "node:fs";
import * as path from "node:path";

let _cachedMasterKey: Buffer | null = null;

function getMasterKeyPath(): string {
  return path.join(getDataDir(), "..", "master.key"); // ~/.aacp/master.key（与 data 同级）
}

function getOrCreateMasterKey(): Buffer {
  if (_cachedMasterKey) return _cachedMasterKey;
  const keyPath = path.resolve(getMasterKeyPath());

  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath);
    if (raw.length !== 32) {
      throw new Error(
        `master.key corrupted: expected 32 bytes, got ${raw.length}. Please delete ${keyPath} and restart.`,
      );
    }
    _cachedMasterKey = raw;
  } else {
    // 首次生成：256-bit 随机密钥
    const newKey = crypto.randomBytes(32);
    // 确保目录存在
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, newKey, { mode: 0o600 });
    // 某些系统 writeFileSync 后 mode 被 umask 影响，显式 chmod
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {}
    _cachedMasterKey = newKey;
  }
  return _cachedMasterKey;
}

function encryptAES256GCM(plaintext: string, key: Buffer): string {
  const iv = crypto.randomBytes(12); // GCM 推荐 12 字节
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv.toString("base64"), authTag.toString("base64"), encrypted.toString("base64")].join(":");
}

function decryptAES256GCM(blob: string, key: Buffer): string | null {
  try {
    const parts = blob.split(":");
    if (parts.length !== 3) return null;
    const [ivB64, tagB64, ctB64] = parts;
    const iv = Buffer.from(ivB64, "base64");
    const authTag = Buffer.from(tagB64, "base64");
    const encrypted = Buffer.from(ctB64, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    return null; // 验证失败或 key 不匹配
  }
}

// 重写加密/解密逻辑（替换旧 base64 版本）
function encryptCred(value: string): string {
  const key = getOrCreateMasterKey();
  return encryptAES256GCM(value, key);
}

function decryptCred(encrypted: string): string {
  // 兼容：如果看起来像旧格式（纯 base64），尝试降级解码
  const looksLikeNewFormat = encrypted.includes(":") && encrypted.split(":").length === 3;
  if (looksLikeNewFormat) {
    const key = getOrCreateMasterKey();
    const plain = decryptAES256GCM(encrypted, key);
    if (plain !== null) return plain;
    // 解密失败：fallback 到旧 base64（兼容老数据，防止升级后无法读取）
  }
  // 旧格式：纯 base64（v1 数据）
  try {
    return Buffer.from(encrypted, "base64").toString("utf8");
  } catch {
    return "";
  }
}

// ============================================================
// P2: Provider Health Check（避免运行时调用时才知道 Provider 不可用）
//
//   - provider_health 表：每次 check 的结果
//   - /v1/models 或等效轻量请求：不消耗 token，快速返回
//   - Gateway selectProvider 优先选择 healthy 状态的 provider
//   - 后台每 5 分钟自动检查一次
//
//   Status 定义：
//     healthy    - 最近检查成功，latency < 10s
//     degraded   - 检查成功但 latency > 5s（慢但可工作）
//     unhealthy  - 最近检查失败
//     unknown    - 从未检查
// ============================================================

const HEALTH_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 分钟
const HEALTH_CHECK_TIMEOUT_MS = 10000; // 10s 上限
const DEGRADED_LATENCY_MS = 5000; // 5s 以上标记 degraded

export interface ProviderHealth {
  providerId: string;
  status: "healthy" | "degraded" | "unhealthy" | "unknown";
  latencyMs: number;
  lastCheckAt: number;
  lastSuccessAt: number;
  error?: string;
  consecutiveFailures: number;
}

function statusFromResult(success: boolean, latencyMs: number): "healthy" | "degraded" | "unhealthy" {
  if (!success) return "unhealthy";
  if (latencyMs > DEGRADED_LATENCY_MS) return "degraded";
  return "healthy";
}

function writeHealth(providerId: string, h: Omit<ProviderHealth, "providerId">): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO provider_health (provider_id, status, latency_ms, last_check_at, last_success_at, error, consecutive_failures)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider_id) DO UPDATE SET
       status = excluded.status,
       latency_ms = excluded.latency_ms,
       last_check_at = excluded.last_check_at,
       last_success_at = excluded.last_success_at,
       error = excluded.error,
       consecutive_failures = excluded.consecutive_failures`,
  ).run(
    providerId,
    h.status,
    h.latencyMs,
    h.lastCheckAt,
    h.lastSuccessAt,
    h.error || null,
    h.consecutiveFailures,
  );
}

function incFailure(providerId: string): number {
  const cur = getProviderHealth(providerId);
  return (cur?.consecutiveFailures || 0) + 1;
}

function incSuccess(providerId: string): number {
  return 0;
}

// 轻量连接测试：对 /v1/models 做 HEAD / GET，对 anthropic / gemini 使用自定义检查
async function lightCheck(
  endpoint: string,
  apiKey: string,
  providerType: string,
): Promise<{ success: boolean; error?: string; latencyMs: number }> {
  const start = Date.now();

  try {
    let url: string;
    let headers: Record<string, string>;
    let method: "GET" | "POST";
    let body: string | undefined;

    if (providerType === "anthropic") {
      // Anthropic 没有 /v1/models，发一个 tiny chat completion 快速测试
      url = `${endpoint.replace(/\/$/, "")}/messages`;
      headers = {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      };
      method = "POST";
      body = JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      });
    } else if (providerType === "gemini") {
      // Gemini: /v1beta/models 需要 key，这里我们用裸 key + GET
      url = `${endpoint.replace(/\/$/, "")}/models?key=${encodeURIComponent(apiKey)}`;
      headers = { "content-type": "application/json" };
      method = "GET";
    } else {
      // OpenAI 兼容：/v1/models (轻量)
      url = `${endpoint.replace(/\/$/, "")}/models`;
      headers = { authorization: `Bearer ${apiKey}` };
      method = "GET";
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS);

    const resp = await globalThis.fetch(url, {
      method,
      headers,
      body,
      signal: controller.signal as any,
    });

    clearTimeout(timeoutId);

    if (resp.ok) {
      return { success: true, latencyMs: Date.now() - start };
    }
    // 401/403 也算"网络可达但鉴权失败"——告诉用户 key 有问题
    const text = await resp.text().catch(() => "");
    return {
      success: false,
      error: `HTTP ${resp.status} ${text.slice(0, 120)}`,
      latencyMs: Date.now() - start,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message ? err.message.slice(0, 200) : String(err).slice(0, 200),
      latencyMs: Date.now() - start,
    };
  }
}

export async function checkProviderHealth(providerId: string): Promise<ProviderHealth> {
  const provider = getProvider(providerId);
  if (!provider) {
    return {
      providerId,
      status: "unhealthy",
      latencyMs: 0,
      lastCheckAt: Date.now(),
      lastSuccessAt: 0,
      error: "Provider not found",
      consecutiveFailures: incFailure(providerId),
    };
  }

  const apiKey = getProviderApiKey(providerId);
  const endpoint = getProviderDefaultEndpoint(providerId);

  if (!apiKey || !endpoint) {
    const h: ProviderHealth = {
      providerId,
      status: "unhealthy",
      latencyMs: 0,
      lastCheckAt: Date.now(),
      lastSuccessAt: 0,
      error: "Missing API key or endpoint",
      consecutiveFailures: incFailure(providerId),
    };
    writeHealth(providerId, h);
    return h;
  }

  const result = await lightCheck(endpoint, apiKey, provider.type);
  const status = statusFromResult(result.success, result.latencyMs);
  const h: ProviderHealth = {
    providerId,
    status,
    latencyMs: result.latencyMs,
    lastCheckAt: Date.now(),
    lastSuccessAt: result.success ? Date.now() : (getProviderHealth(providerId)?.lastSuccessAt || 0),
    error: result.error,
    consecutiveFailures: result.success ? 0 : incFailure(providerId),
  };
  writeHealth(providerId, h);
  return h;
}

// 批量并行检查（有并发限制，避免打暴 API）
export async function runAllHealthChecks(): Promise<ProviderHealth[]> {
  const providers = listProviders().filter((p) => p.enabled);
  const results: ProviderHealth[] = [];
  const CONCURRENCY = 3;

  for (let i = 0; i < providers.length; i += CONCURRENCY) {
    const batch = providers.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map((p) => checkProviderHealth(p.id).catch((e): ProviderHealth => ({
        providerId: p.id,
        status: "unhealthy",
        latencyMs: 0,
        lastCheckAt: Date.now(),
        lastSuccessAt: 0,
        error: String(e).slice(0, 200),
        consecutiveFailures: incFailure(p.id),
      }))),
    );
    results.push(...batchResults);
  }
  return results;
}

export function getProviderHealth(providerId: string): ProviderHealth | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM provider_health WHERE provider_id = ?")
    .get(providerId) as any;
  if (!row) return null;
  return {
    providerId: row.provider_id,
    status: row.status as ProviderHealth["status"],
    latencyMs: row.latency_ms,
    lastCheckAt: row.last_check_at,
    lastSuccessAt: row.last_success_at,
    error: row.error || undefined,
    consecutiveFailures: row.consecutive_failures || 0,
  };
}

export function listProviderHealth(): ProviderHealth[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM provider_health").all() as any[];
  return rows.map((row) => ({
    providerId: row.provider_id,
    status: row.status as ProviderHealth["status"],
    latencyMs: row.latency_ms,
    lastCheckAt: row.last_check_at,
    lastSuccessAt: row.last_success_at,
    error: row.error || undefined,
    consecutiveFailures: row.consecutive_failures || 0,
  }));
}

// 后台健康检查：启动后每 5 分钟检查一次（非阻塞）
let _healthCheckTimer: any = null;
let _healthCheckRunning = false;

export function startHealthCheckScheduler(): void {
  if (_healthCheckTimer) return; // 已经启动
  const tick = async () => {
    if (_healthCheckRunning) return;
    _healthCheckRunning = true;
    try {
      await runAllHealthChecks();
    } catch (e) {
      // swallow - 后台任务不能抛异常
    } finally {
      _healthCheckRunning = false;
    }
  };
  // 启动时先检查一次（延迟 2s，避免初始化期的阻塞）
  setTimeout(tick, 2000);
  _healthCheckTimer = setInterval(tick, HEALTH_CHECK_INTERVAL_MS);

  // 防止 Node.js 进程因为 setInterval 而"挂起"：让它 unref
  if (typeof _healthCheckTimer?.unref === "function") {
    _healthCheckTimer.unref();
  }
}

export function stopHealthCheckScheduler(): void {
  if (_healthCheckTimer) {
    clearInterval(_healthCheckTimer);
    _healthCheckTimer = null;
  }
}
