// Live Gradium checks. They need a real key and network access:
//   GRADIUM_API_KEY=... node --import ./tests/ts-register.mjs --test tests/gradium-live.test.mjs
// Skipped, never faked, when the key is absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeGradiumConnect, streamGradiumSpeech } from '../src/lib/tts/gradium.ts';

const key = process.env.GRADIUM_API_KEY?.trim() ?? '';
const skip = key ? false : 'GRADIUM_API_KEY is not set';
const AR_VOICE = process.env.GRADIUM_EVAL_VOICE_ID?.trim() || '';

async function speak(text, voiceId, options = {}) {
  let firstChunkAt = null;
  const startedAt = Date.now();
  const segments = [];
  const stats = await streamGradiumSpeech(
    text, key,
    { voiceId, firstAudioTimeoutMs: 10_000, timeoutMs: 60_000, onText: (s) => segments.push(s), ...options },
    () => { firstChunkAt ??= Date.now(); },
    nodeGradiumConnect()
  );
  return { ...stats, ttfaMs: firstChunkAt === null ? null : firstChunkAt - startedAt, segments };
}

test('Gradium authentication accepts the configured key', { skip }, async () => {
  const response = await fetch('https://api.gradium.ai/api/voices/?limit=0', {
    headers: { 'x-api-key': key },
  });
  assert.equal(response.status, 200);
});

test('Egyptian Arabic TTS streams real audio with word timestamps', { skip: skip || (AR_VOICE ? false : 'GRADIUM_EVAL_VOICE_ID is not set') }, async () => {
  const result = await speak('أهلاً بيك في ميزان كونسلت، إزاي أقدر أساعدك النهارده؟', AR_VOICE);
  assert.ok(result.chunks > 0, 'no audio chunks');
  assert.ok(result.bytes > 0, 'no audio bytes');
  assert.ok(result.segments.length > 0, 'no text segments');
  assert.ok(result.ttfaMs !== null && result.ttfaMs < 10_000, 'first audio took too long');
});

test('interrupting a long reply stops the stream', { skip: skip || (AR_VOICE ? false : 'GRADIUM_EVAL_VOICE_ID is not set') }, async () => {
  const controller = new AbortController();
  let chunks = 0;
  const long = 'ده نص طويل شوية عشان نجرب قطع الصوت في النص. '.repeat(6);
  const promise = streamGradiumSpeech(
    long, key,
    { voiceId: AR_VOICE, firstAudioTimeoutMs: 10_000, timeoutMs: 60_000, signal: controller.signal },
    () => { chunks++; if (chunks === 2) controller.abort(); },
    nodeGradiumConnect()
  );
  await assert.rejects(promise, /interrupted/);
  const after = chunks;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(chunks, after, 'audio kept arriving after the abort');
});
