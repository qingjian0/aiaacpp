// ============================================================
// AACP Core - Resource Repository (统一 CRD)
// ============================================================

import { getDb } from "./db";
import type {
  Resource,
  ResourceKind,
  MCPSpec,
  PromptSpec,
  SkillSpec,
  AgentSpec,
} from "./types";
import { generateId, now } from "./types";

function rowToResource(row: any): Resource {
  return {
    id: row.id,
    kind: row.kind as ResourceKind,
    name: row.name,
    spec: row.spec,
    metadata: row.metadata,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listResources(kind?: ResourceKind): Resource[] {
  const db = getDb();
  const rows = kind
    ? db.prepare("SELECT * FROM resources WHERE kind = ? ORDER BY created_at DESC").all(kind)
    : db.prepare("SELECT * FROM resources ORDER BY created_at DESC").all();
  return rows.map(rowToResource);
}

export function getResource(id: string): Resource | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM resources WHERE id = ?").get(id);
  return row ? rowToResource(row) : null;
}

function createResourceBase(
  kind: ResourceKind,
  name: string,
  specObj: unknown,
  metadataObj: unknown = {},
): Resource {
  const db = getDb();
  const id = generateId(kind);
  const timestamp = now();

  db.prepare(
    `INSERT INTO resources (id, kind, name, spec, metadata, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    kind,
    name,
    JSON.stringify(specObj),
    JSON.stringify(metadataObj),
    "1.0.0",
    timestamp,
    timestamp,
  );

  return getResource(id)!;
}

// --------------------
// MCP
// --------------------
export function createMCPResource(name: string, spec: MCPSpec, metadata?: unknown): Resource {
  return createResourceBase("mcp", name, spec, metadata);
}

export function getMCPResources(): Resource[] {
  return listResources("mcp");
}

// --------------------
// Prompt
// --------------------
export function createPromptResource(name: string, spec: PromptSpec, metadata?: unknown): Resource {
  return createResourceBase("prompt", name, spec, metadata);
}

export function getPromptResources(): Resource[] {
  return listResources("prompt");
}

// --------------------
// Skill
// --------------------
export function createSkillResource(name: string, spec: SkillSpec, metadata?: unknown): Resource {
  return createResourceBase("skill", name, spec, metadata);
}

export function getSkillResources(): Resource[] {
  return listResources("skill");
}

// --------------------
// Agent
// --------------------
export function createAgentResource(name: string, spec: AgentSpec, metadata?: unknown): Resource {
  return createResourceBase("agent", name, spec, metadata);
}

export function getAgentResources(): Resource[] {
  return listResources("agent");
}

// --------------------
// Common operations
// --------------------
export function updateResource(
  id: string,
  patch: {
    name?: string;
    spec?: unknown;
    metadata?: unknown;
  },
): Resource | null {
  const db = getDb();
  const existing = getResource(id);
  if (!existing) return null;

  const timestamp = now();
  let setClauses: string[] = [];
  let params: any[] = [];

  if (patch.name !== undefined) {
    setClauses.push("name = ?");
    params.push(patch.name);
  }
  if (patch.spec !== undefined) {
    setClauses.push("spec = ?");
    params.push(JSON.stringify(patch.spec));
  }
  if (patch.metadata !== undefined) {
    setClauses.push("metadata = ?");
    params.push(JSON.stringify(patch.metadata));
  }

  setClauses.push("updated_at = ?");
  params.push(timestamp);
  params.push(id);

  db.prepare(`UPDATE resources SET ${setClauses.join(", ")} WHERE id = ?`).run(...params);
  return getResource(id);
}

export function deleteResource(id: string): boolean {
  const db = getDb();
  const result = db.prepare("DELETE FROM resources WHERE id = ?").run(id);
  return result.changes > 0;
}

// --------------------
// Spec parsers (类型安全)
// --------------------
export function parseMCPSpec(resource: Resource): MCPSpec | null {
  if (resource.kind !== "mcp") return null;
  return JSON.parse(resource.spec) as MCPSpec;
}

export function parsePromptSpec(resource: Resource): PromptSpec | null {
  if (resource.kind !== "prompt") return null;
  return JSON.parse(resource.spec) as PromptSpec;
}

export function parseSkillSpec(resource: Resource): SkillSpec | null {
  if (resource.kind !== "skill") return null;
  return JSON.parse(resource.spec) as SkillSpec;
}

export function parseAgentSpec(resource: Resource): AgentSpec | null {
  if (resource.kind !== "agent") return null;
  return JSON.parse(resource.spec) as AgentSpec;
}
