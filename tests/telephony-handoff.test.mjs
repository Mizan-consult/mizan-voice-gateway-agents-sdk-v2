// Telephony human-handoff lifecycle — provider-independent, no carrier needed.
// Run: node --import ./tests/ts-register.mjs --test tests/telephony-handoff.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter } from './reliability-helpers.mjs';
import { recordHandoffEvent, isCallbackStage, isTransferStage, TERMINAL_STAGES, handoffCallerStatus } from '../src/lib/telephony/handoff.ts';

function db() {
  const raw = openDatabase();
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES ('t1','tenant-a','منشأة ألف','active');`);
  return { raw, d1: d1Adapter(raw) };
}

test('callback and transfer stages are strictly separated', () => {
  assert.ok(isCallbackStage('callback_requested'));
  assert.ok(isCallbackStage('callback_completed'));
  assert.ok(!isCallbackStage('transfer_initiated'));
  assert.ok(!isCallbackStage('human_connected'));
  assert.ok(!isCallbackStage('transfer_failed'));
  assert.ok(isTransferStage('transfer_requested'));
  assert.ok(isTransferStage('transfer_initiated'));
  assert.ok(isTransferStage('human_connected'));
  assert.ok(isTransferStage('transfer_failed'));
  assert.ok(!isTransferStage('callback_requested'));
  assert.ok(!isTransferStage('returned_to_ai'));
});

test('a callback stage is never reported as transfer completion', () => {
  assert.ok(!TERMINAL_STAGES.has('callback_requested'));
  assert.ok(TERMINAL_STAGES.has('callback_completed'));
  assert.ok(TERMINAL_STAGES.has('transfer_failed'));
  assert.ok(TERMINAL_STAGES.has('returned_to_ai'));
});

test('recordHandoffEvent persists callback and transfer events separately', async () => {
  const { d1 } = db();
  const sessionId = 's-1';
  const cb = await recordHandoffEvent({ db: d1, tenantSlug: 'tenant-a', sessionId, stage: 'callback_requested', reason: 'caller asked for a callback', target: null });
  assert.ok(cb.ok, cb.error);
  const ti = await recordHandoffEvent({ db: d1, tenantSlug: 'tenant-a', sessionId, stage: 'transfer_initiated', reason: 'escalation requested', target: '+201000000000' });
  assert.ok(ti.ok, ti.error);
  const ret = await recordHandoffEvent({ db: d1, tenantSlug: 'tenant-a', sessionId, stage: 'returned_to_ai', reason: 'human released the line' });
  assert.ok(ret.ok, ret.error);

  const rows = await d1.prepare(`SELECT stage, reason, target FROM call_handoff_events WHERE session_id=? ORDER BY occurred_at`).bind(sessionId).all();
  assert.equal(rows.results.length, 3);
  assert.equal(rows.results[0].stage, 'callback_requested');
  assert.equal(rows.results[0].reason, 'caller asked for a callback');
  assert.equal(rows.results[1].stage, 'transfer_initiated');
  assert.equal(rows.results[1].target, '+201000000000');
  assert.equal(rows.results[2].stage, 'returned_to_ai');
  assert.equal(rows.results[2].reason, 'human released the line');
});

test('recordHandoffEvent fails closed on a missing table (defensive)', async () => {
  // Without applying migration-043, the INSERT must not throw unhandled.
  const { raw, d1 } = db();
  // Do not apply migration-043: simulate by dropping the table if it exists.
  raw.exec(`DROP TABLE IF EXISTS call_handoff_events`);
  const res = await recordHandoffEvent({ db: d1, tenantSlug: 'tenant-a', sessionId: 's-x', stage: 'transfer_initiated' });
  assert.equal(res.ok, false);
  assert.ok(res.error);
});

test('handoffCallerStatus returns a non-empty Arabic status per stage', () => {
  for (const stage of ['callback_requested','callback_completed','transfer_requested','transfer_initiated','human_connected','transfer_failed','returned_to_ai']) {
    const text = handoffCallerStatus(stage);
    assert.ok(typeof text === 'string' && text.length > 0, stage);
  }
});
