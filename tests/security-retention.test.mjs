// Focused regression: stored conversation content is deleted after the
// configurable retention window, without touching rows that still need a
// human decision or anything inside the window.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule, now} from './security-helpers.mjs';

const {cleanupMessageRetention, messageRetentionDays, DEFAULT_MESSAGE_RETENTION_DAYS} = await bundleModule('src/lib/retention.ts');
const {ensureChatSchema} = await bundleModule('src/lib/support.ts');
const {d1} = memoryDb(['migration-messenger.sql']);
await ensureChatSchema(d1);
const env = {DB: d1};
const days = 30;
const old = now() - days * 86400 - 60, fresh = now() - 60;

assert.equal(messageRetentionDays(env), DEFAULT_MESSAGE_RETENTION_DAYS);
assert.equal(messageRetentionDays({MESSAGE_RETENTION_DAYS: '30'}), 30);
assert.equal(messageRetentionDays({MESSAGE_RETENTION_DAYS: '0'}), DEFAULT_MESSAGE_RETENTION_DAYS);
assert.equal(messageRetentionDays({MESSAGE_RETENTION_DAYS: 'nope'}), DEFAULT_MESSAGE_RETENTION_DAYS);
assert.equal(messageRetentionDays({MESSAGE_RETENTION_DAYS: '999999'}), 3650);

d1.prepare(`INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active')`).bind().run();
await d1.batch([
  d1.prepare(`INSERT INTO voice_chat_messages(tenant_slug,conversation_id,channel,sender,role,body,created_at)
    VALUES('alpha','c','dashboard','u','tenant','old',?),('alpha','c','dashboard','u','tenant','new',?)`).bind(old, fresh),
  d1.prepare(`INSERT INTO messenger_inbox(tenant_slug,page_id,mid,received_ms,message_enc)
    VALUES('alpha','p','old',?,'x'),('alpha','p','new',?,'x')`).bind(old * 1000, fresh * 1000),
  d1.prepare(`INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,revision,state)
    VALUES('ch','alpha','telegram','1','T','r','connected')`),
  d1.prepare(`INSERT INTO customer_threads(id,tenant_slug,channel_id) VALUES('th','alpha','ch')`),
  d1.prepare(`INSERT INTO customer_messages(id,tenant_slug,channel_id,channel_revision,thread_id,event_id,body_enc,received_at,state)
    VALUES('done-old','alpha','ch','r','th','e1','x',?,'accepted'),
          ('done-new','alpha','ch','r','th','e2','x',?,'accepted'),
          ('review-old','alpha','ch','r','th','e3','x',?,'review')`).bind(old, fresh, old),
]);
const result = await cleanupMessageRetention({DB: d1, MESSAGE_RETENTION_DAYS: String(days)});
assert.equal(result.days, days);
const remaining = async (table, column) => (await d1.prepare(`SELECT ${column} AS value FROM ${table} ORDER BY ${column}`).bind().all()).results.map(row => row.value);
assert.deepEqual(await remaining('voice_chat_messages', 'body'), ['new']);
assert.deepEqual(await remaining('messenger_inbox', 'mid'), ['new']);
assert.deepEqual(await remaining('customer_messages', 'state'), ['accepted', 'review']);

// Optional tables missing from an older deployment do not abort the rest.
const {d1: bare} = memoryDb();
const partial = await cleanupMessageRetention({DB: bare});
assert.equal(partial.days, DEFAULT_MESSAGE_RETENTION_DAYS);

console.log('message retention: ok');

// Identifiers in chat history are keyed pseudonyms, not raw PSIDs, and history
// from before the change is still readable for the same person.
const {messengerPeerKey} = await bundleModule('src/lib/messenger.ts');
const {channelHistory} = await bundleModule('src/lib/channel-chat.ts');
const secret = 'test-session-secret-at-least-32-chars!!';
const peer = await messengerPeerKey({SESSION_SECRET: secret}, '123456789', '555000111');
assert.match(peer, /^peer:[A-Za-z0-9_-]{40,}$/u);
assert.ok(!peer.includes('555000111'));
assert.equal(peer, await messengerPeerKey({SESSION_SECRET: secret}, '123456789', '555000111'));
assert.notEqual(peer, await messengerPeerKey({SESSION_SECRET: secret}, '123456789', '555000112'));
assert.notEqual(peer, await messengerPeerKey({SESSION_SECRET: secret}, '987654321', '555000111'));

const legacy = JSON.stringify(['123456789', '555000111']);
await d1.batch([
  d1.prepare(`INSERT INTO voice_chat_messages(tenant_slug,conversation_id,channel,sender,role,body)
    VALUES('alpha',?,'messenger','legacy','tenant','older'),('alpha',?,'messenger',?,'tenant','newer')`)
    .bind(JSON.stringify(['public', 'messenger', legacy]), JSON.stringify(['public', 'messenger', peer]), peer),
]);
const history = await channelHistory(d1, 'alpha', 'messenger', peer, legacy);
assert.deepEqual(history.map(item => item.body), ['older', 'newer']);

console.log('pseudonymous identifiers: ok');
