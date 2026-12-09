-- Self-service accounts, subscriptions and tenant customer messaging.
-- Run after migrations 001–017. Existing tenant records retain their current plan.
CREATE TABLE IF NOT EXISTS account_link_tokens (
  token_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('signup','reset')),
  email TEXT NOT NULL,
  user_id TEXT,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS account_link_expiry ON account_link_tokens(expires_at);

CREATE TABLE IF NOT EXISTS account_enrollments (
  session_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS account_enrollment_expiry ON account_enrollments(expires_at);

CREATE TABLE IF NOT EXISTS account_session_revisions (
  user_id TEXT PRIMARY KEY REFERENCES portal_users(id) ON DELETE CASCADE,
  revision TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscription_checkouts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  tenant_slug TEXT NOT NULL,
  organization TEXT NOT NULL,
  password_hash TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('sandbox','live')),
  plan_id TEXT NOT NULL,
  card_integration TEXT NOT NULL,
  recurring_integration TEXT NOT NULL,
  amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
  voice_seconds INTEGER NOT NULL CHECK (voice_seconds >= 60),
  messages INTEGER NOT NULL CHECK (messages > 0),
  concurrency INTEGER NOT NULL CHECK (concurrency > 0),
  terms_version TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('creating','open','uncertain','paid','rejected','expired')),
  order_id TEXT UNIQUE,
  checkout_url_enc TEXT,
  activation_id TEXT UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_checkout_per_email ON subscription_checkouts(email)
  WHERE state IN ('creating','open','uncertain');
CREATE INDEX IF NOT EXISTS subscription_checkout_reconcile ON subscription_checkouts(state,checked_at);

CREATE TABLE IF NOT EXISTS tenant_subscriptions (
  tenant_slug TEXT PRIMARY KEY REFERENCES tenants(slug),
  checkout_id TEXT NOT NULL REFERENCES subscription_checkouts(id),
  provider_id TEXT NOT NULL UNIQUE,
  paid_start INTEGER NOT NULL,
  paid_until INTEGER NOT NULL,
  renewal TEXT NOT NULL DEFAULT 'auto' CHECK (renewal IN ('auto','cancel_pending','cancelled')),
  renewal_failed INTEGER NOT NULL DEFAULT 0 CHECK (renewal_failed IN (0,1)),
  checked_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS subscription_reconcile ON tenant_subscriptions(checked_at,paid_until);

CREATE TABLE IF NOT EXISTS subscription_receipts (
  transaction_id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
  subscription_id TEXT NOT NULL,
  amount_piasters INTEGER NOT NULL,
  paid_at INTEGER NOT NULL,
  applied_id TEXT NOT NULL,
  reversed_at INTEGER
);
CREATE INDEX IF NOT EXISTS subscription_receipts_tenant ON subscription_receipts(tenant_slug,paid_at DESC);

CREATE TABLE IF NOT EXISTS customer_channels (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
  provider TEXT NOT NULL CHECK (provider IN ('telegram','messenger','whatsapp')),
  external_id TEXT NOT NULL,
  label TEXT NOT NULL,
  credential_enc TEXT,
  webhook_hash TEXT,
  revision TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('connecting','connected','attention','disconnected')),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (provider,external_id),
  UNIQUE (tenant_slug,provider)
);

CREATE TABLE IF NOT EXISTS customer_threads (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
  channel_id TEXT NOT NULL REFERENCES customer_channels(id),
  manual INTEGER NOT NULL DEFAULT 0 CHECK (manual IN (0,1)),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS customer_threads_tenant ON customer_threads(tenant_slug,updated_at DESC);

CREATE TABLE IF NOT EXISTS customer_messages (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
  channel_id TEXT NOT NULL REFERENCES customer_channels(id),
  channel_revision TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES customer_threads(id),
  event_id TEXT NOT NULL,
  body_enc TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  period_start INTEGER,
  state TEXT NOT NULL CHECK (state IN ('queued','drafting','review','sending','accepted','uncertain','closed')),
  reply_enc TEXT,
  receipt_id TEXT,
  work_id TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (channel_id,event_id)
);
CREATE INDEX IF NOT EXISTS customer_message_thread ON customer_messages(tenant_slug,thread_id,received_at DESC);
CREATE INDEX IF NOT EXISTS customer_message_jobs ON customer_messages(state,updated_at);
CREATE INDEX IF NOT EXISTS customer_message_quota ON customer_messages(tenant_slug,period_start);
