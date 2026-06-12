-- version: 3
-- P7: Provider Quota & Cost Tracking

CREATE TABLE IF NOT EXISTS provider_quotas (
  provider_id TEXT PRIMARY KEY,
  max_cost_per_day REAL NOT NULL DEFAULT 1.0,
  max_calls_per_day INTEGER NOT NULL DEFAULT 1000,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
