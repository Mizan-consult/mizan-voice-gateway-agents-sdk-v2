// WhatsApp customer-channel flow: inbound webhook -> dispatch, and one
// outbound reply with a provider receipt. No live Meta credentials.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleModule } from './security-helpers.mjs';

const { whatsappWebhook } = await bundleModule('src/lib/whatsapp.ts');
const { deliverCustomerReply } = await bundleModule('src/lib/customer-messaging/providers.ts');

const ASSET = '100000000000001';
const SENDER = '201000000001';

async function signedRequest(payload, secret = 'secret') {
  const raw = new TextEncoder().encode(JSON.stringify(payload));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, raw));
  const signature = 'sha256=' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return new Request('https://example.test/webhooks/meta/whatsapp', {
    method: 'POST', body: raw, headers: { 'x-hub-signature-256': signature },
  });
}

const payload = (overrides = {}) => ({
  object: 'whatsapp_business_account',
  entry: [{
    id: '1234',
    changes: [{
      field: 'messages',
      value: {
        metadata: { phone_number_id: ASSET },
        messages: [{
          id: 'wamid.inbound.1',
          from: SENDER,
          timestamp: String(Math.floor(Date.now() / 1000)),
          type: 'text',
          text: { body: 'مرحبا' },
          ...overrides,
        }],
      },
    }],
  }],
});

const env = { WHATSAPP_VERIFY_TOKEN: 'verify', META_APP_SECRET: 'secret', META_GRAPH_VERSION: 'v27.0' };

test('whatsapp webhook dispatches a text message with stable identity', async () => {
  let received = null;
  const response = await whatsappWebhook(await signedRequest(payload()), env, async incoming => {
    received = incoming;
    return 'accepted';
  });
  assert.equal(response.status, 200);
  assert.equal(received.assetId, ASSET);
  assert.equal(received.eventId, 'wamid.inbound.1');
  assert.equal(received.sender, SENDER);
  assert.equal(received.text, 'مرحبا');
});

test('whatsapp webhook asks for redelivery when dispatch is retryable', async () => {
  const response = await whatsappWebhook(await signedRequest(payload()), env, async () => 'retryable');
  assert.equal(response.status, 503);
});

test('whatsapp webhook answers the verification challenge', async () => {
  const request = new Request('https://example.test/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=abc123');
  const response = await whatsappWebhook(request, env, async () => 'accepted');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'abc123');
});

test('whatsapp reply records the provider message id as an accepted receipt', async () => {
  const original = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), body: JSON.parse(String(init.body)) };
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.out.1' }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const result = await deliverCustomerReply({ META_GRAPH_VERSION: 'v27.0' }, 'whatsapp', {
      token: 'token', assetId: ASSET, eventId: 'wamid.inbound.1', sender: SENDER, text: 'أهلاً',
    });
    assert.deepEqual({ ...result }, { state: 'accepted', receipt: 'wamid.out.1' });
    assert.match(seen.url, new RegExp(`/${ASSET}/messages$`, 'u'));
    assert.equal(seen.body.messaging_product, 'whatsapp');
    assert.equal(seen.body.to, SENDER);
    assert.equal(seen.body.text.body, 'أهلاً');
    assert.equal(seen.body.context.message_id, 'wamid.inbound.1');
  } finally {
    globalThis.fetch = original;
  }
});

test('whatsapp provider rejection is review, never a silent retry', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'bad' } }), {
    status: 400, headers: { 'content-type': 'application/json' },
  });
  try {
    const result = await deliverCustomerReply({ META_GRAPH_VERSION: 'v27.0' }, 'whatsapp', {
      token: 'token', assetId: ASSET, eventId: 'wamid.inbound.1', sender: SENDER, text: 'أهلاً',
    });
    assert.equal(result.state, 'review');
  } finally {
    globalThis.fetch = original;
  }
});
