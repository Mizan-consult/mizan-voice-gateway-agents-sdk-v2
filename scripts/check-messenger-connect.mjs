// Offline customer-channel integration verification. Run from the repository root with Node 22+.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { unstable_readConfig } from 'wrangler';

const { vars, keep_vars } = unstable_readConfig({ config: 'wrangler.toml' });
assert.equal(keep_vars, true);
assert.equal(vars.MIZAN_CUSTOMER_MESSAGING, 'enabled');
assert.equal(vars.MIZAN_CUSTOMER_MESSENGER, 'enabled');
assert.equal(vars.MIZAN_ACCOUNT_ORIGIN, 'https://www.mizanconsult.com');
assert.equal(vars.MIZAN_META_APP_ID, '2582418612262877');
assert.equal(vars.MIZAN_META_CHANNELS, 'messenger,whatsapp');
for (const name of ['META_APP_SECRET', 'META_VERIFY_TOKEN']) assert.equal(vars[name], undefined);

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/lib/customer-messaging/api.ts'; export * from './src/lib/customer-messaging/messages.ts'; export { messengerWebhook } from './src/lib/messenger.ts'; export { whatsappWebhook } from './src/lib/whatsapp.ts';",
    resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', write: false,
});
const temporary = mkdtempSync(join(tmpdir(), 'mizan-messaging-fixture-'));
const bundle = join(temporary, 'fixture.cjs');
writeFileSync(bundle, outputFiles[0].contents);
let handlers;
try { handlers = createRequire(import.meta.url)(bundle); }
finally { rmSync(temporary, { recursive: true, force: true }); }
const { customerMessagingApi, customerTelegramWebhook, recoverCustomerMessages,
  processCustomerMessage, receiveMetaCustomerMessage, messengerWebhook, whatsappWebhook } = handlers;
const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync('schema.sql', 'utf8'));
sql.exec("INSERT INTO tenants(id,slug,name,plan_tier) VALUES ('one','one','Fixture One','managed'),('two','two','Fixture Two','managed');");
sql.exec("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES ('alice','one','alice@fixture.invalid','fixture','clinic_admin'),('bob','two','bob@fixture.invalid','fixture','clinic_admin');");
sql.exec(readFileSync('migration-018.sql', 'utf8'));
sql.exec(readFileSync('migration-023.sql', 'utf8'));
sql.exec(readFileSync('migration-whatsapp.sql', 'utf8'));
const env = {
  ...vars,
  DB: { batch: statements => {
    sql.exec('BEGIN');
    try {
      const results = statements.map(statement => statement.execute());
      sql.exec('COMMIT');
      return results;
    } catch (error) { sql.exec('ROLLBACK'); throw error; }
  }, prepare(query) {
    const statement = sql.prepare(query);
    const bind = (...args) => ({
      execute: () => statement.columns().length ? { results: statement.all(...args) } : { meta: statement.run(...args) },
      all: () => ({ results: statement.all(...args) }),
      first: () => statement.get(...args), run: () => ({ meta: statement.run(...args) }),
    });
    return { ...bind(), bind };
  } },
  SESSION_SECRET: 'synthetic-fixture-session-secret-only',
  META_APP_SECRET: 'fixture-secret', META_VERIFY_TOKEN: 'fixture-verify', CONTACT_ENC_KEY: 'ab'.repeat(32),
};
const token = 'fixture-page-token-abcdefgh';
const assetId = '54321';
const url = new URL('/api/client/channels/messenger/connect', env.MIZAN_ACCOUNT_ORIGIN);
const stages = ['debug_token', 'page_identity', 'subscribed_apps'];
const paths = ['debug_token', 'me', assetId + '/subscribed_apps'].map(path => '/' + vars.META_GRAPH_VERSION + '/' + path);
const success = [{ data: { is_valid: true, app_id: env.MIZAN_META_APP_ID } }, { id: assetId, name: 'Fixture' }, { success: true }];
let fail, calls, logs;
let trace = 'FixtureTrace';
let semanticFailure;
globalThis.fetch = async (input, init) => {
  const index = calls++;
  const target = new URL(input);
  assert.equal(target.origin, 'https://graph.facebook.com');
  assert.equal(target.pathname, paths[index]);
  assert.equal(init.method ?? 'GET', index === 2 ? 'POST' : 'GET');
  assert.equal(init.headers.Authorization, 'Bearer ' + (index === 0 ? env.MIZAN_META_APP_ID + '|' + env.META_APP_SECRET : token));
  if (index === 0) assert.equal(target.searchParams.get('input_token'), token);
  if (index === 2) assert.deepEqual(JSON.parse(init.body), { subscribed_fields: ['messages'] });
  if (semanticFailure?.index === index) return Response.json(semanticFailure.body);
  if (index !== fail) return Response.json(success[index]);
  return Response.json({ error: { message: token + env.META_APP_SECRET, code: 190, error_subcode: 460, fbtrace_id: trace } }, { status: 401 });
};
console.warn = (...args) => logs.push(args);
const rows = () => sql.prepare('SELECT * FROM customer_channels').all();
function connect(id = 'alice', tenantSlug = 'one') {
  calls = 0;
  logs = [];
  const request = new Request(url, { method: 'POST', body: JSON.stringify({ assetId, token, consent: true, tenantSlug: 'two' }) });
  return customerMessagingApi(request, env, url, { id, tenantSlug });
}

