-- Owner-confirmed business actions. Existing Glass Box and provider receipts remain authoritative.
CREATE TABLE IF NOT EXISTS zoho_owner_scopes (
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 service TEXT NOT NULL CHECK(service IN ('crm','desk')),
 region TEXT NOT NULL,
 organization_id TEXT NOT NULL,
 connection_revision TEXT NOT NULL,
 verified_by TEXT NOT NULL,
 verified_at INTEGER NOT NULL DEFAULT (unixepoch()),
 PRIMARY KEY(tenant_slug,service),
 UNIQUE(service,region,organization_id)
);
CREATE TABLE IF NOT EXISTS owner_business_actions (
 id TEXT PRIMARY KEY,
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 conversation_id TEXT NOT NULL,
 actor_channel TEXT NOT NULL,
 actor_sender TEXT NOT NULL,
 service TEXT NOT NULL CHECK(service IN ('crm','desk')),
 session_id TEXT NOT NULL,
 connection_revision TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'awaiting_confirmation' CHECK(state IN ('awaiting_confirmation','cancelled','executing','confirmed','unconfirmed','failed')),
 external_id TEXT,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 expires_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS owner_business_actions_scope ON owner_business_actions(tenant_slug,conversation_id,created_at);
