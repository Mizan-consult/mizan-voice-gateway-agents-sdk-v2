CREATE TABLE IF NOT EXISTS messenger_inbox (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
  page_id TEXT NOT NULL,
  mid TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  message_enc TEXT NOT NULL,
  approved_by TEXT,
  reply_enc TEXT,
  delivery_id TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  PRIMARY KEY (tenant_slug, page_id, mid)
);
CREATE INDEX IF NOT EXISTS messenger_recent ON messenger_inbox(tenant_slug,page_id,received_ms DESC);
