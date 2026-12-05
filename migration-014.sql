-- Numeric first-audio samples are separate from historical text-generation latency.
CREATE TABLE IF NOT EXISTS voice_audio_measurements (
  turn_id TEXT PRIMARY KEY REFERENCES call_turns(id) ON DELETE CASCADE,
  tenant_slug TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_voice_audio_tenant_time ON voice_audio_measurements(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_voice_audio_time ON voice_audio_measurements(created_at DESC);
