-- Human handoff lifecycle events for voice calls.
--
-- Records each stage of a human escalation so the outcome is durable and
-- auditable: callback_requested, callback_completed, transfer_requested,
-- transfer_initiated, human_connected, transfer_failed, returned_to_ai.
--
-- Callback stages are strictly separate from transfer stages: a callback is
-- never reported as a completed transfer.
--
-- Carrier-leg outcomes (human_connected / transfer_failed) require an
-- authenticated bridge and are blocked-external; this package records
-- provider-verifiable stages (transfer_initiated, returned_to_ai) and leaves
-- the carrier-leg stages as a clearly-marked external dependency.
--
-- Additive only; tenant-scoped; no caller phone number or transcript is stored.
CREATE TABLE IF NOT EXISTS call_handoff_events (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    session_id TEXT NOT NULL,
    stage TEXT NOT NULL CHECK(stage IN (
      'callback_requested','callback_completed',
      'transfer_requested','transfer_initiated',
      'human_connected','transfer_failed',
      'returned_to_ai'
    )),
    reason TEXT,
    target TEXT,
    occurred_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (tenant_slug) REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_handoff_events_session ON call_handoff_events(tenant_slug, session_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_handoff_events_stage ON call_handoff_events(tenant_slug, stage, occurred_at DESC);
