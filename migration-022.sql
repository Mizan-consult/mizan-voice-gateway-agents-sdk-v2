-- Additive. Index only: no recording is captured or granted consent by this migration.
-- A trusted recording producer must obtain and persist explicit consent before indexing.
CREATE TABLE IF NOT EXISTS glassbox_recordings (
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 session_id TEXT NOT NULL REFERENCES call_sessions(id) ON DELETE CASCADE,
 object_key TEXT NOT NULL UNIQUE,
 media_type TEXT NOT NULL CHECK(media_type IN ('audio/wav','audio/mpeg','audio/ogg','audio/webm')),
 consent_at INTEGER NOT NULL CHECK(consent_at>0),
 expires_at INTEGER NOT NULL CHECK(expires_at>consent_at AND expires_at<=consent_at+2592000),
 revoked_at INTEGER,
 PRIMARY KEY(tenant_slug,session_id)
);
CREATE INDEX IF NOT EXISTS glassbox_recording_expiry ON glassbox_recordings(expires_at);
