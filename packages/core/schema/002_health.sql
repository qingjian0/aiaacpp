-- version: 2
-- P2: Provider Health Check Table

CREATE TABLE IF NOT EXISTS provider_health (
  provider_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'unknown',
  latency_ms INTEGER DEFAULT 0,
  last_check_at INTEGER DEFAULT 0,
  last_success_at INTEGER DEFAULT 0,
  error TEXT,
  consecutive_failures INTEGER DEFAULT 0
);
