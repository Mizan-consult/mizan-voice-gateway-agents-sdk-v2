-- Optional Zoho integrations. Apply after 001–007; additive and repeatable.
CREATE TABLE IF NOT EXISTS zoho_integrations (
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 service TEXT NOT NULL CHECK(service IN ('crm','desk','bookings','billing')),
 region TEXT NOT NULL CHECK(region IN ('us','eu','in','au','jp','ca')),
 config_json TEXT NOT NULL, secret_enc TEXT, revision TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
 updated_at INTEGER NOT NULL DEFAULT(unixepoch()),
 PRIMARY KEY(tenant_slug,service)
);
-- No contact payloads, transcripts, tokens or provider error bodies here.
-- A pending export is NEVER automatically replayed after an ambiguous timeout.
CREATE TABLE IF NOT EXISTS zoho_exports (
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE, service TEXT NOT NULL CHECK(service IN ('crm','desk')),
 session_id TEXT NOT NULL REFERENCES call_sessions(id) ON DELETE CASCADE, connection_revision TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','confirmed')),
 external_id TEXT, created_at INTEGER NOT NULL DEFAULT(unixepoch()),
 updated_at INTEGER NOT NULL DEFAULT(unixepoch()),
 PRIMARY KEY(tenant_slug,service,session_id)
);
-- Preserve the previous calendar so disconnecting Bookings can restore it.
CREATE TABLE IF NOT EXISTS zoho_calendar_backup (
 tenant_slug TEXT PRIMARY KEY REFERENCES tenants(slug) ON DELETE CASCADE, provider TEXT NOT NULL,
 config_json TEXT NOT NULL, secret_enc TEXT NOT NULL, enabled INTEGER NOT NULL
);
