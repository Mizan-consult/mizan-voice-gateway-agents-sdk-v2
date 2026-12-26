// Focused verification for durable external-action execution:
// claim leases, crash recovery, idempotency, retry safety, ambiguous outcomes,
// explicit resolution, receipts and tenant isolation.
// Real migrations run in an isolated in-memory D1; synthetic tenants only.
import assert from 'node:assert/strict';
import test from 'node:test';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const store = await bundleModule('src/lib/integrations/store.ts');
const durable = await bundleModule('src/lib/integrations/durable.ts');
const attempts = await bundleModule('src/lib/integrations/attempts.ts');

const KEY = 'a'.repeat(64);
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const PROVIDER = 'composio';
const ACTION_KEY = 'action-key-0001';
const ref = (tenantSlug = TENANT_A, key = ACTION_KEY) => ({tenantSlug, source: 'integration', provider: PROVIDER, key});

function db() {
  const {d1} = memoryDb();
  d1.prepare("INSERT INTO tenants(slug,name,status) VALUES(?,'A','active'),(?,'B','active')").bind(TENANT_A, TENANT_B).run();
  return d1;
}
const env = d1 => ({DB: d1, CONTACT_ENC_KEY: KEY});
const hash = value => store.integrationRequestHash(value);

async function claim(d1, overrides = {}) {
  return store.claimIntegrationAction(env(d1), {
    tenantSlug: TENANT_A, provider: PROVIDER, operation: 'tool.execute',
    idempotencyKey: ACTION_KEY, connectionRevision: 'rev-1', requestHash: await hash({tool: 'SEND'}), ...overrides,
  });
}

test('a claim persists a lease and one requested attempt; a replay appends nothing', async () => {
  const d1 = db();
  const claimed = await claim(d1);
  assert.equal(claimed.replayed, false);
  assert.equal(claimed.record.state, 'pending');
  assert.ok(claimed.record.lease_expires_at > claimed.record.last_attempt_at);

  const receipt = await durable.externalActionReceipt(env(d1), ref());
  assert.equal(receipt.requested_state, 'requested');
  assert.equal(receipt.state, 'pending');
  assert.equal(receipt.exactly_once, false);
  assert.deepEqual(receipt.attempts.map(attempt => attempt.state), ['requested']);

  const replay = await claim(d1);
  assert.equal(replay.replayed, true);
  assert.equal((await attempts.listExternalAttempts(env(d1), ref())).length, 1);
});

test('completion appends the final state, clears the lease and records the provider reference', async () => {
  const d1 = db();
  await claim(d1);
  await store.completeIntegrationAction(env(d1), {
    tenantSlug: TENANT_A, provider: PROVIDER, idempotencyKey: ACTION_KEY,
    connectionRevision: 'rev-1', state: 'confirmed', externalId: 'log-9',
  });
  const receipt = await durable.externalActionReceipt(env(d1), ref());
  assert.equal(receipt.state, 'confirmed');
  assert.equal(receipt.provider_reference, 'log-9');
  assert.equal(receipt.failure, null);
  assert.notEqual(receipt.finalized_at, null);
  assert.deepEqual(receipt.attempts.map(attempt => attempt.state), ['requested', 'confirmed']);
  const row = await d1.prepare('SELECT lease_expires_at FROM integration_actions WHERE tenant_slug=? AND idempotency_key=?')
    .bind(TENANT_A, ACTION_KEY).first();
  assert.equal(row.lease_expires_at, null);
});

test('an interrupted claim becomes uncertain after recovery and is never replayed', async () => {
  const d1 = db();
  await claim(d1);
  await d1.prepare('UPDATE integration_actions SET lease_expires_at=unixepoch()-1 WHERE tenant_slug=? AND idempotency_key=?')
    .bind(TENANT_A, ACTION_KEY).run();

  const recovered = await durable.recoverExternalActions(env(d1));
  assert.equal(recovered.integrations, 1);
  const row = await d1.prepare('SELECT state,error_code FROM integration_actions WHERE tenant_slug=? AND idempotency_key=?')
    .bind(TENANT_A, ACTION_KEY).first();
  assert.equal(row.state, 'uncertain');
  assert.equal(row.error_code, 'lease_expired');

  // A repeated claim sees the uncertainty; it does not create a new attempt.
  const replay = await claim(d1);
  assert.equal(replay.replayed, true);
  assert.equal(replay.record.state, 'uncertain');
  assert.deepEqual((await attempts.listExternalAttempts(env(d1), ref())).map(attempt => attempt.state),
    ['requested', 'uncertain']);

  // Recovery is idempotent once the row is settled.
  assert.equal((await durable.recoverExternalActions(env(d1))).integrations, 0);
});

