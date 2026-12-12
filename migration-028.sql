-- Explicit, durable outcome for every inbound customer-channel event that
-- reaches intake. Previously a message dropped for a disconnected/expired
-- channel, stale timestamp, entitlement or quota left no record at all and the
-- webhook still answered HTTP 200. Rejected events are now auditable and a
-- repeated provider delivery updates the same row instead of duplicating it.
-- Numbered 028 because 027 is claimed by the open registration PR (#146).
CREATE TABLE IF NOT EXISTS customer_message_outcomes (
  channel_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  tenant_slug TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted','duplicate','rejected','retryable')),
  reason TEXT,
  message_id TEXT,
  recorded_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (channel_id, event_id)
);
CREATE INDEX IF NOT EXISTS customer_message_outcomes_tenant ON customer_message_outcomes(tenant_slug, recorded_at DESC);
CREATE INDEX IF NOT EXISTS customer_message_outcomes_state ON customer_message_outcomes(outcome, recorded_at);
