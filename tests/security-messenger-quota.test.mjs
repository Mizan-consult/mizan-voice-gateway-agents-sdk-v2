// Focused regression: the legacy Page auto-reply is tenant-authorized and
// bounded by daily quotas before any model call.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const {autoReplyAllowed} = await bundleModule('src/lib/messenger.ts');
const {ensureChatSchema} = await bundleModule('src/lib/support.ts');
const {d1} = memoryDb();
await ensureChatSchema(d1);
d1.prepare(`INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active'),('paused','Paused','suspended')`).bind().run();

const env = {DB: d1, CONTACT_ENC_KEY: 'a'.repeat(64)};
const conversation = JSON.stringify(['123456789', '555']);
const record = (slug, conv, role, n = 1, age = 0) => Promise.all(Array.from({length: n}, (_, i) =>
  d1.prepare(`INSERT INTO voice_chat_messages(tenant_slug,conversation_id,channel,sender,role,body,created_at)
    VALUES(?,?,'messenger','peer',?,'reply',unixepoch()-?)`).bind(slug, conv, role, age).run()));

assert.deepEqual(await autoReplyAllowed(env, 'alpha', conversation), {ok: true});
assert.deepEqual(await autoReplyAllowed(env, 'paused', conversation), {ok: false, reason: 'tenant_unavailable'});

// Per-conversation quota.
await record('alpha', conversation, 'mizan', 20);
assert.deepEqual(await autoReplyAllowed(env, 'alpha', conversation), {ok: false, reason: 'conversation_quota'});
assert.deepEqual(await autoReplyAllowed(env, 'alpha', JSON.stringify(['123456789', '777'])), {ok: true});

// Old replies and customer messages do not count against the quota.
await record('alpha', JSON.stringify(['123456789', '888']), 'mizan', 5, 90000);
await record('alpha', JSON.stringify(['123456789', '888']), 'tenant', 50);
assert.deepEqual(await autoReplyAllowed(env, 'alpha', JSON.stringify(['123456789', '888'])), {ok: true});

// Per-tenant quota (configurable), across conversations.
assert.deepEqual(await autoReplyAllowed({...env, MESSENGER_TENANT_DAILY_LIMIT: '20'}, 'alpha', JSON.stringify(['123456789', '999'])),
  {ok: false, reason: 'tenant_quota'});
assert.deepEqual(await autoReplyAllowed({...env, MESSENGER_TENANT_DAILY_LIMIT: '21'}, 'alpha', JSON.stringify(['123456789', '999'])),
  {ok: true});

// A missing quota table fails closed instead of allowing unbounded model use.
// migration-029 now creates it on fresh installs, so simulate a database that
// has not applied it yet.
const {db: bareDb, d1: bare} = memoryDb();
bareDb.exec('DROP TABLE voice_chat_messages');
bare.prepare(`INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active')`).bind().run();
assert.deepEqual(await autoReplyAllowed({DB: bare, CONTACT_ENC_KEY: 'a'.repeat(64)}, 'alpha', conversation)
  .catch(() => ({ok: false, reason: 'check_unavailable'})), {ok: false, reason: 'check_unavailable'});

console.log('messenger quotas: ok');
