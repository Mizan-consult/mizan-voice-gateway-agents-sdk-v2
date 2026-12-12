-- Authoritative schema for tables that application code used to create lazily.
-- Every statement matches the runtime DDL exactly (support.ts, telegram.ts,
-- owner-outbound.ts, browser-node.ts), so an existing database that already
-- has these tables is unchanged, and a fresh database is complete without
-- waiting for first use. IF NOT EXISTS keeps it safe to re-run.
CREATE TABLE IF NOT EXISTS support_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_slug TEXT NOT NULL,
  role TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_support_tenant ON support_messages(tenant_slug, id);

CREATE TABLE IF NOT EXISTS voice_chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_slug TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  sender TEXT NOT NULL,
  role TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS voice_chat_thread ON voice_chat_messages(tenant_slug, conversation_id, id);

CREATE TABLE IF NOT EXISTS telegram_links (
  chat_id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL,
  linked_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS telegram_operator_grants (
  chat_id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL,
  portal_user_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS owner_outbound_messages (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  state TEXT NOT NULL,
  payload_enc TEXT,
  provider_receipt TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS hq_browser_node (
  id INTEGER PRIMARY KEY CHECK(id=1),
  seen_at INTEGER NOT NULL,
  version TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hq_browser_jobs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  url TEXT NOT NULL,
  state TEXT NOT NULL,
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS hq_browser_jobs_state ON hq_browser_jobs(state, created_at);
