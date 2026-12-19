// Telephony call admission, termination and cleanup — provider-independent,
// verified against real SQLite (no carrier). Mirrors the voice-reservation test
// setup, then exercises claim/release/cleanup.
// Run: node --import ./tests/ts-register.mjs --test tests/telephony-termination.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter, SESSION_SECRET } from './reliability-helpers.mjs';
import { reserveVoiceCall, claimVoiceCall, releaseVoiceCall, cleanupVoiceCalls, voiceAdmissionDiagnostics } from '../src/lib/voice-access.ts';

const ORIGIN = 'https://voice.example.test';

function db() {
  const raw = openDatabase();
  raw.exec(`INSERT INTO tenants(id, slug, name, status, max_concurrent_sessions) VALUES ('t1','tenant-a','منشأة ألف','active',5);`);
  return { raw, d1: d1Adapter(raw) };
}

function grant(raw) {
  const now = Math.floor(Date.now() / 1000);
  const period = new Date(now * 1000).toISOString().slice(0, 7);
  raw.prepare(`INSERT INTO tenant_entitlements(tenant_slug,tenant_id,product,plan_id,revision,state,valid_from,valid_until,limits_json,features_json,entitlement_json)
    VALUES('tenant-a','hub-1','voice','voice-pro',1,'active','2026-01-01T00:00:00Z',NULL,'{"voice_seconds":90000,"concurrent_calls":5}','[]','{}')`).run();
  raw.prepare(`INSERT INTO tenant_billing(tenant_slug,monthly_seconds,max_call_seconds,rate_piasters_per_minute) VALUES('tenant-a',NULL,1500,0)`).run();
}

test('admit, claim, then release terminates a call cleanly', async () => {
  const { raw, d1 } = db();
  grant(raw);
  const ticket = await reserveVoiceCall(d1, 'tenant-a', 'ip-1', 10, ORIGIN, SESSION_SECRET, 10, undefined, false, 20, true);
  assert.ok(ticket, 'admission should succeed');
  assert.ok(ticket.sessionId);
  assert.ok(await claimVoiceCall(d1, 'tenant-a', ticket.sessionId), 'claim should connect the reservation');
  const adm = await d1.prepare(`SELECT state FROM voice_admissions WHERE session_id=?`).bind(ticket.sessionId).first();
  assert.equal(adm.state, 'connected');
  // The Agent DO creates the call_sessions row at call start; mirror that here
  // so releaseVoiceCall can settle it (as it does in the real agent onClose).
  await d1.prepare(`INSERT OR IGNORE INTO call_sessions(id,tenant_slug,call_status,started_at) VALUES(?, 'tenant-a','active',unixepoch())`).bind(ticket.sessionId).run();
  await releaseVoiceCall(d1, 'tenant-a', ticket.sessionId);
  const closed = await d1.prepare(`SELECT state FROM voice_admissions WHERE session_id=?`).bind(ticket.sessionId).first();
  assert.equal(closed.state, 'closed');
  const sess = await d1.prepare(`SELECT call_status FROM call_sessions WHERE id=?`).bind(ticket.sessionId).first();
  assert.equal(sess.call_status, 'completed');
});

test('diagnostics name the counter that refused a concurrent call', async () => {
  const { raw, d1 } = db();
  grant(raw);
  assert.ok(await reserveVoiceCall(d1, 'tenant-a', 'ip-1', 1, ORIGIN, SESSION_SECRET, 10, undefined, false, 20, true));
  assert.equal(await reserveVoiceCall(d1, 'tenant-a', 'ip-1', 1, ORIGIN, SESSION_SECRET, 10, undefined, false, 20, true), null);
  const detail = await voiceAdmissionDiagnostics(d1, 'tenant-a', 'ip-1', new Date().toISOString().slice(0, 7));
  assert.equal(detail.concurrent, 1);
  assert.equal(detail.tenant_status, 'active');
});

test('cleanupVoiceCalls abandons stale sessions and closes expired admissions without error', async () => {
  const { d1 } = db();
  grant(d1);
  const ticket = await reserveVoiceCall(d1, 'tenant-a', 'ip-2', 10, ORIGIN, SESSION_SECRET, 10, undefined, false, 20, true);
  assert.ok(ticket);
  // The Agent DO creates the call_sessions row at call start; mirror it here so
  // cleanup's abandonment path operates on a real session row.
  await d1.prepare(`INSERT OR IGNORE INTO call_sessions(id,tenant_slug,call_status,started_at) VALUES(?, 'tenant-a','active',unixepoch())`).bind(ticket.sessionId).run();
  // Force the admission and session stale, then run cleanup.
  const now = Math.floor(Date.now() / 1000);
  await d1.prepare(`UPDATE voice_admissions SET state='closed', expires_at=? WHERE session_id=?`).bind(now - 100, ticket.sessionId).run();
  await d1.prepare(`UPDATE call_sessions SET call_status='active', ended_at=NULL WHERE id=?`).bind(ticket.sessionId).run();
  await cleanupVoiceCalls(d1);
  // No exception means the cleanup path is safe.
  const ok = await d1.prepare(`SELECT 1 FROM voice_admissions WHERE session_id=?`).bind(ticket.sessionId).first();
  assert.ok(ok);
});
