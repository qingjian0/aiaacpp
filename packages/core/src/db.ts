// ============================================================
// AACP Core - SQLite Database Client
// ============================================================

import Database from "better-sqlite3";
import * as path from "node:path";
import * as fs from "node:fs";

let _db: Database.Database | null = null;

export function getDataDir(): string {
  const home = process.env.HOME || process.env.USERPROFILE || process.cwd();
  const dir = path.join(home, ".aacp", "data");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getDbPath(): string {
  return path.join(getDataDir(), "aacp.db");
}

export function getDb(): Database.Database {
  if (!_db) {
    const dbPath = getDbPath();
    _db = new Database(dbPath);
    _db.pragma("journal_mode = WAL");
    _db.pragma("foreign_keys = ON");
    runMigrations(_db);
  }
  return _db;
}

export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

// ------------------------------
// Migrations (loaded from schema/*.sql)
// ------------------------------

const SCHEMA_DIR = path.join(__dirname, "..", "schema");

function splitStatements(sql: string): string[] {
  return sql
    .split(/;\s*\n|;\s*$/)
    .map((s) => {
      const lines = s.split("\n");
      let i = 0;
      while (i < lines.length && lines[i].trim().startsWith("--")) i++;
      return lines.slice(i).join("\n").trim();
    })
    .filter((s) => s.length > 0);
}

function extractVersion(content: string): number {
  const match = content.match(/--\s*version:\s*(\d+)/);
  return match ? parseInt(match[1], 10) : 0;
}

function loadMigrationsFromDisk(): Array<{
  version: number;
  statements: string[];
}> {
  if (!fs.existsSync(SCHEMA_DIR)) {
    return [];
  }
  const files = fs
    .readdirSync(SCHEMA_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const migrations = files
    .map((file) => {
      const fullPath = path.join(SCHEMA_DIR, file);
      const content = fs.readFileSync(fullPath, "utf-8");
      const version = extractVersion(content);
      if (version <= 0) {
        return null;
      }
      return {
        version,
        statements: splitStatements(content),
      };
    })
    .filter((m): m is { version: number; statements: string[] } => m !== null);

  migrations.sort((a, b) => a.version - b.version);
  return migrations;
}

function runMigrations(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  )`);

  const row = db.prepare("SELECT MAX(version) as v FROM schema_version").get() as
    | { v: number | null }
    | undefined;
  const currentVersion = row?.v ?? 0;

  const migrations = loadMigrationsFromDisk();

  for (const migration of migrations) {
    if (migration.version > currentVersion) {
      const tx = db.transaction(() => {
        for (const sql of migration.statements) {
          db.exec(sql);
        }
        db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)").run(
          migration.version,
          Date.now(),
        );
      });
      tx();
    }
  }
}
