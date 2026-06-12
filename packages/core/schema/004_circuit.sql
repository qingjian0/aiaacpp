-- version: 4
-- P9: Provider Circuit Breaker
-- State machine: closed -> open -> half_open -> closed | open

CREATE TABLE IF NOT EXISTS provider_circuit (
  provider_id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'closed',
  failure_count INTEGER NOT NULL DEFAULT 0,
  consecutive_successes INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER NOT NULL DEFAULT 0,
  half_open_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
