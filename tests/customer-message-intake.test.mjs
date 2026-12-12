// Regression: inbound customer messages must never be silently dropped.
// Every event that reaches intake now has an explicit durable outcome, and the
// Meta webhook only answers 200 when the event was stored or permanently
// decided; an unrecorded event asks for provider redelivery.
import assert from 'node:assert/strict';
import test from 'node:test';
import {bundleModule, openDatabase, d1Adapter, fakeQueue, CONTACT_ENC_KEY, SESSION_SECRET} from './reliability-helpers.mjs';

const {receiveMetaCustomerMessage} = await bundleModule('src/lib/customer-messaging/messages.ts');
const {messengerWebhook} = await bundleModule('src/lib/messenger.ts');

const now = () => Math.floor(Date.now() / 1000);
const ASSET = '100000000000001';

function setup({state = 'connected', revision = 'rev-1', plan = 'managed'} = {}) {
  const db = openDatabase();
  db.exec(`
    INSERT INTO tenants(slug,name,status,plan_tier) VALUES('alpha','Alpha','active','${plan}');
    INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,credential_enc,revision,state)
      VALUES('ch-1','alpha','messenger','${ASSET}','Page','cred','${revision}','${state}');
  `);
  const queue = fakeQueue();
  const env = {
    DB: d1Adapter(db), CONTACT_ENC_KEY, SESSION_SECRET, BACKGROUND_QUEUE: queue,
    MIZAN_CUSTOMER_MESSAGING: 'enabled', MIZAN_META_CHANNELS: 'messenger',
    META_VERIFY_TOKEN: 'verify', META_APP_SECRET: 'secret',
    MIZAN_META_APP_ID: '2582418612262877', META_GRAPH_VERSION: 'v27.0',
  };
  const event = (overrides = {}) => ({
    assetId: ASSET, eventId: 'mid-1', sender: '5550001', text: 'مرحبا', receivedAt: now(), ...overrides,
  });
  return {db, env, queue, event};
}

const outcomes = db => db.prepare('SELECT event_id,outcome,reason FROM customer_message_outcomes ORDER BY event_id').all();

test('an accepted message is stored once, queued once, and recorded as accepted', async () => {
  const {db, env, queue, event} = setup();
  assert.equal(await receiveMetaCustomerMessage(env, 'messenger', event()), 'accepted');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM customer_messages').get().n, 1);
  assert.equal(queue.sent.length, 1);
  assert.deepEqual(outcomes(db).map(row => row.outcome), ['accepted']);
});

test('a duplicate provider delivery is idempotent and recorded as duplicate', async () => {
  const {db, env, queue, event} = setup();
  assert.equal(await receiveMetaCustomerMessage(env, 'messenger', event()), 'accepted');
  assert.equal(await receiveMetaCustomerMessage(env, 'messenger', event()), 'duplicate');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM customer_messages').get().n, 1);
  assert.equal(queue.sent.length, 1);
  assert.deepEqual(outcomes(db).map(row => row.outcome), ['duplicate']);
});

test('a stale message is rejected explicitly instead of vanishing', async () => {
  const {db, env, event} = setup();
  assert.equal(await receiveMetaCustomerMessage(env, 'messenger', event({receivedAt: now() - 2 * 86400})), 'rejected');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM customer_messages').get().n, 0);
  assert.deepEqual(outcomes(db).map(row => [row.outcome, row.reason]), [['rejected', 'stale']]);
});

test('a disconnected channel records a rejection', async () => {
  const {db, env, event} = setup({state: 'disconnected'});
  assert.equal(await receiveMetaCustomerMessage(env, 'messenger', event()), 'rejected');
  assert.deepEqual(outcomes(db).map(row => [row.outcome, row.reason]), [['rejected', 'channel_disconnected']]);
});

test('a rotated channel revision records a rejection', async () => {
  const {db, env, event} = setup({revision: 'rev-2'});
  const channel = db.prepare('SELECT * FROM customer_channels WHERE id=?').get('ch-1');
  assert.equal(channel.revision, 'rev-2');
  // Intake receives the old revision; the row in the database has moved on.
  const {receiveCustomerMessage} = await bundleModule('src/lib/customer-messaging/messages.ts');
  const result = await receiveCustomerMessage(env, {...channel, revision: 'rev-1'}, event());
  assert.equal(result.outcome, 'rejected');
  assert.deepEqual(outcomes(db).map(row => [row.outcome, row.reason]), [['rejected', 'channel_unavailable']]);
});

test('quota exhaustion is recorded, not silently acknowledged', async () => {
  const {db, env, event} = setup();
  assert.equal(await receiveMetaCustomerMessage(env, 'messenger', event()), 'accepted');
  const thread = db.prepare('SELECT id FROM customer_threads LIMIT 1').get();
  const insert = db.prepare(`INSERT INTO customer_messages
    (id,tenant_slug,channel_id,channel_revision,thread_id,event_id,body_enc,received_at,state)
    VALUES(?,?,?,?,?,?,?,?,'queued')`);
  for (let i = 1; i < 60; i++) {
    insert.run('m' + i, 'alpha', 'ch-1', 'rev-1', thread.id, 'evt-' + i, 'x', now());
  }
  assert.equal(await receiveMetaCustomerMessage(env, 'messenger', event({eventId: 'mid-over-quota'})), 'rejected');
  const row = db.prepare('SELECT outcome,reason FROM customer_message_outcomes WHERE event_id=?').get('mid-over-quota');
  assert.deepEqual({...row}, {outcome: 'rejected', reason: 'quota'});
});

test('a storage failure is retryable, never acknowledged as success', async () => {
  const {env, event} = setup();
  env.DB = {...env.DB, batch: async () => { throw new Error('D1 unavailable'); }};
  assert.equal(await receiveMetaCustomerMessage(env, 'messenger', event()), 'retryable');
});

async function signedRequest(env, payload) {
  const raw = new TextEncoder().encode(JSON.stringify(payload));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.META_APP_SECRET),
    {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, raw));
  const signature = 'sha256=' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return new Request('https://example.test/webhooks/meta/messenger', {
    method: 'POST', body: raw, headers: {'x-hub-signature-256': signature},
  });
}

const pagePayload = (time = Date.now()) => ({
  object: 'page',
  entry: [{id: ASSET, messaging: [{sender: {id: '5550001'}, recipient: {id: ASSET},
    timestamp: time, message: {mid: 'mid-hook-1', text: 'hello'}}]}],
});

test('the Meta webhook answers 200 for a permanently rejected event and 503 for a retryable one', async () => {
  const env = {META_APP_SECRET: 'secret', META_VERIFY_TOKEN: 'verify'};
  const rejected = await messengerWebhook(await signedRequest(env, pagePayload()), env,
    undefined, async () => 'rejected');
  assert.equal(rejected.status, 200);
  const retryable = await messengerWebhook(await signedRequest(env, pagePayload()), env,
    undefined, async () => 'retryable');
  assert.equal(retryable.status, 503);
  const accepted = await messengerWebhook(await signedRequest(env, pagePayload()), env,
    undefined, async () => 'accepted');
  assert.equal(accepted.status, 200);
});
