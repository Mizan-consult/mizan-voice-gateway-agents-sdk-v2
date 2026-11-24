-- Review history is append-only. Revision zero is the initial pending state.
CREATE TABLE IF NOT EXISTS learning_observation_reviews (
  tenant_slug TEXT NOT NULL,
  evaluator_version TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  state TEXT NOT NULL CHECK(state IN ('pending', 'approved', 'rejected')),
  reviewer_id TEXT NOT NULL,
  reviewer_role TEXT NOT NULL CHECK(reviewer_role IN ('super_admin', 'clinic_admin')),
  reviewed_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (tenant_slug, evaluator_version, fingerprint, revision),
  FOREIGN KEY (tenant_slug, evaluator_version, fingerprint)
    REFERENCES learning_observation_candidates(tenant_slug, evaluator_version, fingerprint) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS learning_observation_evidence_order
  ON learning_observation_events(tenant_slug, evaluator_version, created_at DESC, session_id)
  WHERE processed_at IS NOT NULL;
