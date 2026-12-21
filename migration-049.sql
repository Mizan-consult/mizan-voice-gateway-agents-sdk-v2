-- Per-tenant learning policy for the voice agent.
-- Replaces the single deployment-wide LEARNING_OBSERVATION_TENANT /
-- LEARNING_APPLICATION_TENANT environment scope with a tenant-owned row.
-- Observation and application are separate on purpose: a tenant can collect
-- evidence without applying any rule, and no rule is applied without review.
CREATE TABLE IF NOT EXISTS tenant_learning_policy (
    tenant_slug TEXT PRIMARY KEY REFERENCES tenants(slug) ON DELETE CASCADE,
    observation_enabled INTEGER NOT NULL DEFAULT 0,
    application_enabled INTEGER NOT NULL DEFAULT 0,
    min_evidence INTEGER NOT NULL DEFAULT 3,
    updated_by TEXT,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    CHECK (observation_enabled IN (0, 1)),
    CHECK (application_enabled IN (0, 1)),
    CHECK (min_evidence BETWEEN 1 AND 100)
);
