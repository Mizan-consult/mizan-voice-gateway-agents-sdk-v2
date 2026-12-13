// Focused regression: personal Telegram traffic must never fall into the
// company inbox, and personal conversations stay scoped to their owner.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule, privateKey, now} from './security-helpers.mjs';

const {db, d1} = memoryDb(['migration-telegram-personal.sql']);
const {receiveMetaCustomerMessage} = await bundleModule('src/lib/customer-messaging/messages.ts');
const {personalTelegramApi} = await bundleModule('src/lib/telegram-personal.ts');
const {encryptPII} = await bundleModule('src/lib/crypto.ts');

const SECRET = 'test-session-secret-at-least-32-chars!!';
const KEY = 'a'.repeat(64);
const BOT = '1234567890';
const SENDER = '987654321';
const env = (extra = {}) => ({
  DB: d1, SESSION_SECRET: SECRET, CONTACT_ENC_KEY: KEY,
  BACKGROUND_QUEUE: {send: async () => {}},
  MIZAN_CUSTOMER_MESSAGING: 'enabled', MIZAN_META_CHANNELS: 'telegram',
  MIZAN_META_APP_ID: '1234567890', META_APP_SECRET: 'app-secret', META_GRAPH_VERSION: 'v23.0',
  ...extra,
});

d1.prepare(`INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active'),('beta','Beta','active')`).bind().run();
await d1.batch([
  d1.prepare(`INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
    ('u1','alpha','one@example.test','x','clinic_admin'),('u2','alpha','two@example.test','x','clinic_admin'),('u3','beta','three@example.test','x','clinic_admin')`),
  d1.prepare(`INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,credential_enc,revision,state)
    VALUES('ch1','alpha','telegram',?,'@biz_bot','cred','r1','connected')`).bind(BOT),
  d1.prepare(`INSERT INTO personal_telegram_links(id,tenant_slug,user_id,channel_id,channel_revision,bot_id,sender_key,state,expires_at)
    VALUES('l1','alpha','u1','ch1','r1',?,?,'linked',?)`)
    .bind(BOT, await privateKey(SECRET, JSON.stringify(['personal-telegram-peer', 'v1', BOT, SENDER])), now() + 600),
]);
const incoming = {assetId: BOT, eventId: 'tg-1', sender: SENDER, text: 'رسالة خاصة', receivedAt: now()};
const delivered = value => value === true || value === 'accepted' || value === 'duplicate' || value === 'rejected';
const count = table => d1.prepare(`SELECT COUNT(*) AS n FROM ${table}`).bind().first().then(row => row.n);

// Missing personal configuration: the linked sender's message must not reach the company inbox.
assert.equal(delivered(await receiveMetaCustomerMessage(env(), 'telegram', incoming)), true);
assert.equal(await count('customer_messages'), 0, 'personal message leaked into company inbox');
assert.equal(await count('personal_telegram_turns'), 0);

// Paused personal routing also fails closed (no company storage, no personal storage).
assert.equal(delivered(await receiveMetaCustomerMessage(env({MIZAN_TELEGRAM_PERSONAL: 'paused'}), 'telegram',
  {...incoming, eventId: 'tg-2'})), true);
assert.equal(await count('customer_messages'), 0);
assert.equal(await count('personal_telegram_turns'), 0);

// A sender with no personal binding keeps using the normal company inbox.
assert.equal(delivered(await receiveMetaCustomerMessage(env(), 'telegram',
  {...incoming, eventId: 'tg-3', sender: '987654399'})), true);
assert.equal(await count('customer_messages'), 1);

// The same bot receiving from another business never reuses this binding.
d1.prepare(`INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,credential_enc,revision,state)
  VALUES('ch2','beta','telegram','0987654321','@other_bot','cred2','r2','connected')`).bind().run();
assert.equal(delivered(await receiveMetaCustomerMessage(env(), 'telegram',
  {...incoming, assetId: '0987654321', eventId: 'tg-4'})), true);
assert.equal(await count('customer_messages'), 2);

// Personal history is scoped to the member's own tenant and user.
await d1.batch([
  d1.prepare(`INSERT INTO personal_telegram_turns(id,tenant_slug,user_id,source,state,input_enc,created_at)
    VALUES('t1','alpha','u1','web','done',?,unixepoch()),('t2','alpha','u2','web','done',?,unixepoch())`)
    .bind(await encryptPII('one', {CONTACT_ENC_KEY: KEY}), await encryptPII('two', {CONTACT_ENC_KEY: KEY})),
]);
const api = await personalTelegramApi(
  new Request('https://example.test/api/client/telegram-personal', {method: 'GET'}),
  env({MIZAN_TELEGRAM_PERSONAL: 'paused'}), {id: 'u1', tenantSlug: 'alpha'});
assert.equal(api.status, 200);
const body = await api.json();
assert.equal(body.turns.length, 1, 'history leaked across members');
assert.equal(body.turns[0].id, 't1');

// A member of another tenant cannot start a link against this tenant's bot.
const cross = await personalTelegramApi(
  new Request('https://example.test/api/client/telegram-personal', {method: 'POST',
    headers: {Origin: 'https://example.test', 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'start', page: BOT})}),
  env({MIZAN_TELEGRAM_PERSONAL: 'enabled'}), {id: 'u3', tenantSlug: 'beta'});
assert.equal(cross.status, 409);
assert.equal(await count('personal_telegram_links'), 1);

// Pairing: a code sent from Telegram claims the pending link, and the owner confirms it.
const start = await personalTelegramApi(
  new Request('https://example.test/api/client/telegram-personal', {method: 'POST',
    headers: {Origin: 'https://example.test', 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'start', page: BOT})}),
  env({MIZAN_TELEGRAM_PERSONAL: 'enabled'}), {id: 'u2', tenantSlug: 'alpha'});
assert.equal(start.status, 200);
const {command} = await start.json();
assert.match(command, /^\/link [a-f0-9]{32}$/);
assert.equal(delivered(await receiveMetaCustomerMessage(env({MIZAN_TELEGRAM_PERSONAL: 'enabled'}), 'telegram',
  {...incoming, eventId: 'tg-5', sender: '987654302', text: command, receivedAt: now()})), true);
assert.equal(db.prepare(`SELECT state FROM personal_telegram_links WHERE user_id='u2'`).get().state, 'claimed');
const confirm = await personalTelegramApi(
  new Request('https://example.test/api/client/telegram-personal', {method: 'POST',
    headers: {Origin: 'https://example.test', 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'confirm'})}),
  env({MIZAN_TELEGRAM_PERSONAL: 'enabled'}), {id: 'u2', tenantSlug: 'alpha'});
assert.equal(confirm.status, 200);
assert.equal(db.prepare(`SELECT state FROM personal_telegram_links WHERE user_id='u2'`).get().state, 'linked');

console.log('personal Telegram isolation: ok');