const admin = { id: 'alice', tenantSlug: 'one' };
const listUrl = new URL('/api/client/channels', url);
async function enabledProviders(bindings) {
  const response = await customerMessagingApi(new Request(listUrl), bindings, listUrl, admin);
  const { channels } = await response.json();
  return channels.filter(channel => channel.enabled).map(channel => channel.provider);
}
const messengerOnly = { ...env, MIZAN_CUSTOMER_MESSAGING: undefined };
assert.deepEqual(await enabledProviders(env), ['telegram', 'messenger']);
assert.deepEqual(await enabledProviders(messengerOnly), ['messenger']);
for (const missing of ['MIZAN_ACCOUNT_ORIGIN', 'MIZAN_CUSTOMER_MESSENGER', 'MIZAN_META_CHANNELS',
  'MIZAN_META_APP_ID', 'META_GRAPH_VERSION', 'META_APP_SECRET', 'META_VERIFY_TOKEN']) {
  const bindings = { ...messengerOnly, [missing]: undefined };
  assert.deepEqual(await enabledProviders(bindings), []);
  calls = 0;
  await assert.rejects(customerMessagingApi(new Request(url, { method: 'POST', body: '{"consent":true}' }),
    bindings, url, admin), error => [409, 503].includes(error.status));
  assert.equal(calls, 0);
}
for (const provider of ['telegram', 'whatsapp']) {
  const disabledUrl = new URL('/api/client/channels/' + provider + '/connect', url);
  await assert.rejects(customerMessagingApi(new Request(disabledUrl, { method: 'POST', body: '{"consent":true}' }),
    messengerOnly, disabledUrl, admin), { status: 409 });
}
assert.deepEqual(rows(), []);