test('resolution refuses a live claim, requires a provider reference for confirmed and evidence otherwise', async () => {
  const d1 = db();
  await claim(d1);
  await assert.rejects(
    () => durable.resolveExternalAction(env(d1), {ref: ref(), resolution: 'confirmed', actor: 'admin-1'}),
    error => error.code === 'provider_reference_required',
  );
  await assert.rejects(
    () => durable.resolveExternalAction(env(d1), {ref: ref(), resolution: 'cancelled', evidence: 'verified none', actor: 'admin-1'}),
    error => error.code === 'action_in_flight',
  );
  await assert.rejects(
    () => durable.resolveExternalAction(env(d1), {ref: ref(), resolution: 'cancelled', actor: 'admin-1'}),
    error => error.code === 'evidence_required',
  );

  // Once the claim is ambiguous (not in flight), a verified decision is allowed.
  await store.completeIntegrationAction(env(d1), {
    tenantSlug: TENANT_A, provider: PROVIDER, idempotencyKey: ACTION_KEY,
    connectionRevision: 'rev-1', state: 'uncertain', errorCode: 'provider_timeout',
  });
  const cancelled = await durable.resolveExternalAction(env(d1), {
    ref: ref(), resolution: 'cancelled', evidence: 'provider dashboard shows no booking', actor: 'admin-1',
  });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.resolved_by, 'admin-1');
  assert.equal(cancelled.verification_evidence, 'provider dashboard shows no booking');
  // A withdrawal cannot be refunded; only a confirmed action can.
  await assert.rejects(
    () => durable.resolveExternalAction(env(d1), {ref: ref(), resolution: 'refunded', evidence: 'refund-1', actor: 'admin-1'}),
    error => error.code === 'action_state_conflict',
  );
});

test('an ambiguous outcome needs an explicit decision; refund only follows a confirmed action', async () => {
  const d1 = db();
  await claim(d1);
  await store.completeIntegrationAction(env(d1), {
    tenantSlug: TENANT_A, provider: PROVIDER, idempotencyKey: ACTION_KEY,
    connectionRevision: 'rev-1', state: 'uncertain', errorCode: 'provider_timeout',
  });
  const ambiguous = await durable.externalActionReceipt(env(d1), ref());
  assert.equal(ambiguous.state, 'uncertain');
  assert.deepEqual(ambiguous.failure.code, 'provider_timeout');

  // No adapter implements a read-back here, so reconciliation cannot guess.
  const reconcile = await durable.reconcileExternalAction(env(d1), ref(), {actor: 'admin-1'});
  assert.equal(reconcile.status, 'uncertain');
  assert.equal(reconcile.resolution_required, true);

  const confirmed = await durable.resolveExternalAction(env(d1), {
    ref: ref(), resolution: 'confirmed', providerRef: 'log-42',
    evidence: 'provider log 42 shows the tool ran', actor: 'admin-1',
  });
  assert.equal(confirmed.state, 'confirmed');
  assert.equal(confirmed.provider_reference, 'log-42');

  const refunded = await durable.resolveExternalAction(env(d1), {
    ref: ref(), resolution: 'refunded', evidence: 'provider refund RF-1 recorded', actor: 'admin-1',
  });
  assert.equal(refunded.state, 'refunded');
  assert.deepEqual(refunded.attempts.map(attempt => attempt.state),
    ['requested', 'uncertain', 'confirmed', 'refunded']);
});

