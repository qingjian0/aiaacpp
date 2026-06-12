// ============================================================
// AACP Core - Application Repository
// ============================================================

import { getDb } from "./db";
import type { Application, ApplicationType, AppStatus, AppDesiredState } from "./types";
import { generateId, now } from "./types";

function rowToApplication(row: any): Application {
  return {
    id: row.id,
    name: row.name,
    type: row.type as ApplicationType,
    status: row.status as AppStatus,
    configPath: row.config_path || undefined,
    installPath: row.install_path || undefined,
    desiredState: JSON.parse(row.desired_state || "{}"),
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listApplications(): Application[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM applications ORDER BY created_at DESC").all();
  return rows.map(rowToApplication);
}

export function getApplication(id: string): Application | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM applications WHERE id = ?").get(id);
  return row ? rowToApplication(row) : null;
}

export function createApplication(input: {
  name: string;
  type: ApplicationType;
  configPath?: string;
  installPath?: string;
  enabled?: boolean;
}): Application {
  const db = getDb();
  const id = generateId("app");
  const timestamp = now();

  const defaultDesiredState: AppDesiredState = {
    bindingMode: "global",
    mcps: [],
  };

  db.prepare(
    `INSERT INTO applications (id, name, type, status, config_path, install_path, desired_state, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.name,
    input.type,
    "not-installed",
    input.configPath || null,
    input.installPath || null,
    JSON.stringify(defaultDesiredState),
    input.enabled !== false ? 1 : 0,
    timestamp,
    timestamp,
  );

  return getApplication(id)!;
}

export function updateApplication(
  id: string,
  patch: {
    name?: string;
    status?: AppStatus;
    configPath?: string;
    installPath?: string;
    enabled?: boolean;
    desiredState?: AppDesiredState;
  },
): Application | null {
  const db = getDb();
  const existing = getApplication(id);
  if (!existing) return null;

  const timestamp = now();
  let setClauses: string[] = [];
  let params: any[] = [];

  if (patch.name !== undefined) {
    setClauses.push("name = ?");
    params.push(patch.name);
  }
  if (patch.status !== undefined) {
    setClauses.push("status = ?");
    params.push(patch.status);
  }
  if (patch.configPath !== undefined) {
    setClauses.push("config_path = ?");
    params.push(patch.configPath || null);
  }
  if (patch.installPath !== undefined) {
    setClauses.push("install_path = ?");
    params.push(patch.installPath || null);
  }
  if (patch.enabled !== undefined) {
    setClauses.push("enabled = ?");
    params.push(patch.enabled ? 1 : 0);
  }
  if (patch.desiredState !== undefined) {
    setClauses.push("desired_state = ?");
    params.push(JSON.stringify(patch.desiredState));
  }

  setClauses.push("updated_at = ?");
  params.push(timestamp);
  params.push(id);

  db.prepare(`UPDATE applications SET ${setClauses.join(", ")} WHERE id = ?`).run(...params);
  return getApplication(id);
}

export function bindApplication(
  appId: string,
  binding: {
    mode: "global" | "independent";
    providerId?: string;
    modelId?: string;
    mcps?: string[];
  },
): Application | null {
  const existing = getApplication(appId);
  if (!existing) return null;

  const desiredState: AppDesiredState = {
    bindingMode: binding.mode,
    providerId: binding.providerId,
    modelId: binding.modelId,
    mcps: binding.mcps ?? existing.desiredState.mcps ?? [],
  };

  return updateApplication(appId, { desiredState });
}

export function deleteApplication(id: string): boolean {
  const db = getDb();
  const result = db.prepare("DELETE FROM applications WHERE id = ?").run(id);
  return result.changes > 0;
}

// --------------------
// Predefined Applications (开箱即用)
// --------------------

export function getPredefinedApplications(): Array<{
  type: ApplicationType;
  name: string;
  defaultConfigPath: (platform: NodeJS.Platform) => string | undefined;
}> {
  return [
    {
      type: "claude-code",
      name: "Claude Code",
      defaultConfigPath: (platform) => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        if (platform === "win32") {
          return `${home}\\.anthropic\\claude.json`;
        }
        return `${home}/.anthropic/claude.json`;
      },
    },
    {
      type: "codex",
      name: "OpenAI Codex",
      defaultConfigPath: (platform) => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        if (platform === "win32") {
          return `${home}\\.codex\\config.json`;
        }
        return `${home}/.codex/config.json`;
      },
    },
    {
      type: "gemini-cli",
      name: "Gemini CLI",
      defaultConfigPath: (platform) => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        if (platform === "win32") {
          return `${home}\\.gemini\\config.json`;
        }
        return `${home}/.gemini/config.json`;
      },
    },
    {
      type: "opencode",
      name: "OpenCode",
      defaultConfigPath: (platform) => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        if (platform === "win32") {
          return `${home}\\.opencode\\config.json`;
        }
        return `${home}/.opencode/config.json`;
      },
    },
    {
      type: "openclaw",
      name: "OpenClaw",
      defaultConfigPath: (platform) => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        if (platform === "win32") {
          return `${home}\\.openclaw\\config.json`;
        }
        return `${home}/.openclaw/config.json`;
      },
    },
    {
      type: "hermes",
      name: "Hermes Agent",
      defaultConfigPath: (platform) => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        if (platform === "win32") {
          return `${home}\\.hermes\\config.json`;
        }
        return `${home}/.hermes/config.json`;
      },
    },
    {
      type: "cursor",
      name: "Cursor Editor",
      defaultConfigPath: (platform) => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        if (platform === "win32") {
          return `${home}\\.cursor\\config.json`;
        }
        return `${home}/.cursor/config.json`;
      },
    },
    {
      type: "windsor",
      name: "Windsor",
      defaultConfigPath: (platform) => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        if (platform === "win32") {
          return `${home}\\.windsor\\config.json`;
        }
        return `${home}/.windsor/config.json`;
      },
    },
  ];
}
