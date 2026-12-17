-- Additive indexes for Glass Box execution-evidence keyset pagination.
-- No table, column or existing row changes.
CREATE INDEX IF NOT EXISTS idx_integration_actions_tenant_updated
  ON integration_actions(tenant_slug, updated_at DESC, provider, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_company_audit_tenant_at
  ON company_audit(tenant_slug, at DESC, seq DESC);
CREATE INDEX IF NOT EXISTS idx_glassbox_events_tenant_time
  ON glassbox_operation_events(tenant_slug, occurred_at DESC, event_id DESC);
CREATE INDEX IF NOT EXISTS idx_owner_actions_tenant_updated
  ON owner_business_actions(tenant_slug, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_zoho_exports_tenant_updated
  ON zoho_exports(tenant_slug, updated_at DESC, service, session_id);
