-- Apply after 018. Historical receipts retain their original mode across re-subscriptions.
CREATE INDEX IF NOT EXISTS receipt_subscription ON subscription_receipts(tenant_slug,subscription_id,paid_at);
CREATE VIEW IF NOT EXISTS analytics_live_receipts AS
SELECT r.* FROM subscription_receipts r
JOIN subscription_receipts initial ON initial.tenant_slug=r.tenant_slug AND initial.subscription_id=r.subscription_id
JOIN subscription_checkouts c ON c.activation_id=initial.applied_id AND c.tenant_slug=initial.tenant_slug
WHERE c.mode='live' AND c.state='paid';
CREATE INDEX IF NOT EXISTS analytics_calls_time ON call_sessions(started_at);
CREATE INDEX IF NOT EXISTS analytics_message_time ON customer_messages(tenant_slug,received_at);

-- Optional finance evidence, populated only by reconciliation of settled provider invoices.
-- One signed-off platform operating-cost total per complete UTC day, including shared costs.
CREATE TABLE IF NOT EXISTS analytics_cost_closures (
  day TEXT PRIMARY KEY CHECK(date(day)=day AND length(day)=10),
  cost_piasters INTEGER NOT NULL CHECK(cost_piasters>=0),
  evidence_ref TEXT NOT NULL CHECK(length(trim(evidence_ref))>0),
  verified_at INTEGER NOT NULL
);
