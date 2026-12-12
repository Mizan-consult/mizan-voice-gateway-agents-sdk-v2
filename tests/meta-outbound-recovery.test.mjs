// Regression: a failed owner-approved outbound reply must not be stuck in
// "check_delivery" forever. Definite provider failures become retryable,
// ambiguous ones stay uncertain (never auto-resent), and retries keep the
// tenant/page/age authorization checks.
import assert from 'node:assert/strict';
import test from 'node:test';
import {bundleModule, openDatabase, d1Adapter, CONTACT_ENC_KEY} from './reliability-helpers.mjs';

const {sendMessengerReply} = await bundleModule('src/lib/messenger.ts');
const {sendWhatsAppReply} = await bundleModule('src/lib/whatsapp.ts');
const {recoverMetaOutbound} = await bundleModule('src/lib/meta-outbound.ts');
const {encryptPII} = await bundleModule('src/lib/crypto.ts');

const PAGE = '111222333';
const PHONE = '1500769083116474';
const now = Date.now();

async function setup() {
  const db = openDatabase();
  const tokenEnc = await encryptPII('provider-token', {CONTACT_ENC_KEY});
  const messageEnc = await encryptPII(JSON.stringify({sender: '5550001', text: 'hello'}), {CONTACT_ENC_KEY});
  db.exec(`INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active')`);
  db.prepare('INSERT INTO company_settings(tenant_slug,page_id,token_enc) VALUES(?,?,?)').run('alpha', PAGE, tokenEnc);
  db.prepare(`INSERT INTO messenger_inbox(tenant_slug,page_id,mid,received_ms,message_enc,state)
    VALUES('alpha',?,?,?,?,'open')`).run(PAGE, 'mid-1', now, messageEnc);
  db.prepare(`INSERT INTO whatsapp_inbox(tenant_slug,phone_id,mid,received_ms,message_enc,state)
    VALUES('alpha',?,?,?,?,'open')`).run(PHONE, 'wamid-1', now, messageEnc);
  const env = {DB: d1Adapter(db), CONTACT_ENC_KEY, META_GRAPH_VERSION: 'v27.0',
    WHATSAPP_TENANT: 'alpha', WHATSAPP_PHONE_ID: PHONE, WHATSAPP_ACCESS_TOKEN: 'token'};
  const state = (table, mid) => db.prepare(`SELECT state,delivery_id FROM ${table} WHERE mid=?`).get(mid);
  return {db, env, state};
}

function mockFetch(t, handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({url, init}); return handler(calls.length, url, init); };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

const response = (status, body) => ({ok: status >= 200 && status < 300, status, json: async () => body});

test('a permanent Messenger rejection is recorded as failed and is not retried', async t => {
  const {env, state} = await setup();
  mockFetch(t, () => response(400, {error: {code: 100, error_subcode: 2018001}}));
  const first = await sendMessengerReply(env, 'alpha', 'owner', {page_id: PAGE, mid: 'mid-1', text: 'reply'}, 'https://graph.test');
  assert.equal(first.status, 502);
  assert.equal((await first.json()).state, 'failed');
  assert.equal(state('messenger_inbox', 'mid-1').state, 'failed');
  const second = await sendMessengerReply(env, 'alpha', 'owner', {page_id: PAGE, mid: 'mid-1', text: 'reply'}, 'https://graph.test');
  assert.equal(second.status, 409);
});

