// The turn latency split (first audio vs the LLM share) must be recorded
// atomically with the turn and never fabricated.
// Run: node --import ./tests/ts-register.mjs --test tests/voice-latency-metrics.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter } from './reliability-helpers.mjs';
import { processBackgroundMessage } from '../src/lib/background.ts';

function seeded() {
  const raw = openDatabase();
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES ('t1','tenant-a','منشأة ألف','active');`);
  raw.exec(`INSERT INTO call_sessions(id, tenant_slug, direction, call_status, started_at)
    VALUES ('s1','tenant-a','inbound','active', 1797206400);`);
  // The turn itself is created by the background handler with id = event id.
  return { raw, d1: d1Adapter(raw) };
}

const record = (overrides) => ({
  type: 'record_turn', tenantSlug: 'tenant-a', sessionId: 's1', speaker: 'agent',
  transcript: 'أهلاً', latencyMs: 900, firstAudioMs: 1500, occurredAt: 1797206401, turnIndex: 1, eventId: 'evt_1', ...overrides,
});

test('first audio and the LLM share are stored for the turn', async () => {
  const { raw, d1 } = seeded();
  await processBackgroundMessage(record({}), { DB: d1 });
  const row = raw.prepare(`SELECT turn_id, latency_ms, llm_ms FROM voice_audio_measurements`).get();
  assert.equal(row.turn_id, 'evt_1');
  assert.equal(row.latency_ms, 1500);
  assert.equal(row.llm_ms, 900);
});

test('an unreported LLM time is NULL, not zero', async () => {
  const { raw, d1 } = seeded();
  await processBackgroundMessage(record({ latencyMs: undefined }), { DB: d1 });
  const row = raw.prepare(`SELECT latency_ms, llm_ms FROM voice_audio_measurements`).get();
  assert.equal(row.latency_ms, 1500);
  assert.equal(row.llm_ms, null);
});

test('an out-of-range first-audio value records nothing', async () => {
  const { raw, d1 } = seeded();
  for (const firstAudioMs of [-1, 120001, 'fast']) await processBackgroundMessage(record({ firstAudioMs }), { DB: d1 });
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM voice_audio_measurements`).get().n, 0);
});

test('a redelivered turn does not duplicate its measurement', async () => {
  const { raw, d1 } = seeded();
  await processBackgroundMessage(record({}), { DB: d1 });
  await processBackgroundMessage(record({}), { DB: d1 });
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM voice_audio_measurements`).get().n, 1);
});
