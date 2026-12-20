-- Durable external-action lifecycle and reconciliation.
--
-- Two copy-preserving table rebuilds are required because SQLite cannot widen
-- an existing CHECK constraint. Both tables held no rows in the production
-- database when this migration was written (verified read-only), and every
-- existing row is copied unchanged. Everything else is additive.
--
-- Apply this migration BEFORE deploying code that reads the new columns.

-- ---------------------------------------------------------------------------
-- integration_actions: the full external-action lifecycle plus the lease,
-- attempt and receipt fields used to recover interrupted work.
-- ---------------------------------------------------------------------------
CREATE TABLE integration_actions_rebuilt (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  connection_revision TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','confirmed','failed','uncertain','cancelled','refunded')),
  external_id TEXT,
  error_code TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
  last_attempt_at INTEGER,
  lease_expires_at INTEGER,
  finalized_at INTEGER,
  resolved_by TEXT,
  resolution_evidence TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(tenant_slug, provider, idempotency_key)
);
-- A legacy pending claim has no recorded attempt: keep the payload columns and
-- give it a short lease so the recovery scan settles it as uncertain instead
-- of leaving it pending forever. It is never re-sent automatically.
INSERT INTO integration_actions_rebuilt(
  tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,external_id,error_code,
  attempt_count,last_attempt_at,lease_expires_at,finalized_at,created_at,updated_at)
 SELECT tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,external_id,error_code,
  CASE WHEN state='pending' THEN 1 ELSE 0 END,
  CASE WHEN state='pending' THEN updated_at ELSE NULL END,
  CASE WHEN state='pending' THEN updated_at+120 ELSE NULL END,
  CASE WHEN state IN ('confirmed','failed') THEN updated_at ELSE NULL END,
  created_at,updated_at
 FROM integration_actions;
DROP TABLE integration_actions;
ALTER TABLE integration_actions_rebuilt RENAME TO integration_actions;
CREATE INDEX IF NOT EXISTS integration_actions_recent ON integration_actions(tenant_slug, provider, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_integration_actions_tenant_updated
  ON integration_actions(tenant_slug, updated_at DESC, provider, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_integration_actions_reconcile
  ON integration_actions(state, lease_expires_at);

-- ---------------------------------------------------------------------------
-- booking_operations: a calendar write can now be explicitly uncertain,
-- failed or cancelled instead of staying pending forever.
-- ---------------------------------------------------------------------------
CREATE TABLE booking_operations_rebuilt (
  tenant_slug TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','confirmed','uncertain','failed','cancelled')),
  external_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
  last_attempt_at INTEGER,
  resolved_by TEXT,
  resolution_evidence TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  created_at INTEGER NOT NULL DEFAULT(unixepoch()),
  PRIMARY KEY(tenant_slug,idempotency_key)
);
INSERT INTO booking_operations_rebuilt(
  tenant_slug,idempotency_key,session_id,status,external_id,attempt_count,last_attempt_at,updated_at,created_at)
 SELECT tenant_slug,idempotency_key,session_id,status,external_id,
  CASE WHEN status='pending' THEN 1 ELSE 0 END,
  CASE WHEN status='pending' THEN created_at ELSE NULL END,
  created_at,created_at
 FROM booking_operations;
DROP TABLE booking_operations;
ALTER TABLE booking_operations_rebuilt RENAME TO booking_operations;
-- An unresolved booking (pending or uncertain) still blocks a second one for
-- the same call. Only a verified resolution releases the session.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_booking_per_session
 ON booking_operations(tenant_slug,session_id) WHERE status IN ('pending','uncertain');
CREATE INDEX IF NOT EXISTS booking_operations_tenant_updated
 ON booking_operations(tenant_slug, updated_at DESC);

-- ---------------------------------------------------------------------------
-- Append-only attempt and receipt log for external actions.
--
-- The authoritative state stays in the source ledger (integration_actions or
-- booking_operations). This table records what was requested, what came back and
-- who resolved an ambiguous outcome. Evidence is redacted, bounded text: no
-- payloads, credentials or provider response bodies.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS external_action_attempts (
  tenant_slug TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('integration','booking')),
  provider TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK(attempt>=1),
  state TEXT NOT NULL CHECK(state IN ('requested','pending','confirmed','failed','uncertain','cancelled','refunded')),
  provider_ref TEXT,
  error_code TEXT,
  evidence TEXT,
  actor TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(tenant_slug, source, provider, operation_key, attempt)
);
CREATE INDEX IF NOT EXISTS external_action_attempts_tenant
  ON external_action_attempts(tenant_slug, created_at DESC);
CREATE TRIGGER IF NOT EXISTS external_action_attempts_no_update BEFORE UPDATE ON external_action_attempts
 BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER IF NOT EXISTS external_action_attempts_no_delete BEFORE DELETE ON external_action_attempts
 BEGIN SELECT RAISE(ABORT,'append only'); END;

-- Legacy pending integration claims get their first attempt entry so the
-- receipt shows a requested state rather than an unexplained row.
INSERT OR IGNORE INTO external_action_attempts(
  tenant_slug,source,provider,operation_key,attempt,state,evidence,created_at)
 SELECT tenant_slug,'integration',provider,idempotency_key,1,'requested','legacy_claim_recovered',created_at
 FROM integration_actions WHERE state='pending';
