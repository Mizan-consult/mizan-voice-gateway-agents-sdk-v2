// Focused verification for the per-tenant learning policy and the reviewed
// guidance path. Run: node --import ./tests/ts-register.mjs --test tests/learning-policy.test.mjs
//
// It proves the concrete defect is fixed:
//   1. a tenant's policy row decides observation/application (the env vars are
//      only a fallback), so Mizan is no longer one-tenant-per-deployment;
//   2. approved rules reach the agent's guidance, and unapproved or
//      application-disabled tenants get nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { resolveLearningPolicy } from "../src/lib/learning-policy.ts";
import { readReviewedGuidance } from "../src/lib/learning-observation.ts";

function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { const result = db.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; },
      };
    },
  };
}

// The exact production rule for the dialect category (learning-observation.ts).
const DIALECT_RULE = "راجع صياغة الرد وخلي الكلمات والتراكيب عامية مصرية طبيعية.";

test("learning policy is per tenant with an env fallback", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE tenants (slug TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE tenant_learning_policy (
      tenant_slug TEXT PRIMARY KEY, observation_enabled INTEGER NOT NULL DEFAULT 0,
      application_enabled INTEGER NOT NULL DEFAULT 0, min_evidence INTEGER NOT NULL DEFAULT 3,
      updated_by TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO tenants(slug) VALUES ('tenant-a'),('tenant-b');
    INSERT INTO tenant_learning_policy(tenant_slug,observation_enabled,application_enabled,min_evidence)
      VALUES ('tenant-a',1,1,5);
  `);
  const env = { DB: d1(raw), LEARNING_OBSERVATION_TENANT: "tenant-b" };

  assert.deepEqual(await resolveLearningPolicy(env, "tenant-a"), { observation: true, application: true, minEvidence: 5 });
  // No row for B: the deployment-wide env scope still works, application stays off.
  assert.deepEqual(await resolveLearningPolicy(env, "tenant-b"), { observation: true, application: false, minEvidence: 3 });
  // A row for one tenant never leaks to another.
  assert.equal((await resolveLearningPolicy(env, "tenant-c")).observation, false);

  // Before migration-049 the table is absent: the env fallback still resolves.
  const old = new DatabaseSync(":memory:");
  old.exec(`CREATE TABLE tenants (slug TEXT PRIMARY KEY); INSERT INTO tenants(slug) VALUES ('tenant-b');`);
  assert.deepEqual(await resolveLearningPolicy({ DB: d1(old), LEARNING_OBSERVATION_TENANT: "tenant-b" },
    "tenant-b"), { observation: true, application: false, minEvidence: 3 });
});

test("approved guidance reaches the agent only when application is allowed", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE learning_observation_candidates (
      tenant_slug TEXT NOT NULL, evaluator_version TEXT NOT NULL, fingerprint TEXT NOT NULL,
      category TEXT NOT NULL, rule_ar TEXT NOT NULL, evidence_count INTEGER NOT NULL DEFAULT 0,
      max_confidence INTEGER NOT NULL DEFAULT 0, first_seen_at INTEGER, last_seen_at INTEGER,
      PRIMARY KEY (tenant_slug, evaluator_version, fingerprint));
    CREATE TABLE learning_observation_reviews (
      tenant_slug TEXT NOT NULL, evaluator_version TEXT NOT NULL, fingerprint TEXT NOT NULL,
      revision INTEGER NOT NULL, state TEXT NOT NULL, reviewer_id TEXT, reviewer_role TEXT, reviewed_at INTEGER,
      PRIMARY KEY (tenant_slug, evaluator_version, fingerprint, revision));
    INSERT INTO learning_observation_candidates
      (tenant_slug,evaluator_version,fingerprint,category,rule_ar,evidence_count,max_confidence)
      VALUES ('tenant-a','post-call-v1','fp-1','dialect','${DIALECT_RULE}',4,80);
    INSERT INTO learning_observation_reviews
      (tenant_slug,evaluator_version,fingerprint,revision,state) VALUES ('tenant-a','post-call-v1','fp-1',1,'approved');
  `);
  const env = { DB: d1(raw) };

  const allowed = { observation: false, application: true, minEvidence: 3 };
  assert.deepEqual(await readReviewedGuidance(env, "tenant-a", allowed), [DIALECT_RULE]);
  // Application off: nothing reaches the prompt even though a rule is approved.
  assert.deepEqual(await readReviewedGuidance(env, "tenant-a", { ...allowed, application: false }), []);
  // Another tenant never sees it.
  assert.deepEqual(await readReviewedGuidance(env, "tenant-b", allowed), []);
  // Without a policy argument, the env scope decides (and is unset here).
  assert.deepEqual(await readReviewedGuidance(env, "tenant-a"), []);
});