for (fail = 0; fail < stages.length; fail++) {
  await assert.rejects(connect(), error => error.status === 502 && !error.message.includes(token) && !error.message.includes(env.META_APP_SECRET));
  assert.equal(calls, fail + 1);
  assert.deepEqual(logs, [['messenger_connect_failed', { stage: stages[fail], reason: 'request_failed', status: 401, code: 190, error_subcode: 460, fbtrace_id: 'FixtureTrace' }]]);
  assert.deepEqual(rows().map(r => [r.tenant_slug, r.state, r.credential_enc]), fail === 2 ? [['one', 'attention', null]] : []);
}
fail = 0;
trace = token;
await assert.rejects(connect(), { status: 502 });
assert.deepEqual(logs, [['messenger_connect_failed', { stage: 'debug_token', reason: 'request_failed', status: 401, code: 190, error_subcode: 460 }]]);
fail = undefined;
for (const [index, body, reason, status] of [
  [0, { data: { is_valid: false, error: { code: 190, subcode: 463, message: token } } }, 'token_invalid_or_app_mismatch', 403],
  [0, { data: { is_valid: true, app_id: '99999' } }, 'token_invalid_or_app_mismatch', 403],
  [1, { id: '99999', name: 'Different Page' }, 'page_identity_mismatch', 403],
  [2, { success: false }, 'subscription_unconfirmed', 502],
]) {
  semanticFailure = { index, body };
  await assert.rejects(connect(), { status });
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1].stage, stages[index]);
  assert.equal(logs[0][1].reason, reason);
  assert.ok(!JSON.stringify(logs).includes(token));
  assert.ok(!JSON.stringify(logs).includes(env.META_APP_SECRET));
  assert.equal(calls, index + 1);
  assert.equal(rows().some(row => row.state === 'connected'), false);
}
semanticFailure = undefined;
assert.deepEqual(await (await connect()).json(), { connected: true, label: 'Fixture' });
assert.equal(calls, 3);
assert.deepEqual(logs, []);
const saved = rows();
assert.equal(saved[0].tenant_slug, 'one');
assert.equal(saved[0].state, 'connected');
assert.ok(saved[0].credential_enc && !saved[0].credential_enc.includes(token));
await assert.rejects(connect('alice', 'two'), { status: 403 });
assert.equal(calls, 0);
await assert.rejects(connect('bob', 'two'), { status: 409 });
assert.equal(calls, 2);
assert.deepEqual(rows(), saved);
console.log('Messenger connect fixtures passed');

// Connect before adding the Messenger setting, then exercise that exact Telegram row afterward.
const legacy = { ...env, MIZAN_CUSTOMER_MESSENGER: undefined, MIZAN_META_CHANNELS: '' };
const jobs = [];
const upgraded = { ...legacy, MIZAN_CUSTOMER_MESSENGER: vars.MIZAN_CUSTOMER_MESSENGER,
  MIZAN_META_CHANNELS: vars.MIZAN_META_CHANNELS, BACKGROUND_QUEUE: { send: job => jobs.push(job) } };
const botToken = '123456:fixture_abcdefghijklmnopqrstuvwxyz';
let callback, callbackSecret, sent = 0;
globalThis.fetch = async (input, init) => {
  const target = new URL(input);
  assert.equal(target.origin, 'https://api.telegram.org');
  const prefix = '/bot' + botToken + '/';
  assert.ok(target.pathname.startsWith(prefix));
  const method = target.pathname.slice(prefix.length);
  let result;
  if (method === 'getMe') result = { is_bot: true, id: 123456, username: 'FixtureBot' };
  else if (method === 'setWebhook') {
    const body = JSON.parse(init.body);
    callback = body.url;
    callbackSecret = body.secret_token;
    result = true;
  } else if (method === 'getWebhookInfo') result = { url: callback };
  else {
    assert.equal(method, 'sendMessage');
    assert.deepEqual(JSON.parse(init.body), { chat_id: '765432', text: 'fixture reply' });
    sent++;
    result = { message_id: 125 };
  }
  return Response.json({ ok: true, result });
};
const botUrl = new URL('/api/client/channels/telegram/connect', url);
assert.deepEqual(await enabledProviders(legacy), ['telegram']);
const linked = await customerMessagingApi(new Request(botUrl, { method: 'POST',
  body: JSON.stringify({ consent: true, token: botToken }) }), legacy, botUrl, admin);
assert.equal((await linked.json()).connected, true);
const bot = rows().find(row => row.provider === 'telegram');
assert.deepEqual(await enabledProviders(upgraded), ['telegram', 'messenger']);
const notification = new Request(callback, { method: 'POST', headers: {
  'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': callbackSecret,
}, body: JSON.stringify({ update_id: 124, message: { chat: { type: 'private', id: 765432 },
  from: { is_bot: false }, date: Math.floor(Date.now() / 1000), text: 'fixture inbound' } }) });
