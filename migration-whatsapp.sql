CREATE TABLE IF NOT EXISTS whatsapp_inbox (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
  phone_id TEXT NOT NULL,
  mid TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  message_enc TEXT NOT NULL,
  approved_by TEXT,
  reply_enc TEXT,
  delivery_id TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  PRIMARY KEY (tenant_slug, phone_id, mid)
);
CREATE INDEX IF NOT EXISTS whatsapp_recent ON whatsapp_inbox(tenant_slug,phone_id,received_ms DESC);
