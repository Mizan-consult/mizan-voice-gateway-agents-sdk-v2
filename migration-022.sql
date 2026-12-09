-- Optional TTS output only, never caller audio. Default off until policy configured.
CREATE TABLE IF NOT EXISTS glassbox_tts_policy(tenant_slug TEXT PRIMARY KEY REFERENCES tenants(slug),enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)));
CREATE TABLE IF NOT EXISTS glassbox_tts_clips(id TEXT PRIMARY KEY,tenant_slug TEXT NOT NULL REFERENCES tenants(slug),session_id TEXT NOT NULL,mime TEXT NOT NULL CHECK(mime IN('audio/wav','audio/mpeg')),sequence INTEGER NOT NULL CHECK(sequence>0),created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL CHECK(expires_at>created_at),state TEXT NOT NULL CHECK(state IN('pending','ready')));
CREATE UNIQUE INDEX IF NOT EXISTS glassbox_tts_clips_scope ON glassbox_tts_clips(tenant_slug,session_id,sequence);
CREATE INDEX IF NOT EXISTS glassbox_tts_clips_expiry ON glassbox_tts_clips(expires_at);