const accepted = await customerTelegramWebhook(notification, upgraded, bot.id);
assert.equal(accepted.status, 200);
assert.equal(jobs.length, 1);
assert.equal(jobs[0].tenantSlug, 'one');
const inbox = new URL('/api/client/inbox', url);
const inboxResponse = await customerMessagingApi(new Request(inbox), upgraded, inbox, admin);
const [message] = (await inboxResponse.json()).messages;
assert.equal(message.text, 'fixture inbound');
assert.equal(message.channel, 'telegram');
assert.equal(message.id, jobs[0].messageId);
const recovered = [];
const queue = { sendBatch: batch => recovered.push(...batch.map(entry => entry.body)) };
await processCustomerMessage(messengerOnly, jobs[0]);
await recoverCustomerMessages({ ...messengerOnly, BACKGROUND_QUEUE: queue });
assert.deepEqual(recovered, []);
await recoverCustomerMessages({ ...upgraded, BACKGROUND_QUEUE: queue });
assert.deepEqual(recovered, jobs);
sql.prepare("UPDATE customer_messages SET state='review' WHERE id=? AND state='queued'").run(message.id);
const replyUrl = new URL('/api/client/inbox/' + message.id, url);
const replied = await customerMessagingApi(new Request(replyUrl, { method: 'POST',
  body: JSON.stringify({ action: 'reply', text: 'fixture reply' }) }), upgraded, replyUrl, admin);
assert.deepEqual(await replied.json(), { state: 'accepted' });
assert.equal(sent, 1);
const status = await customerMessagingApi(new Request(listUrl), upgraded, listUrl, admin);
const telegram = (await status.json()).channels.find(channel => channel.provider === 'telegram');
assert.deepEqual(telegram, { provider: 'telegram', enabled: true, state: 'connected', label: '@FixtureBot', tested: true });
assert.deepEqual(rows().find(row => row.provider === 'telegram'), bot);
console.log('Existing Telegram channel received, replied and retained status');

// Exercise Meta HMAC authentication, dispatch, model generation and provider receipts.
// The mocked transport throws for any unexpected destination; no external fetch is allowed.
function signedMeta(path, payload, valid = true) {
  const raw = JSON.stringify(payload);
  const signature = createHmac('sha256', valid ? env.META_APP_SECRET : 'invalid-fixture-key').update(raw).digest('hex');
  return new Request(new URL(path, url), { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + signature }, body: raw });
}
const messengerPath = '/webhooks/meta/messenger';
function pageEvent(mid, sender = '765433') {
  return { object: 'page', entry: [{ id: assetId, messaging: [{ sender: { id: sender },
    recipient: { id: assetId }, timestamp: Date.now(), message: { mid, text: 'fixture question' } }] }] };
}
const dispatch = bindings => incoming => receiveMetaCustomerMessage(bindings, 'messenger', incoming);
const modelEnv = { ...upgraded, VOICE_LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'fixture-model-key',
  OPENROUTER_BASE_URL: 'https://model.fixture.invalid/v1', OPENROUTER_MODEL: 'fixture-model' };
sql.prepare("INSERT INTO tenant_knowledge(id,tenant_slug,category,faq_text) VALUES (?,?,?,?)")
  .run('faq-one', 'one', 'hours', 'Fixture hours: 9 to 5');
