// Focused verification for inbound WhatsApp voice notes: the audio is
// downloaded, transcribed and treated exactly like a text message. Runs
// against in-memory SQLite with a stubbed Graph API and Deepgram: no network.
// Run: node --import ./tests/ts-register.mjs --test tests/whatsapp-audio.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { openDatabase, d1Adapter } from './reliability-helpers.mjs';
import { whatsappWebhook, transcribeWhatsAppAudio } from '../src/lib/whatsapp.ts';

const SECRET = 'meta-app-secret';
const TOKEN = 'wa-access-token';
const DG = 'deepgram-key';
const env = (db, extra = {}) => ({
  DB: db, CONTACT_ENC_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', WHATSAPP_TENANT: 'tenant-a', WHATSAPP_PHONE_ID: '1234567890',
  WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_VERIFY_TOKEN: 'verify', META_APP_SECRET: SECRET,
  META_GRAPH_VERSION: 'v21.0', DEEPGRAM_API_KEY: DG, ...extra,
});

function seeded() {
  const raw = openDatabase();
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES ('t1','tenant-a','منشأة ألف','active');`);
  return { raw, d1: d1Adapter(raw) };
}

const now = () => Math.floor(Date.now() / 1000);

function textPayload(overrides = {}) {
  return { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: '1234567890' },
    messages: [{ from: '201001234567', id: 'wamid.TEXT1', type: 'text', timestamp: String(now()), text: { body: 'مرحباً' } }],
  } }] }], ...overrides };
}

function audioPayload(audio = {}, extra = {}) {
  return { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: '1234567890' },
    messages: [{ from: '201001234567', id: 'wamid.AUDIO1', type: 'audio', timestamp: String(now()),
      audio: { id: 'media_1', mime_type: 'audio/ogg', voice: true, ...audio } }],
  } }] }], ...extra };
}

/** A real signed webhook POST, exactly like Meta sends it. */
function signedRequest(payload) {
  const body = JSON.stringify(payload);
  const signature = 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');
  return new Request('https://voice.example.test/webhooks/meta/whatsapp', {
    method: 'POST', body, headers: { 'x-hub-signature-256': signature, 'Content-Type': 'application/json' },
  });
}

/** Graph media + Deepgram stub that records every call. */
function providers({ transcript = 'أنا عايز أحجز ميعاد بكرة', mediaStatus = 200, sttStatus = 200, fileBytes = 1024 } = {}) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', contentType: init.headers?.['Content-Type'] ?? init.headers?.['content-type'] });
    if (String(url).startsWith('https://graph.facebook.com/v21.0/media_1')) {
      return Response.json({ url: 'https://lookaside.fbsbx.test/media_1', mime_type: 'audio/ogg', file_size: fileBytes }, { status: mediaStatus });
    }
    if (String(url).startsWith('https://lookaside.fbsbx.test/')) {
      return new Response(new Uint8Array(fileBytes).fill(7), { status: 200, headers: { 'Content-Type': 'audio/ogg' } });
    }
    if (String(url).startsWith('https://api.deepgram.com/v1/listen')) {
      return Response.json({ results: { channels: [{ alternatives: [{ transcript }] }] } }, { status: sttStatus });
    }
    throw new Error('unexpected URL ' + url);
  };
  return { calls, fetcher };
}

test('a voice note is transcribed and dispatched like text', async () => {
  const { d1 } = seeded();
  const { calls, fetcher } = providers();
  const dispatched = [];
  const response = await whatsappWebhook(signedRequest(audioPayload()), env(d1),
    async (incoming) => { dispatched.push(incoming); return 'accepted'; }, true, fetcher);
  assert.equal(response.status, 200);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].text, 'أنا عايز أحجز ميعاد بكرة');
  assert.equal(dispatched[0].eventId, 'wamid.AUDIO1');
  const stt = calls.find(c => c.url.includes('deepgram'));
  assert.ok(stt, 'Deepgram was called');
  assert.equal(stt.method, 'POST');
  assert.equal(stt.contentType, 'audio/ogg');
});

test('text messages still work unchanged', async () => {
  const { d1 } = seeded();
  const dispatched = [];
  const response = await whatsappWebhook(signedRequest(textPayload()), env(d1),
    async (incoming) => { dispatched.push(incoming); return 'accepted'; }, true, providers().fetcher);
  assert.equal(response.status, 200);
  assert.equal(dispatched[0].text, 'مرحباً');
});

test('non-text, non-audio messages are ignored without any download', async () => {
  const { d1 } = seeded();
  const { calls, fetcher } = providers();
  const payload = textPayload();
  payload.entry[0].changes[0].value.messages = [{ from: '201001234567', id: 'wamid.IMG', type: 'image', timestamp: String(now()), image: { id: 'x' } }];
  const response = await whatsappWebhook(signedRequest(payload), env(d1), async () => 'accepted', true, fetcher);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 0);
});

test('an unsupported audio type is dropped without transcription', async () => {
  const { d1 } = seeded();
  const { calls, fetcher } = providers();
  const dispatched = [];
  const response = await whatsappWebhook(signedRequest(audioPayload({ mime_type: 'video/mp4' })), env(d1),
    async (incoming) => { dispatched.push(incoming); return 'accepted'; }, true, fetcher);
  assert.equal(response.status, 200);
  assert.equal(dispatched.length, 0);
  assert.equal(calls.filter(c => c.url.includes('deepgram')).length, 0);
});

test('oversized audio is dropped before download', async () => {
  const { d1 } = seeded();
  const { calls, fetcher } = providers();
  const response = await whatsappWebhook(signedRequest(audioPayload({ file_size: 11 * 1024 * 1024 })), env(d1), async () => 'accepted', true, fetcher);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 0);
});

test('a media download failure asks Meta to retry', async () => {
  const { d1 } = seeded();
  const { fetcher } = providers({ mediaStatus: 503 });
  const response = await whatsappWebhook(signedRequest(audioPayload()), env(d1), async () => 'accepted', true, fetcher);
  assert.equal(response.status, 503);
});

test('a Deepgram failure asks Meta to retry', async () => {
  const { d1 } = seeded();
  const { fetcher } = providers({ sttStatus: 502 });
  const response = await whatsappWebhook(signedRequest(audioPayload()), env(d1), async () => 'accepted', true, fetcher);
  assert.equal(response.status, 503);
});

test('an empty transcript is not dispatched', async () => {
  const { d1 } = seeded();
  const dispatched = [];
  const response = await whatsappWebhook(signedRequest(audioPayload()), env(d1),
    async (incoming) => { dispatched.push(incoming); return 'accepted'; }, true, providers({ transcript: '   ' }).fetcher);
  assert.equal(response.status, 200);
  assert.equal(dispatched.length, 0);
});

test('the legacy inbox stores the transcript, never the audio', async () => {
  const { raw, d1 } = seeded();
  const response = await whatsappWebhook(signedRequest(audioPayload()), env(d1), undefined, true, providers().fetcher);
  assert.equal(response.status, 200);
  const row = raw.prepare(`SELECT mid, message_enc FROM whatsapp_inbox`).get();
  assert.equal(row.mid, 'wamid.AUDIO1');
  assert.ok(!row.message_enc.includes('audio'));
});

test('an unsigned or forged webhook is refused before any work', async () => {
  const { d1 } = seeded();
  const { calls, fetcher } = providers();
  const body = JSON.stringify(audioPayload());
  const forged = new Request('https://voice.example.test/webhooks/meta/whatsapp', {
    method: 'POST', body, headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
  });
  assert.equal((await whatsappWebhook(forged, env(d1), async () => 'accepted', true, fetcher)).status, 403);
  assert.equal(calls.length, 0);
});

test('missing configuration retries instead of losing the note', async () => {
  const { d1 } = seeded();
  const noKey = await transcribeWhatsAppAudio(env(d1, { DEEPGRAM_API_KEY: '' }), { id: 'media_1', mime_type: 'audio/ogg' }, providers().fetcher);
  assert.deepEqual(noKey, { text: null, retryable: true });
  const noVersion = await transcribeWhatsAppAudio(env(d1, { META_GRAPH_VERSION: '' }), { id: 'media_1' }, providers().fetcher);
  assert.deepEqual(noVersion, { text: null, retryable: true });
});
