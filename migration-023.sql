-- Durable replay for voice background events; no new Cloudflare resources.
CREATE TABLE IF NOT EXISTS voice_background_outbox (
 event_id TEXT PRIMARY KEY,
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 session_id TEXT NOT NULL,
 event_type TEXT NOT NULL CHECK(event_type IN ('record_turn','end_session','record_usage')),
 payload_enc TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 next_attempt_at INTEGER NOT NULL DEFAULT (unixepoch()+300),
 recovery_attempts INTEGER NOT NULL DEFAULT 0 CHECK(recovery_attempts>=0)
);
CREATE INDEX IF NOT EXISTS voice_background_outbox_due ON voice_background_outbox(next_attempt_at,created_at);
