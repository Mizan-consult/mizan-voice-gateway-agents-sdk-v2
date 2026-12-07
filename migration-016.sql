-- Short-lived, single-use Zoho CRM authorization grants. Stores hashes only.
CREATE TABLE IF NOT EXISTS zoho_oauth_states_v2 (
  state_hash TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  client_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (tenant_slug, actor_id, session_hash)
);
CREATE INDEX IF NOT EXISTS zoho_oauth_states_v2_expiry ON zoho_oauth_states_v2(expires_at);
