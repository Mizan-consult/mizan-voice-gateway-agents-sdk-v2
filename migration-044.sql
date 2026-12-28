-- Agent quality evaluation summaries (P6).
-- Tenant-scoped aggregate metrics only: no transcripts, no caller identifiers,
-- no audio. One row per (run, dimension). Retention is configurable through
-- EVALUATION_RETENTION_DAYS (see src/lib/retention.ts).
CREATE TABLE IF NOT EXISTS agent_quality_evaluations (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    run_id TEXT NOT NULL,
    dimension TEXT NOT NULL,
    total INTEGER NOT NULL DEFAULT 0,
    passed INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    pass_rate INTEGER NOT NULL DEFAULT 0,
    failure_categories TEXT NOT NULL DEFAULT '{}',
    average_latency_ms INTEGER,
    average_score INTEGER,
    source TEXT NOT NULL DEFAULT 'deterministic',
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_aqe_tenant_dim ON agent_quality_evaluations(tenant_slug, dimension, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_aqe_run ON agent_quality_evaluations(run_id);
CREATE INDEX IF NOT EXISTS idx_aqe_created ON agent_quality_evaluations(created_at);