let modelCalls = 0, messengerSends = 0;
const telegramFetch = globalThis.fetch;
let rejectMessenger = false;
let ambiguousSend = false;
globalThis.fetch = async (input, init) => {
  const target = new URL(input);
  if (target.origin === 'https://api.telegram.org') return telegramFetch(input, init);
  if (target.origin === 'https://model.fixture.invalid') {
    modelCalls++;
    assert.equal(target.pathname, '/v1/chat/completions');
    const body = JSON.parse(init.body);
    assert.ok(JSON.stringify(body.messages).includes('Fixture hours: 9 to 5'));
    return Response.json({ id: 'fixture-model-response', object: 'chat.completion',
      created: 1, model: 'fixture-model', choices: [{ index: 0, finish_reason: 'stop',
        message: { role: 'assistant', content: 'Fixture answer from knowledge' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  }
  assert.equal(target.origin, 'https://graph.facebook.com');
  if (target.pathname.endsWith('/debug_token') && rejectMessenger) {
    return Response.json({ error: { code: 190, message: token } }, { status: 401 });
  }
  assert.equal(target.pathname, '/' + env.META_GRAPH_VERSION + '/' + assetId + '/messages');
  assert.equal(init.headers.Authorization, 'Bearer ' + token);
  const body = JSON.parse(init.body);
  assert.deepEqual(body.recipient, { id: '765433' });
  assert.equal(body.messaging_type, 'RESPONSE');
  assert.ok(body.message.text);
  messengerSends++;
  if (ambiguousSend) throw new Error('fixture send response lost');
  return Response.json({ message_id: 'fixture-meta-receipt-' + messengerSends });
};
const challengeUrl = new URL(messengerPath + '?hub.mode=subscribe&hub.verify_token=fixture-verify&hub.challenge=fixture-challenge', url);
assert.equal(await (await messengerWebhook(new Request(challengeUrl), modelEnv, undefined, dispatch(modelEnv), false)).text(), 'fixture-challenge');
assert.equal((await messengerWebhook(signedMeta(messengerPath, pageEvent('invalid'), false), modelEnv, undefined, dispatch(modelEnv), false)).status, 403);
const event = pageEvent('fixture-mid');
for (let repeat = 0; repeat < 2; repeat++) {
  assert.equal((await messengerWebhook(signedMeta(messengerPath, event), modelEnv, undefined, dispatch(modelEnv), false)).status, 200);
}
const metaJob = jobs.at(-1);
assert.equal(metaJob.tenantSlug, 'one');
assert.equal(jobs.length, 2);
const two = { id: 'bob', tenantSlug: 'two' };
assert.deepEqual(await (await customerMessagingApi(new Request(inbox), modelEnv, inbox, two)).json(), { messages: [] });
const metaReplyUrl = new URL('/api/client/inbox/' + metaJob.messageId, url);
await assert.rejects(customerMessagingApi(new Request(metaReplyUrl, { method: 'POST',
  body: JSON.stringify({ action: 'reply', text: 'fixture' }) }), modelEnv, metaReplyUrl, two), { status: 404 });
await processCustomerMessage({ ...modelEnv, MIZAN_CUSTOMER_MESSENGER: 'disabled' }, metaJob);
assert.equal(modelCalls, 0);
assert.equal(sql.prepare('SELECT state FROM customer_messages WHERE id=?').get(metaJob.messageId).state, 'queued');
await processCustomerMessage(modelEnv, { ...metaJob, tenantSlug: 'two' });
assert.equal(modelCalls, 0);
await Promise.all([processCustomerMessage(modelEnv, metaJob), processCustomerMessage(modelEnv, metaJob)]);
assert.equal(modelCalls, 1);
assert.equal(messengerSends, 1);
assert.deepEqual({ ...sql.prepare('SELECT state,receipt_id FROM customer_messages WHERE id=?').get(metaJob.messageId) },
  { state: 'accepted', receipt_id: 'fixture-meta-receipt-1' });
const after = (await (await customerMessagingApi(new Request(listUrl), modelEnv, listUrl, admin)).json()).channels;
assert.ok(after.find(c => c.provider === 'messenger').tested);
assert.ok(after.find(c => c.provider === 'telegram').tested);

// A rejected Messenger relink leaves the existing Telegram row and its delivery path intact.
rejectMessenger = true;
await assert.rejects(connect(), { status: 502 });
assert.deepEqual(rows().find(row => row.provider === 'telegram'), bot);
assert.deepEqual(await enabledProviders({ ...modelEnv, META_VERIFY_TOKEN: undefined }), ['telegram']);
assert.deepEqual(await enabledProviders({ ...modelEnv, META_APP_SECRET: undefined }), ['telegram']);
assert.deepEqual(await enabledProviders({ ...modelEnv, MIZAN_CUSTOMER_MESSENGER: 'disabled' }), ['telegram']);
assert.deepEqual(await enabledProviders({ ...modelEnv, MIZAN_CUSTOMER_MESSENGER: undefined }), ['telegram', 'messenger']);
const nextTelegram = new Request(callback, { method: 'POST', headers: {
  'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': callbackSecret,
}, body: JSON.stringify({ update_id: 126, message: { chat: { type: 'private', id: 765432 },
  from: { is_bot: false }, date: Math.floor(Date.now() / 1000), text: 'fixture during Meta failure' } }) });
const withoutMeta = { ...modelEnv, META_APP_SECRET: undefined };
assert.equal((await customerTelegramWebhook(nextTelegram, withoutMeta, bot.id)).status, 200);
const telegramJob = jobs.at(-1);
sql.prepare("UPDATE customer_messages SET state='review' WHERE id=?").run(telegramJob.messageId);
const duringFailure = new URL('/api/client/inbox/' + telegramJob.messageId, url);
assert.deepEqual(await (await customerMessagingApi(new Request(duringFailure, { method: 'POST',
  body: JSON.stringify({ action: 'reply', text: 'fixture reply' }) }), withoutMeta, duringFailure, admin)).json(),
  { state: 'accepted' });
assert.equal(sent, 2);
ambiguousSend = true;
await messengerWebhook(signedMeta(messengerPath, pageEvent('ambiguous-mid')), modelEnv, undefined, dispatch(modelEnv), false);
const uncertain = jobs.at(-1);
await processCustomerMessage(modelEnv, uncertain);
assert.deepEqual({ ...sql.prepare('SELECT state,receipt_id FROM customer_messages WHERE id=?').get(uncertain.messageId) },
  { state: 'uncertain', receipt_id: null });
assert.equal(sql.prepare('SELECT t.manual FROM customer_threads t JOIN customer_messages m ON m.thread_id=t.id WHERE m.id=?').get(uncertain.messageId).manual, 1);
await processCustomerMessage(modelEnv, uncertain);
assert.equal(messengerSends, 2);
console.log('Signed Messenger ingress, scoped model response, receipts, dedupe and Telegram continuity passed');

// Use the real #118 five-statement transaction with mixed providers and all recovery states.
const metaChannel = rows().find(row => row.provider === 'messenger');
const cases = [
  ['queued', true, 'review'], ['drafting', true, 'review'],
  ['drafting', false, 'queued'], ['sending', false, 'uncertain'], ['queued', false, 'queued'],
];
const recoveryRows = [];
for (const channel of [bot, metaChannel]) {
  for (const [state, expired, expected] of cases) {
    const threadId = crypto.randomUUID(), messageId = crypto.randomUUID();
    sql.prepare('INSERT INTO customer_threads(id,tenant_slug,channel_id) VALUES (?,?,?)').run(threadId, 'one', channel.id);
    sql.prepare(`INSERT INTO customer_messages(id,tenant_slug,channel_id,channel_revision,thread_id,event_id,body_enc,
      received_at,state,work_id,updated_at) VALUES (?,?,?,?,?,?,?,unixepoch()-?,?,?,unixepoch()-180)`)
      .run(messageId, 'one', channel.id, channel.revision, threadId, messageId, 'fixture-not-read',
        expired ? 90000 : 60, state, 'fixture-attempt');
    recoveryRows.push({ provider: channel.provider, threadId, messageId, state, expected, expired });
  }
}
recovered.length = 0;
await recoverCustomerMessages({ ...messengerOnly, BACKGROUND_QUEUE: queue });
function assertRecovery(providers) {
  for (const row of recoveryRows) {
    const enabled = providers.includes(row.provider);
    assert.equal(sql.prepare('SELECT state FROM customer_messages WHERE id=?').get(row.messageId).state, enabled ? row.expected : row.state);
    assert.equal(sql.prepare('SELECT manual FROM customer_threads WHERE id=?').get(row.threadId).manual,
      enabled && (row.expired || row.state === 'sending') ? 1 : 0);
  }
  const expectedJobs = recoveryRows.filter(row => providers.includes(row.provider) && row.expected === 'queued');
  assert.deepEqual(new Set(recovered.map(job => job.messageId)), new Set(expectedJobs.map(row => row.messageId)));
}
assertRecovery(['messenger']);
recovered.length = 0;
await recoverCustomerMessages({ ...upgraded, BACKGROUND_QUEUE: queue });
assertRecovery(['telegram', 'messenger']);
for (const row of recoveryRows.filter(row => row.expected === 'uncertain')) {
  await processCustomerMessage(modelEnv, { type: 'customer_message', tenantSlug: 'one', messageId: row.messageId });
}
assert.equal(messengerSends, 2);
assert.equal(sent, 2);

// The WhatsApp global switch, allowlist and separate verify binding retain their existing meaning.
const whatsappEnv = { ...env, MIZAN_META_CHANNELS: 'messenger,whatsapp', WHATSAPP_VERIFY_TOKEN: 'fixture-wa-verify' };
assert.deepEqual(await enabledProviders(whatsappEnv), ['telegram', 'messenger', 'whatsapp']);
assert.deepEqual(await enabledProviders({ ...whatsappEnv, MIZAN_CUSTOMER_MESSENGER: 'disabled' }), ['telegram', 'whatsapp']);
assert.deepEqual(await enabledProviders({ ...whatsappEnv, MIZAN_CUSTOMER_MESSAGING: undefined }), ['messenger']);
const whatsappPath = '/webhooks/meta/whatsapp';
const whatsappEvent = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
  metadata: { phone_number_id: whatsappEnv.WHATSAPP_PHONE_ID },
  messages: [{ id: 'wa-mid', from: '765434', type: 'text', timestamp: String(Math.floor(Date.now() / 1000)),
    text: { body: 'fixture WhatsApp' } }] } }] }] };
