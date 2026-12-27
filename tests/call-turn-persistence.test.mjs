// Regression: a queued call turn must still be persisted when the call was
// already closed before the queue consumer processed it. Previously the
// record_turn insert required `ended_at IS NULL`, so end_session arriving
// first silently dropped the caller's or Mizan's final turn.
import assert from 'node:assert/strict';
import test from 'node:test';
import {bundleModule, openDatabase, d1Adapter, CONTACT_ENC_KEY} from './reliability-helpers.mjs';

const {processBackgroundMessage} = await bundleModule('src/lib/background.ts');

function setup() {
  const db = openDatabase();
  const now = Math.floor(Date.now() / 1000);
  db.exec(`
    INSERT INTO tenants(slug,name,status,plan_tier) VALUES('alpha','Alpha','active','managed');
    INSERT INTO call_sessions(id,tenant_slug,direction,call_status,started_at)
      VALUES('call-1','alpha','inbound','active',${now - 30});
  `);
  const env = {DB: d1Adapter(db), CONTACT_ENC_KEY};
  const end = (occurredAt) => processBackgroundMessage(
    {type: 'end_session', tenantSlug: 'alpha', sessionId: 'call-1', occurredAt}, env);
  const turn = (turnIndex, speaker, transcript, occurredAt, extra = {}) => processBackgroundMessage(
    {type: 'record_turn', tenantSlug: 'alpha', sessionId: 'call-1', speaker, transcript, occurredAt, turnIndex, ...extra}, env);
  return {db, env, end, turn};
}

test('a final turn queued before call closure is persisted after end_session', async () => {
  const {db, end, turn} = setup();
  await end(1000);
  await turn(1, 'caller', 'أنا عايز أحجز', 1001);
  await turn(2, 'agent', 'تحت أمرك', 1002);
  const rows = db.prepare('SELECT turn_index,speaker FROM call_turns WHERE session_id=? ORDER BY turn_index').all('call-1');
  assert.deepEqual(rows.map(row => [row.turn_index, row.speaker]), [[1, 'caller'], [2, 'agent']]);
  // The late turns must not resurrect the finished call as active.
  const session = db.prepare('SELECT call_status,ended_at FROM call_sessions WHERE id=?').get('call-1');
  assert.equal(session.call_status, 'completed');
  assert.notEqual(session.ended_at, null);
});

test('duplicate deliveries of one turn insert one row', async () => {
  const {db, turn} = setup();
  await turn(1, 'caller', 'مرحبا', 1001);
  await turn(1, 'caller', 'مرحبا', 1001);
  const count = db.prepare('SELECT COUNT(*) AS n FROM call_turns WHERE session_id=?').get('call-1').n;
  assert.equal(count, 1);
});

test('a different event id for an already-recorded turn index does not fragment the transcript', async () => {
  const {db, turn} = setup();
  await turn(1, 'caller', 'مرحبا', 1001, {eventId: 'evt-a'});
  await turn(1, 'caller', 'مرحبا', 1001, {eventId: 'evt-b'});
  const count = db.prepare('SELECT COUNT(*) AS n FROM call_turns WHERE session_id=?').get('call-1').n;
  assert.equal(count, 1);
});

test('a turn from another tenant cannot attach to this session', async () => {
  const {db, env} = setup();
  db.exec("INSERT INTO tenants(slug,name,status) VALUES('beta','Beta','active')");
  await processBackgroundMessage(
    {type: 'record_turn', tenantSlug: 'beta', sessionId: 'call-1', speaker: 'caller', transcript: 'x', occurredAt: 1000, turnIndex: 1}, env);
  const count = db.prepare('SELECT COUNT(*) AS n FROM call_turns').get().n;
  assert.equal(count, 0);
});

test('usage is billed to the tenant that owns the session, not the message tenant', async () => {
  const {db, env} = setup();
  db.exec("INSERT INTO tenants(slug,name,status) VALUES('beta','Beta','active')");
  await processBackgroundMessage(
    {type: 'record_usage', tenantSlug: 'beta', sessionId: 'call-1', occurredAt: 1000}, env);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tenant_usage WHERE tenant_slug='beta'").get().n, 0);
  await processBackgroundMessage(
    {type: 'record_usage', tenantSlug: 'alpha', sessionId: 'call-1', occurredAt: 1000}, env);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tenant_usage WHERE tenant_slug='alpha'").get().n, 1);
  // An unknown session never creates usage for the named tenant.
  await processBackgroundMessage(
    {type: 'record_usage', tenantSlug: 'beta', sessionId: 'ghost', occurredAt: 1000}, env);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tenant_usage WHERE tenant_slug='beta'").get().n, 0);
});
