-- Additive, optional history for new events. Existing records remain authoritative.
CREATE TABLE IF NOT EXISTS glassbox_operation_events (
 tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
 product TEXT NOT NULL CHECK(product='voice'),
 event_id TEXT NOT NULL, operation_id TEXT NOT NULL, interaction_id TEXT NOT NULL,
 category TEXT NOT NULL CHECK(category='interaction'),
 state TEXT NOT NULL CHECK(state='recorded'),
 outcome_code TEXT NOT NULL CHECK(outcome_code='persisted'),
 occurred_at INTEGER NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(tenant_slug,product,event_id)
);
CREATE INDEX IF NOT EXISTS glassbox_interaction ON glassbox_operation_events(tenant_slug,interaction_id,occurred_at,event_id);
CREATE INDEX IF NOT EXISTS glassbox_retention ON glassbox_operation_events(occurred_at);