const legacyWa = { ...whatsappEnv, WHATSAPP_TENANT: 'one' };
assert.equal((await whatsappWebhook(signedMeta(whatsappPath, whatsappEvent), legacyWa)).status, 200);
assert.equal(sql.prepare('SELECT tenant_slug FROM whatsapp_inbox WHERE mid=?').get('wa-mid').tenant_slug, 'one');
assert.equal((await whatsappWebhook(signedMeta(whatsappPath, whatsappEvent, false), legacyWa)).status, 403);
assert.ok(sql.prepare("SELECT name FROM sqlite_master WHERE name='voice_background_outbox'").get());
console.log('Five-step scoped recovery, uncertain-send protection, migration 023 and legacy WhatsApp passed');

// Exercise the actual Worker router, including the primary bot route, with the built bundle.
// No external network service or live account is involved in these requests.
const workerDir = mkdtempSync(join(tmpdir(), 'mizan-messaging-worker-'));
let mf;
try {
  const built = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js',
    'deploy', '--dry-run', '--config', 'wrangler.toml', '--outdir', workerDir],
    { encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  assert.equal(built.status, 0, 'Wrangler dry-run bundle failed');
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, modulesRoot: workerDir, scriptPath: join(workerDir, 'index.js'),
    compatibilityDate: '2026-11-08',
    // Local workerd does not recognize the production-only fetch_redirect_error flag.
    compatibilityFlags: ['nodejs_compat'],
    bindings: { ...vars, TELEGRAM_WEBHOOK_SECRET: 'fixture-primary', META_APP_SECRET: 'fixture-secret',
      META_VERIFY_TOKEN: 'fixture-verify', WHATSAPP_VERIFY_TOKEN: 'fixture-wa-verify' },
  }));
  const primary = new URL('/webhooks/telegram', url);
  assert.equal((await mf.dispatchFetch(primary)).status, 405);
  assert.equal((await mf.dispatchFetch(primary, { method: 'POST', body: '{}' })).status, 401);
  const emptyUpdate = await mf.dispatchFetch(primary, { method: 'POST', body: '{}',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': 'fixture-primary' } });
  assert.equal(emptyUpdate.status, 200);
  assert.equal(await emptyUpdate.text(), 'ok');
  assert.equal((await mf.dispatchFetch(new URL('/webhooks/customer/telegram/' + bot.id, url))).status, 405);
  assert.equal(await (await mf.dispatchFetch(challengeUrl)).text(), 'fixture-challenge');
  const waChallenge = new URL(whatsappPath + '?hub.mode=subscribe&hub.verify_token=fixture-wa-verify&hub.challenge=fixture-wa', url);
  assert.equal(await (await mf.dispatchFetch(waChallenge)).text(), 'fixture-wa');
  console.log('Built Worker routes for both Telegram paths, Messenger and legacy WhatsApp passed');
} finally {
  await mf?.dispose();
  rmSync(workerDir, { recursive: true, force: true });
}
