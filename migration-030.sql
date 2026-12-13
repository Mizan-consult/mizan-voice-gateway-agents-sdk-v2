-- XPay payments for manual monthly renewal.
-- XPay does not offer recurring charges or saved cards, so each renewal is a
-- separate invoice the tenant pays through XPay hosted checkout. Access is
-- extended only from a verified webhook, never from the return redirect.
CREATE TABLE IF NOT EXISTS xpay_invoices (
  id TEXT PRIMARY KEY,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
  plan_id TEXT NOT NULL,
  amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
  currency TEXT NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
  voice_seconds INTEGER NOT NULL CHECK (voice_seconds >= 60),
  messages INTEGER NOT NULL CHECK (messages > 0),
  concurrency INTEGER NOT NULL CHECK (concurrency > 0),
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','paid','failed','expired')),
  checkout_session_id TEXT UNIQUE,
  checkout_url_enc TEXT,
  payment_intent_id TEXT,
  paid_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS xpay_invoice_tenant ON xpay_invoices(tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS xpay_invoice_status ON xpay_invoices(status, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS xpay_invoice_period ON xpay_invoices(tenant_slug, period_start)
  WHERE status IN ('pending','paid');

-- Webhook idempotency: event IDs are unique and stable across retries.
CREATE TABLE IF NOT EXISTS xpay_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS xpay_events_received ON xpay_events(received_at);
