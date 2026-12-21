-- CRM autopilot activity timeline (crm-autopilot skill).
-- Anchored to business_opportunities by id and business_customers by phone_key;
-- UNIQUE (tenant_slug, idempotency_key) is what makes activity logging idempotent.
CREATE TABLE IF NOT EXISTS crm_autopilot_activities (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  opportunity_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('call','message','email','meeting','note')),
  summary TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  source_kind TEXT,
  source_id TEXT,
  idempotency_key TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (tenant_slug, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_crm_autopilot_activities_tenant
  ON crm_autopilot_activities(tenant_slug, opportunity_id, occurred_at DESC);
