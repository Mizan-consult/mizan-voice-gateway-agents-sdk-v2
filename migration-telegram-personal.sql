-- Additive, opt-in private assistant over Telegram; not part of the business customer inbox.
CREATE TABLE IF NOT EXISTS personal_telegram_links (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
  user_id TEXT NOT NULL REFERENCES portal_users(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  channel_revision TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  challenge_hash TEXT UNIQUE,
  sender_key TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','claimed','linked')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL,
  UNIQUE (tenant_slug,user_id),
  UNIQUE (tenant_slug,bot_id,sender_key)
);
CREATE TABLE IF NOT EXISTS personal_telegram_turns (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
  user_id TEXT NOT NULL REFERENCES portal_users(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('web','telegram')),
  state TEXT NOT NULL CHECK (state IN ('queued','working','sending','done','failed','uncertain')),
  input_enc TEXT NOT NULL,
  reply_enc TEXT,
  sender_enc TEXT,
  provider_event_id TEXT UNIQUE,
  link_id TEXT,
  receipt_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS personal_telegram_history
  ON personal_telegram_turns(tenant_slug,user_id,created_at);
CREATE INDEX IF NOT EXISTS personal_telegram_recovery
  ON personal_telegram_turns(source,state,updated_at);
