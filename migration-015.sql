-- Mizan Mobile Gateway: tenant-scoped, revocable device credentials and status.
-- Secrets are stored as SHA-256 hashes; the plaintext is returned only once at enrollment.
CREATE TABLE IF NOT EXISTS voice_devices (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  secret_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- active | revoked
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  rotated_at INTEGER,
  revoked_at INTEGER,
  last_seen_at INTEGER,
  last_heartbeat_at INTEGER,
  active_session_id TEXT,
  active_call_started_at INTEGER,
  app_version TEXT,
  android_sdk INTEGER,
  shizuku_state TEXT,
  audio_ready INTEGER,
  network_quality TEXT,
  battery_optimized INTEGER,
  capabilities_json TEXT,
  FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_voice_devices_tenant ON voice_devices(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_voice_devices_seen ON voice_devices(last_seen_at DESC);

-- One-time nonces make signed device requests non-replayable inside the timestamp window.
CREATE TABLE IF NOT EXISTS voice_device_nonces (
  device_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, nonce)
);
CREATE INDEX IF NOT EXISTS idx_voice_device_nonces_expiry ON voice_device_nonces(expires_at);

-- Append-only operational events. No caller numbers, names or audio content.
CREATE TABLE IF NOT EXISTS voice_device_events (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  tenant_slug TEXT NOT NULL,
  event_id TEXT NOT NULL,
  type TEXT NOT NULL,
  session_id TEXT,
  outcome TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (device_id, event_id),
  FOREIGN KEY (device_id) REFERENCES voice_devices(id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_voice_device_events_tenant ON voice_device_events(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_voice_device_events_device ON voice_device_events(device_id, created_at DESC);
