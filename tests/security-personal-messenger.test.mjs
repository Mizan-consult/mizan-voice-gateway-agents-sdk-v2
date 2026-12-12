// Focused regression: personal Messenger traffic must never fall into the
// company inbox, and personal conversations stay scoped to their owner.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule, privateKey, now} from './security-helpers.mjs';

const {d1} = memoryDb(['migration-messenger.sql', 'migration-messenger-personal.sql']);
const {receiveMetaCustomerMessage} = await bundleModule('src/lib/customer-messaging/messages.ts');
const {personalMessengerApi} = await bundleModule('src/lib/messenger-personal.ts');
const {encryptPII} = await bundleModule('src/lib/crypto.ts');

const SECRET = 'test-session-secret-at-least-32-chars!!';
const KEY = 'a'.repeat(64);
const PAGE = '123456789';
const SENDER = '555000111';
const env = (extra = {}) => ({
  DB: d1, SESSION_SECRET: SECRET, CONTACT_ENC_KEY: KEY,
  BACKGROUND_QUEUE: {send: async () => {}},
  MIZAN_CUSTOMER_MESSAGING: 'enabled', MIZAN_META_CHANNELS: 'messenger',
  MIZAN_META_APP_ID: PAGE, META_APP_SECRET: 'app-secret', META_GRAPH_VERSION: 'v23.0', META_VERIFY_TOKEN: 'verify',
  ...extra,
});

d1.prepare(`INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active'),('beta','Beta','active')`).bind().run();
await d1.batch([
  d1.prepare(`INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
    ('u1','alpha','one@example.test','x','clinic_admin'),('u2','alpha','two@example.test','x','clinic_admin'),('u3','beta','three@example.test','x','clinic_admin')`),
  d1.prepare(`INSERT INTO company_settings(tenant_slug,page_id,token_enc) VALUES('alpha',?,'tok')`).bind(PAGE),
  d1.prepare(`INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,credential_enc,revision,state)
    VALUES('ch1','alpha','messenger',?,'Page','cred','r1','connected')`).bind(PAGE),
  d1.prepare(`INSERT INTO personal_messenger_links(id,tenant_slug,user_id,channel_id,channel_revision,page_id,sender_key,state,expires_at)
    VALUES('l1','alpha','u1','ch1','r1',?,?,'linked',?)`)
    .bind(PAGE, await privateKey(SECRET, JSON.stringify(['personal-messenger-peer', 'v1', PAGE, SENDER])), now() + 600),
]);
const incoming = {assetId: PAGE, eventId: 'mid-1', sender: SENDER, text: 'رسالة خاصة', receivedAt: now()};
// main returns a boolean; the pending PR #147 returns an intake disposition.
const delivered = value => value === true || value === 'accepted' || value === 'duplicate' || value === 'rejected';
const count = table => d1.prepare(`SELECT COUNT(*) AS n FROM ${table}`).bind().first().then(row => row.n);

// Missing personal configuration: the linked sender's message must not reach the company inbox.
assert.equal(delivered(await receiveMetaCustomerMessage(env(), 'messenger', incoming)), true);
assert.equal(await count('customer_messages'), 0, 'personal message leaked into company inbox');
assert.equal(await count('personal_messenger_turns'), 0);

// Paused personal routing also fails closed (no company storage, no personal storage).
assert.equal(delivered(await receiveMetaCustomerMessage(env({MIZAN_MESSENGER_PERSONAL: 'paused'}), 'messenger',
  {...incoming, eventId: 'mid-2'})), true);
assert.equal(await count('customer_messages'), 0);
assert.equal(await count('personal_messenger_turns'), 0);

// A sender with no personal binding keeps using the normal company inbox.
assert.equal(delivered(await receiveMetaCustomerMessage(env(), 'messenger',
  {...incoming, eventId: 'mid-3', sender: '999888777'})), true);
assert.equal(await count('customer_messages'), 1);

// Personal history is scoped to the member's own tenant and user.
await d1.batch([
  d1.prepare(`INSERT INTO personal_messenger_turns(id,tenant_slug,user_id,source,state,input_enc,created_at)
    VALUES('t1','alpha','u1','web','done',?,unixepoch()),('t2','alpha','u2','web','done',?,unixepoch())`)
    .bind(await encryptPII('one', {CONTACT_ENC_KEY: KEY}), await encryptPII('two', {CONTACT_ENC_KEY: KEY})),
]);
const api = await personalMessengerApi(
  new Request('https://example.test/api/client/messenger-personal', {method: 'GET'}),
  env({MIZAN_MESSENGER_PERSONAL: 'paused'}), {id: 'u1', tenantSlug: 'alpha'});
assert.equal(api.status, 200);
const body = await api.json();
assert.equal(body.turns.length, 1, 'history leaked across members');
assert.equal(body.turns[0].id, 't1');

// A member of another tenant cannot start a link against this tenant's Page.
const cross = await personalMessengerApi(
  new Request('https://example.test/api/client/messenger-personal', {method: 'POST',
    headers: {Origin: 'https://example.test', 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'start', page: PAGE})}),
  env({MIZAN_MESSENGER_PERSONAL: 'enabled'}), {id: 'u3', tenantSlug: 'beta'});
assert.equal(cross.status, 409);
assert.equal(await count('personal_messenger_links'), 1);

console.log('personal messenger isolation: ok');
