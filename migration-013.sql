-- Zoho Billing/Subscriptions integration. Apply after 001-012; additive and repeatable.
CREATE TABLE IF NOT EXISTS zoho_billing_exports (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES call_sessions(id) ON DELETE CASCADE,
  connection_revision TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft','pending_review','approved','sent','cancelled')),
  external_id TEXT,
  invoice_json TEXT NOT NULL,
  reviewed_by TEXT,
  reviewed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT(unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT(unixepoch()),
  PRIMARY KEY(tenant_slug,session_id)
);
CREATE INDEX IF NOT EXISTS zoho_billing_pending_review ON zoho_billing_exports(tenant_slug,status) WHERE status='pending_review';