test('a rate-limited Messenger reply can be retried and then succeeds', async t => {
  const {env, state} = await setup();
  const calls = mockFetch(t, n => n === 1 ? response(429, {error: {code: 4}})
    : response(200, {message_id: 'delivered-1'}));
  const first = await sendMessengerReply(env, 'alpha', 'owner', {page_id: PAGE, mid: 'mid-1', text: 'reply'}, 'https://graph.test');
  assert.equal(first.status, 502);
  assert.equal((await first.json()).state, 'retry');
  assert.equal(state('messenger_inbox', 'mid-1').state, 'retry');
  const second = await sendMessengerReply(env, 'alpha', 'owner', {page_id: PAGE, mid: 'mid-1', text: 'reply'}, 'https://graph.test');
  assert.equal(second.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(state('messenger_inbox', 'mid-1').state, 'accepted');
  assert.equal(state('messenger_inbox', 'mid-1').delivery_id, 'delivered-1');
});

test('an ambiguous Messenger failure stays uncertain and is never auto-resent', async t => {
  const {env, state} = await setup();
  mockFetch(t, () => { throw new Error('network down'); });
  const first = await sendMessengerReply(env, 'alpha', 'owner', {page_id: PAGE, mid: 'mid-1', text: 'reply'}, 'https://graph.test');
  assert.equal((await first.json()).state, 'uncertain');
  assert.equal(state('messenger_inbox', 'mid-1').state, 'uncertain');
  const second = await sendMessengerReply(env, 'alpha', 'owner', {page_id: PAGE, mid: 'mid-1', text: 'reply'}, 'https://graph.test');
  assert.equal(second.status, 409);
});

test('a retry still respects the tenant page binding and the reply window', async t => {
  const {env} = await setup();
  mockFetch(t, () => response(429, {error: {code: 4}}));
  await sendMessengerReply(env, 'alpha', 'owner', {page_id: PAGE, mid: 'mid-1', text: 'reply'}, 'https://graph.test');
  const wrongPage = await sendMessengerReply(env, 'alpha', 'owner', {page_id: '999999999', mid: 'mid-1', text: 'reply'}, 'https://graph.test');
  assert.equal(wrongPage.status, 409);
  const wrongTenant = await sendMessengerReply(env, 'beta', 'owner', {page_id: PAGE, mid: 'mid-1', text: 'reply'}, 'https://graph.test');
  assert.equal(wrongTenant.status, 409);
});

test('a rate-limited WhatsApp reply can be retried and then succeeds', async t => {
  const {env, state} = await setup();
  mockFetch(t, n => n === 1 ? response(429, {error: {code: 131056}})
    : response(200, {messages: [{id: 'wamid-out-1'}]}));
  const first = await sendWhatsAppReply(env, 'alpha', 'owner', {phone_id: PHONE, mid: 'wamid-1', text: 'reply'}, 'https://graph.test');
  assert.equal((await first.json()).state, 'retry');
  assert.equal(state('whatsapp_inbox', 'wamid-1').state, 'retry');
  const second = await sendWhatsAppReply(env, 'alpha', 'owner', {phone_id: PHONE, mid: 'wamid-1', text: 'reply'}, 'https://graph.test');
  assert.equal(second.status, 200);
  assert.equal(state('whatsapp_inbox', 'wamid-1').state, 'accepted');
});

test('recovery marks crashed sends and legacy check_delivery rows uncertain', async () => {
  const {db, env} = await setup();
  db.prepare("UPDATE messenger_inbox SET state='sending',delivery_id=? WHERE mid='mid-1'").run('claim:' + (now - 10 * 60000));
  db.prepare("UPDATE whatsapp_inbox SET state='check_delivery' WHERE mid='wamid-1'").run();
  await recoverMetaOutbound(env.DB);
  assert.equal(db.prepare("SELECT state FROM messenger_inbox WHERE mid='mid-1'").get().state, 'uncertain');
  assert.equal(db.prepare("SELECT state FROM whatsapp_inbox WHERE mid='wamid-1'").get().state, 'uncertain');
});

test('recovery leaves an in-flight send alone', async () => {
  const {db, env} = await setup();
  db.prepare("UPDATE messenger_inbox SET state='sending',delivery_id=? WHERE mid='mid-1'").run('claim:' + Date.now());
  await recoverMetaOutbound(env.DB);
  assert.equal(db.prepare("SELECT state FROM messenger_inbox WHERE mid='mid-1'").get().state, 'sending');
});