test('receipts and resolutions are tenant-scoped', async () => {
  const d1 = db();
  await claim(d1);
  assert.equal(await durable.externalActionReceipt(env(d1), ref(TENANT_B)), null);
  assert.deepEqual(await attempts.listExternalAttempts(env(d1), ref(TENANT_B)), []);
  await assert.rejects(
    () => durable.resolveExternalAction(env(d1), {
      ref: ref(TENANT_B), resolution: 'cancelled', evidence: 'x', actor: 'admin-b',
    }),
    error => error.code === 'action_not_found',
  );
  assert.deepEqual(await durable.listExternalActions(env(d1), TENANT_B), []);
  assert.equal((await durable.listExternalActions(env(d1), TENANT_A)).length, 1);
  // A malformed tenant is refused, never treated as a wildcard.
  await assert.rejects(() => durable.listExternalActions(env(d1), '*'), error => error.code === 'invalid_tenant');
});

test('attempt rows are append-only evidence', async () => {
  const d1 = db();
  await claim(d1);
  await assert.rejects(
    () => d1.prepare("UPDATE external_action_attempts SET state='confirmed'").run(),
    /append only/u,
  );
  await assert.rejects(() => d1.prepare('DELETE FROM external_action_attempts').run(), /append only/u);
});

test('booking attempts recover as uncertain, keep the session blocked and resolve explicitly', async () => {
  const d1 = db();
  await d1.prepare(`INSERT INTO booking_operations(
      tenant_slug,idempotency_key,session_id,status,attempt_count,last_attempt_at,updated_at)
    VALUES(?,?,?,'pending',1,unixepoch()-300,unixepoch()-300)`).bind(TENANT_A, 'book-1', 'sess-1').run();

  const recovered = await durable.recoverExternalActions(env(d1));
  assert.equal(recovered.bookings, 1);
  const row = await d1.prepare('SELECT status FROM booking_operations WHERE tenant_slug=? AND idempotency_key=?')
    .bind(TENANT_A, 'book-1').first();
  assert.equal(row.status, 'uncertain');

  // An unresolved booking still blocks a second one for the same call.
  await assert.rejects(
    () => d1.prepare(`INSERT INTO booking_operations(tenant_slug,idempotency_key,session_id,status)
      VALUES(?,?,?,'pending')`).bind(TENANT_A, 'book-2', 'sess-1').run(),
    /UNIQUE constraint failed/u,
  );

  const bookingRef = {tenantSlug: TENANT_A, source: 'booking', provider: 'calendar', key: 'book-1'};
  await assert.rejects(
    () => durable.resolveExternalAction(env(d1), {ref: bookingRef, resolution: 'confirmed', actor: 'admin-1'}),
    error => error.code === 'provider_reference_required',
  );
  const confirmed = await durable.resolveExternalAction(env(d1), {
    ref: bookingRef, resolution: 'confirmed', providerRef: 'bk-77',
    evidence: 'calendar shows event bk-77', actor: 'admin-1',
  });
  assert.equal(confirmed.state, 'confirmed');
  assert.equal(confirmed.provider_reference, 'bk-77');

  // The resolution releases the session only after the provider reference exists.
  await d1.prepare(`INSERT INTO booking_operations(tenant_slug,idempotency_key,session_id,status)
    VALUES(?,?,?,'pending')`).bind(TENANT_A, 'book-3', 'sess-1').run();
  // Refunds do not exist for bookings.
  await assert.rejects(
    () => durable.resolveExternalAction(env(d1), {
      ref: {tenantSlug: TENANT_A, source: 'booking', provider: 'calendar', key: 'book-3'},
      resolution: 'refunded', evidence: 'x', actor: 'admin-1',
    }),
    error => error.code === 'unsupported_resolution',
  );
});

test('evidence is redacted and bounded before it is stored', async () => {
  const d1 = db();
  await claim(d1);
  await store.completeIntegrationAction(env(d1), {
    tenantSlug: TENANT_A, provider: PROVIDER, idempotencyKey: ACTION_KEY,
    connectionRevision: 'rev-1', state: 'uncertain', errorCode: 'provider_timeout',
  });
  const long = 'اتصل على 01012345678 أو test@example.com ' + 'x'.repeat(800);
  const receipt = await durable.resolveExternalAction(env(d1), {
    ref: ref(), resolution: 'cancelled', evidence: long, actor: 'admin-1',
  });
  assert.ok(receipt.verification_evidence.length <= 400);
  assert.doesNotMatch(receipt.verification_evidence, /01012345678|test@example\.com/u);
  assert.match(receipt.verification_evidence, /\[رقم موبايل\]/u);
});
