// Voice's client for the Shared Commercial API, checked against the contract:
// every path/operation Voice calls must exist in Mizan-unified's
// commercial-api.yaml, and malformed responses must never be trusted.
// Run: node --import ./tests/ts-register.mjs --test tests/commercial-api.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listEntitlements, listUsage, listGlassBoxEvents } from '../src/lib/commercial-api.ts';

const contract = JSON.parse(readFileSync(new URL('./fixtures/commercial-api.json', import.meta.url), 'utf8'));
const env = { MIZAN_ACCOUNT_ORIGIN: 'https://commercial.example.test', MIZAN_SERVICE_TOKEN: 'service-token-value' };
const TENANT = 'commercial_123';

const entitlement = {
  schema_version: '1.0', tenant_id: TENANT, product: 'voice', plan_id: 'voice-pro', revision: 1,
  state: 'active', valid_from: '2026-01-01T00:00:00Z', valid_until: null,
  limits: { voice_seconds: 90000, concurrent_calls: 2 }, features: ['booking'],
};
const usage = { product: 'voice', period_start: '2026-12-01T00:00:00Z', period_end: '2027-01-01T00:00:00Z', units: { voice_seconds: 1200 } };
const glassbox = {
  schema_version: '2.0', event_id: 'evt_1', tenant_id: TENANT, product: 'voice', operation_id: 'op_1',
  interaction_id: 'call_1', occurred_at: '2026-12-09T07:00:00Z', category: 'interaction', state: 'recorded', outcome_code: 'persisted',
};

function stub(body, { status = 200, inspect } = {}) {
  return async (url, init) => {
    inspect?.(url, init);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
}

test('every endpoint Voice calls exists in the commercial contract', () => {
  const paths = contract.paths;
  assert.ok(paths['/entitlements']?.get, '/entitlements');
  assert.ok(paths['/usage']?.get, '/usage');
  assert.ok(paths['/glassbox/events']?.get, '/glassbox/events');
  assert.ok(paths['/internal/glassbox/events']?.post, '/internal/glassbox/events ingest');
});

test('listEntitlements sends the service token and the opaque tenant header', async () => {
  let seen;
  const items = await listEntitlements(env, TENANT, stub({ items: [entitlement], next_cursor: null }, {
    inspect: (url, init) => { seen = { url, init }; },
  }));
  assert.deepEqual(items, [entitlement]);
  assert.equal(seen.url, 'https://commercial.example.test/v1/entitlements?tenant_id=commercial_123');
  assert.equal(seen.init.headers.Authorization, 'Bearer service-token-value');
  assert.equal(seen.init.headers['X-Mizan-Tenant'], TENANT);
});

test('a response for another tenant is refused', async () => {
  assert.equal(await listEntitlements(env, TENANT, stub({ items: [{ ...entitlement, tenant_id: 'other_tenant' }], next_cursor: null })), null);
});

test('malformed or partial responses are unavailable, never trusted', async () => {
  const bad = [
    { items: [{ ...entitlement, limits: 'unlimited' }], next_cursor: null },
    { items: [{ ...entitlement, state: 'on_fire' }], next_cursor: null },
    { items: [{ ...entitlement, limits: { voice_seconds: 10, unlimited_calls: 1 } }], next_cursor: null },
    { items: [{ ...entitlement, features: ['booking', 'booking'] }], next_cursor: null },
    { items: [entitlement], next_cursor: null, extra: 1 },
    { items: [entitlement], next_cursor: 5 },
    { not_items: [] },
  ];
  for (const body of bad) {
    assert.equal(await listEntitlements(env, TENANT, stub(body)), null, JSON.stringify(body).slice(0, 80));
  }
  // A page without the optional next_cursor is valid.
  assert.deepEqual(await listEntitlements(env, TENANT, stub({ items: [entitlement] })), [entitlement]);
});

test('an error status or a network failure returns null', async () => {
  assert.equal(await listUsage(env, TENANT, stub({ error: {} }, { status: 503 })), null);
  assert.equal(await listUsage(env, TENANT, async () => { throw new Error('offline'); }), null);
});

test('no configured origin or token means no call at all', async () => {
  let called = false;
  const fetcher = async () => { called = true; return new Response('{}'); };
  assert.equal(await listUsage({}, TENANT, fetcher), null);
  assert.equal(await listUsage({ MIZAN_ACCOUNT_ORIGIN: 'https://x.test' }, TENANT, fetcher), null);
  assert.equal(await listUsage({ ...env, MIZAN_ACCOUNT_ORIGIN: 'http://insecure.test' }, TENANT, fetcher), null);
  assert.equal(called, false);
});

test('a local slug is never sent as a commercial tenant id', async () => {
  let called = false;
  const fetcher = async () => { called = true; return new Response('{}'); };
  assert.equal(await listUsage(env, '../mizan-hq', fetcher), null);
  assert.equal(await listUsage(env, '', fetcher), null);
  assert.equal(called, false);
});

test('listUsage and listGlassBoxEvents validate their item shapes', async () => {
  assert.deepEqual(await listUsage(env, TENANT, stub({ items: [usage], next_cursor: null })), [usage]);
  assert.equal(await listUsage(env, TENANT, stub({ items: [{ ...usage, units: { voice_seconds: -1 } }], next_cursor: null })), null);
  assert.deepEqual(await listGlassBoxEvents(env, TENANT, stub({ items: [glassbox], next_cursor: null })), [glassbox]);
  assert.equal(await listGlassBoxEvents(env, TENANT, stub({ items: [{ ...glassbox, tenant_id: 'other' }], next_cursor: null })), null);
});
