-- Phase 1 observations are separate from the active learnings table.
CREATE TABLE IF NOT EXISTS learning_observation_events (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES call_sessions(id) ON DELETE CASCADE,
  evaluator_version TEXT NOT NULL,
  signals_json TEXT NOT NULL CHECK(length(signals_json) <= 2048 AND json_valid(signals_json)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  processed_at INTEGER,
  PRIMARY KEY (tenant_slug, session_id, evaluator_version)
);

CREATE INDEX IF NOT EXISTS learning_observation_queue
  ON learning_observation_events(tenant_slug, evaluator_version, created_at)
  WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS learning_observation_candidates (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  evaluator_version TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  category TEXT NOT NULL,
  rule_ar TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state = 'pending'),
  evidence_count INTEGER NOT NULL DEFAULT 1,
  max_confidence INTEGER NOT NULL CHECK(max_confidence BETWEEN 0 AND 100),
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_slug, evaluator_version, fingerprint)
);
