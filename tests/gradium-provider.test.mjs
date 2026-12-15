// Focused verification for the Gradium TTS provider.
// Run: node --import ./tests/ts-register.mjs --test tests/gradium-provider.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gradiumVoiceId, isLibraryOnly, resolveProviderOrder,
} from '../src/lib/tts/index.ts';
import {
  GRADIUM_TTS_URL, streamGradiumSpeech, synthesizeGradiumSpeech,
} from '../src/lib/tts/gradium.ts';
import { WAV_HEADER_BYTES } from '../src/lib/tts/wav.ts';

const KEY = 'gradium-test-key-0123456789abcdef0123456789abcdef';

class FakeSocket {
  constructor() {
    this.sent = [];
    this.listeners = new Map();
    this.closed = false;
    this.url = null;
    this.headers = null;
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type, event = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  message(payload) { this.emit('message', { data: JSON.stringify(payload) }); }
}

function fakeConnect(socket) {
  return async (url, headers) => { socket.url = url; socket.headers = headers; return socket; };
}

const b64 = (bytes) => Buffer.from(bytes).toString('base64');

function openStream(text, options = {}, socket = new FakeSocket()) {
  const audio = [];
  const segments = [];
  const promise = streamGradiumSpeech(
    text, KEY,
    { voiceId: 'voice-id', firstAudioTimeoutMs: 2000, timeoutMs: 5000, onText: (s) => segments.push(s), ...options },
    (wav) => audio.push(new Uint8Array(wav)),
    fakeConnect(socket)
  );
  return { socket, audio, segments, promise };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// ---------------------------------------------------------------------------
// Provider selection
// ---------------------------------------------------------------------------

test('Gradium joins the order after existing providers by default', () => {
  const env = { GOOGLE_TTS_API_KEY: 'g', GRADIUM_API_KEY: 'k', GRADIUM_VOICE_ID: 'v' };
  assert.deepEqual(resolveProviderOrder(env), ['google', 'gradium']);
});

test('Gradium is the only provider when it is the only one configured', () => {
  assert.deepEqual(resolveProviderOrder({ GRADIUM_API_KEY: 'k', GRADIUM_VOICE_ID: 'v' }), ['gradium']);
});

test('TTS_PROVIDER=gradium makes it primary with the existing provider as fallback', () => {
  const env = { GOOGLE_TTS_API_KEY: 'g', GRADIUM_API_KEY: 'k', GRADIUM_VOICE_ID: 'v', TTS_PROVIDER: 'gradium' };
  assert.deepEqual(resolveProviderOrder(env), ['gradium', 'google']);
});

test('TTS_FALLBACK_PROVIDER=gradium keeps the existing provider first', () => {
  const env = { GOOGLE_TTS_API_KEY: 'g', GRADIUM_API_KEY: 'k', GRADIUM_VOICE_ID: 'v', TTS_FALLBACK_PROVIDER: 'gradium' };
  assert.deepEqual(resolveProviderOrder(env), ['google', 'gradium']);
});

test('production order: Google first, Gradium second, ElevenLabs preserved when enabled', () => {
  const env = {
    GOOGLE_TTS_API_KEY: 'g', GRADIUM_API_KEY: 'k', GRADIUM_VOICE_ID: 'v', ELEVENLABS_API_KEY: 'e',
    TTS_PROVIDER: 'google', TTS_FALLBACK_PROVIDER: 'gradium',
  };
  assert.deepEqual(resolveProviderOrder(env), ['google', 'gradium', 'elevenlabs']);
});

test('a missing Google key skips it at runtime instead of silencing the call', () => {
  const env = {
    GRADIUM_API_KEY: 'k', GRADIUM_VOICE_ID: 'v', ELEVENLABS_TTS_ENABLED: 'false',
    TTS_PROVIDER: 'google', TTS_FALLBACK_PROVIDER: 'gradium',
  };
  assert.deepEqual(resolveProviderOrder(env), ['gradium']);
});

test('a Gradium key without a voice is not usable', () => {
  assert.equal(isLibraryOnly({ GRADIUM_API_KEY: 'k' }), true);
  assert.equal(isLibraryOnly({ GRADIUM_API_KEY: 'k', GRADIUM_VOICE_ID: 'v' }), false);
});

test('one voice serves Arabic and English, so a language misdetection cannot switch speakers', () => {
  assert.equal(gradiumVoiceId({ GRADIUM_VOICE_ID: 'ar-voice' }), 'ar-voice');
  assert.equal(gradiumVoiceId({}), '');
});

// ---------------------------------------------------------------------------
// Wire protocol
// ---------------------------------------------------------------------------

test('streams audio: setup, text, end_of_stream, WAV packets, timestamps', async () => {
  const { socket, audio, segments, promise } = openStream('أهلاً بيك.');
  await tick();
  assert.equal(socket.url, GRADIUM_TTS_URL);
  assert.equal(socket.headers['x-api-key'], KEY);
  assert.deepEqual(socket.sent[0], { type: 'setup', voice_id: 'voice-id', model_name: 'default', output_format: 'pcm_24000' });

  socket.message({ type: 'ready', sample_rate: 24000 });
  await tick();
  assert.deepEqual(socket.sent.slice(1), [
    { type: 'text', text: 'أهلاً بيك.' },
    { type: 'end_of_stream' },
  ]);

  socket.message({ type: 'audio', audio: b64([1, 2, 3, 4]) });
  socket.message({ type: 'text', text: 'أهلاً', start_s: 0, stop_s: 0.5 });
  socket.message({ type: 'end_of_stream' });
  const stats = await promise;

  assert.equal(audio.length, 1);
  assert.equal(stats.bytes, 4);
  assert.equal(stats.chunks, 1);
  assert.equal(stats.durationMs, 500);
  assert.deepEqual(segments, [{ text: 'أهلاً', startS: 0, stopS: 0.5 }]);
  const wav = audio[0];
  assert.equal(new TextDecoder().decode(wav.slice(0, 4)), 'RIFF');
  assert.equal(wav.length, WAV_HEADER_BYTES + 4);
  const view = new DataView(wav.buffer, wav.byteOffset);
  assert.equal(view.getUint32(24, true), 24000);
});

test('an odd trailing byte is carried into the next packet', async () => {
  const { socket, audio, promise } = openStream('نص.');
  await tick();
  socket.message({ type: 'ready' });
  socket.message({ type: 'audio', audio: b64([1, 2, 3]) });
  socket.message({ type: 'audio', audio: b64([4]) });
  socket.message({ type: 'end_of_stream' });
  const stats = await promise;
  assert.equal(stats.bytes, 4);
  assert.equal(audio.length, 2);
  assert.deepEqual([...audio[0].slice(WAV_HEADER_BYTES)], [1, 2]);
  assert.deepEqual([...audio[1].slice(WAV_HEADER_BYTES)], [3, 4]);
});

test('a provider error is credential-free', async () => {
  const { socket, promise } = openStream('نص.');
  await tick();
  socket.message({ type: 'ready' });
  socket.message({ type: 'error', code: 1008, message: 'invalid key ' + KEY });
  await assert.rejects(promise, (error) => {
    assert.match(error.message, /Gradium TTS error 1008/);
    assert.ok(!error.message.includes(KEY));
    return true;
  });
});

test('abort stops the stream', async () => {
  const controller = new AbortController();
  const { socket, promise } = openStream('نص طويل.', { signal: controller.signal });
  await tick();
  socket.message({ type: 'ready' });
  controller.abort();
  await assert.rejects(promise, /interrupted/);
});

test('a stalled stream hits the first-audio deadline', async () => {
  const { promise } = openStream('نص.', { firstAudioTimeoutMs: 20 });
  await assert.rejects(promise, /first audio/);
});

test('a closed socket rejects instead of hanging', async () => {
  const { socket, promise } = openStream('نص.');
  await tick();
  socket.emit('close', {});
  await assert.rejects(promise, /connection closed/);
});

test('empty text and a missing voice are refused before connecting', async () => {
  await assert.rejects(streamGradiumSpeech(' ', KEY, { voiceId: 'v' }, () => {}, fakeConnect(new FakeSocket())), /empty text/);
  await assert.rejects(streamGradiumSpeech('نص', KEY, { voiceId: ' ' }, () => {}, fakeConnect(new FakeSocket())), /GRADIUM_VOICE_ID/);
  await assert.rejects(streamGradiumSpeech('نص', '', { voiceId: 'v' }, () => {}, fakeConnect(new FakeSocket())), /GRADIUM_API_KEY/);
});

test('an unsupported output format is refused', async () => {
  const { socket, promise } = openStream('نص.', { outputFormat: 'opus' });
  await assert.rejects(promise, /Unsupported Gradium output format/);
  assert.equal(socket.sent.length, 0);
});

// ---------------------------------------------------------------------------
// Buffered path
// ---------------------------------------------------------------------------

test('buffered synthesis returns one WAV with every PCM byte', async () => {
  const socket = new FakeSocket();
  const promise = synthesizeGradiumSpeech('نص.', KEY, { voiceId: 'voice-id' }, fakeConnect(socket));
  await tick();
  socket.message({ type: 'ready' });
  socket.message({ type: 'audio', audio: b64([1, 2, 3, 4]) });
  socket.message({ type: 'audio', audio: b64([5, 6]) });
  socket.message({ type: 'end_of_stream' });
  const result = await promise;
  assert.equal(result.mimeType, 'audio/wav');
  const wav = new Uint8Array(result.audio);
  assert.equal(wav.length, WAV_HEADER_BYTES + 6);
  assert.deepEqual([...wav.slice(WAV_HEADER_BYTES)], [1, 2, 3, 4, 5, 6]);
});
