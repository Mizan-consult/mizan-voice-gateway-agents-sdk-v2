// Focused regression: personal WhatsApp traffic must never fall into the
// company inbox, and personal conversations stay scoped to their owner.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule, privateKey, now} from './security-helpers.mjs';

const {db, d1} = memoryDb(['migration-whatsapp-personal.sql']);
const {receiveMetaCustomerMessage} = await bundleModule('src/lib/customer-messaging/messages.ts');
const {personalWhatsAppApi} = await bundleModule('src/lib/whatsapp-personal.ts');
const {encryptPII} = await bundleModule('src/lib/crypto.ts');

const SECRET = 'test-session-secret-at-least-32-chars!!';
const KEY = 'a'.repeat(64);
const PHONE = '1500769083116474';
const SENDER = '201000000001';
const env = (extra = {}) => ({
  DB: d1, SESSION_SECRET: SECRET, CONTACT_ENC_KEY: KEY,
  BACKGROUND_QUEUE: {send: async () => {}},
  MIZAN_CUSTOMER_MESSAGING: 'enabled', MIZAN_META_CHANNELS: 'whatsapp',
  MIZAN_META_APP_ID: '1234567890', META_APP_SECRET: 'app-secret', META_GRAPH_VERSION: 'v23.0',
  WHATSAPP_VERIFY_TOKEN: 'wa-verify',
  ...extra,
});

d1.prepare(`INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active'),('beta','Beta','active')`).bind().run();
await d1.batch([
  d1.prepare(`INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
    ('u1','alpha','one@example.test','x','clinic_admin'),('u2','alpha','two@example.test','x','clinic_admin'),('u3','beta','three@example.test','x','clinic_admin')`),
  d1.prepare(`INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,credential_enc,revision,state)
    VALUES('ch1','alpha','whatsapp',?,'+20 100 000 0000','cred','r1','connected')`).bind(PHONE),
  d1.prepare(`INSERT INTO personal_whatsapp_links(id,tenant_slug,user_id,channel_id,channel_revision,phone_id,sender_key,state,expires_at)
    VALUES('l1','alpha','u1','ch1','r1',?,?,'linked',?)`)
    .bind(PHONE, await privateKey(SECRET, JSON.stringify(['personal-whatsapp-peer', 'v1', PHONE, SENDER])), now() + 600),
]);
const incoming = {assetId: PHONE, eventId: 'wamid-1', sender: SENDER, text: 'رسالة خاصة', receivedAt: now()};
const delivered = value => value === true || value === 'accepted' || value === 'duplicate' || value === 'rejected';
const count = table => d1.prepare(`SELECT COUNT(*) AS n FROM ${table}`).bind().first().then(row => row.n);

// Missing personal configuration: the linked sender's message must not reach the company inbox.
assert.equal(delivered(await receiveMetaCustomerMessage(env(), 'whatsapp', incoming)), true);
assert.equal(await count('customer_messages'), 0, 'personal message leaked into company inbox');
assert.equal(await count('personal_whatsapp_turns'), 0);

// Paused personal routing also fails closed (no company storage, no personal storage).
assert.equal(delivered(await receiveMetaCustomerMessage(env({MIZAN_WHATSAPP_PERSONAL: 'paused'}), 'whatsapp',
  {...incoming, eventId: 'wamid-2'})), true);
assert.equal(await count('customer_messages'), 0);
assert.equal(await count('personal_whatsapp_turns'), 0);

// A sender with no personal binding keeps using the normal company inbox.
assert.equal(delivered(await receiveMetaCustomerMessage(env(), 'whatsapp',
  {...incoming, eventId: 'wamid-3', sender: '201000000099'})), true);
assert.equal(await count('customer_messages'), 1);

// The same phone number messaging another business never reuses this binding.
d1.prepare(`INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,credential_enc,revision,state)
  VALUES('ch2','beta','whatsapp','9998887777','+20 111 111 1111','cred2','r2','connected')`).bind().run();
assert.equal(delivered(await receiveMetaCustomerMessage(env(), 'whatsapp',
  {...incoming, assetId: '9998887777', eventId: 'wamid-4'})), true);
assert.equal(await count('customer_messages'), 2);

// Personal history is scoped to the member's own tenant and user.
await d1.batch([
  d1.prepare(`INSERT INTO personal_whatsapp_turns(id,tenant_slug,user_id,source,state,input_enc,created_at)
    VALUES('t1','alpha','u1','web','done',?,unixepoch()),('t2','alpha','u2','web','done',?,unixepoch())`)
    .bind(await encryptPII('one', {CONTACT_ENC_KEY: KEY}), await encryptPII('two', {CONTACT_ENC_KEY: KEY})),
]);
const api = await personalWhatsAppApi(
  new Request('https://example.test/api/client/whatsapp-personal', {method: 'GET'}),
  env({MIZAN_WHATSAPP_PERSONAL: 'paused'}), {id: 'u1', tenantSlug: 'alpha'});
assert.equal(api.status, 200);
const body = await api.json();
assert.equal(body.turns.length, 1, 'history leaked across members');
assert.equal(body.turns[0].id, 't1');

// A member of another tenant cannot start a link against this tenant's number.
const cross = await personalWhatsAppApi(
  new Request('https://example.test/api/client/whatsapp-personal', {method: 'POST',
    headers: {Origin: 'https://example.test', 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'start', page: PHONE})}),
  env({MIZAN_WHATSAPP_PERSONAL: 'enabled'}), {id: 'u3', tenantSlug: 'beta'});
assert.equal(cross.status, 409);
assert.equal(await count('personal_whatsapp_links'), 1);

// Pairing: a code sent from WhatsApp claims the pending link, and the owner confirms it.
const start = await personalWhatsAppApi(
  new Request('https://example.test/api/client/whatsapp-personal', {method: 'POST',
    headers: {Origin: 'https://example.test', 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'start', page: PHONE})}),
  env({MIZAN_WHATSAPP_PERSONAL: 'enabled'}), {id: 'u2', tenantSlug: 'alpha'});
assert.equal(start.status, 200);
const {command} = await start.json();
assert.match(command, /^\/link [a-f0-9]{32}$/);
assert.equal(delivered(await receiveMetaCustomerMessage(env({MIZAN_WHATSAPP_PERSONAL: 'enabled'}), 'whatsapp',
  {...incoming, eventId: 'wamid-5', sender: '201000000002', text: command, receivedAt: now()})), true);
assert.equal(db.prepare(`SELECT state FROM personal_whatsapp_links WHERE user_id='u2'`).get().state, 'claimed');
const confirm = await personalWhatsAppApi(
  new Request('https://example.test/api/client/whatsapp-personal', {method: 'POST',
    headers: {Origin: 'https://example.test', 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'confirm'})}),
  env({MIZAN_WHATSAPP_PERSONAL: 'enabled'}), {id: 'u2', tenantSlug: 'alpha'});
assert.equal(confirm.status, 200);
assert.equal(db.prepare(`SELECT state FROM personal_whatsapp_links WHERE user_id='u2'`).get().state, 'linked');

console.log('personal WhatsApp isolation: ok');
