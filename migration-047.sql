-- Saved report definitions: one tenant-scoped JSON definition per report.
-- The definition is built only from the whitelisted sources and columns in
-- src/lib/skills/report-builder.ts; it is never free-form SQL.
CREATE TABLE IF NOT EXISTS report_definitions (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  name TEXT NOT NULL,
  definition TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_report_definitions_tenant ON report_definitions(tenant_slug, updated_at DESC);
