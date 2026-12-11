// Node 22+; SQLite executes the production queries. No network, secrets or deployment.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import path from 'node:path';
import ts from 'typescript';

let replies = [], requests = [], prompts = [];
const fixture = {
  ai: { generateText: async options => {
    prompts.push(options.messages);
    return {text: 'رد ميزان التجريبي'};
  }},
  'src/lib/llm-model.ts': {createLlmModel: () => ({})},
  'src/lib/channel-chat.ts': { ensureChannelSchema() { throw Error('Unexpected legacy flow'); } },
  'src/lib/billing.ts': {}, 'src/lib/browser-node.ts': {}, 'src/lib/tenant.ts': {},
};
const calls = new Map();
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  assert.match(String(url), /^https:\/\/graph\.facebook\.com\//u);
  requests.push(JSON.parse(options.body));
  return Response.json(replies.shift() ?? {message_id:'fixture-receipt'});
};
// Transpile only the relevant modules; dependencies outside this path are not executed.
function load(file) {
  if (Object.hasOwn(fixture,file)) return fixture[file];
  if (calls.has(file)) return calls.get(file).exports;
  const module = {exports:{}};
  calls.set(file,module);
  const {outputText,diagnostics} = ts.transpileModule(readFileSync(file,'utf8'),{
    fileName:file,reportDiagnostics:true,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
  });
  assert.equal(diagnostics.length,0,file);
  vm.runInThisContext('(function(require,module,exports){'+outputText+'\n})',{filename:file})(
    id=>load(id.startsWith('.')?path.posix.normalize(path.posix.join(path.posix.dirname(file),id))+'.ts':id),
    module,module.exports);
  return module.exports;
}
const {personalMessengerApi,recoverPersonalMessenger} = load('src/lib/messenger-personal.ts');
const {receiveMetaCustomerMessage,processCustomerMessage} = load('src/lib/customer-messaging/messages.ts');
const {messengerWebhook} = load('src/lib/messenger.ts');
const {encryptPII} = load('src/lib/crypto.ts');
const db = new DatabaseSync(':memory:');
db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE tenants(slug TEXT PRIMARY KEY,status TEXT NOT NULL,plan_tier TEXT NOT NULL);
CREATE TABLE portal_users(id TEXT PRIMARY KEY,tenant_slug TEXT NOT NULL,role TEXT NOT NULL);
CREATE TABLE tenant_subscriptions(tenant_slug TEXT,paid_until INTEGER);
CREATE TABLE customer_channels(id TEXT PRIMARY KEY,tenant_slug TEXT,provider TEXT,external_id TEXT,state TEXT,
  revision TEXT,credential_enc TEXT,label TEXT);
INSERT INTO tenants VALUES('a','active','managed'),('b','active','managed'),('c','active','self_serve');
INSERT INTO portal_users VALUES('alice','a','clinic_admin'),('other','a','employee'),('bob','b','super_admin'),('carol','c','clinic_admin');
`);
db.exec(readFileSync('migration-messenger-personal.sql','utf8'));
db.exec(readFileSync('migration-messenger-personal.sql','utf8'));
const d1 = {
  prepare(sql) {
    let args = [];
    const stmt = db.prepare(sql);
    return { bind(...a) {args=a;return this;}, async first() {return stmt.get(...args) ?? null;},
      async all() {return {results:stmt.all(...args)};}, async run() {return {meta:{changes:Number(stmt.run(...args).changes)}};} };
  },
  async batch(statements) { return Promise.all(statements.map(s=>s.run())); },
};
const jobQueue = [];
const env = {
  DB:d1, MIZAN_MESSENGER_PERSONAL:'enabled', MIZAN_CUSTOMER_MESSENGER:'enabled',MIZAN_META_CHANNELS:'messenger',
  META_VERIFY_TOKEN:'fixture-verify', META_APP_SECRET:'fixture-not-a-real-secret', MIZAN_META_APP_ID:'12345',
  META_GRAPH_VERSION:'v27.0', CONTACT_ENC_KEY:'1'.repeat(64),SESSION_SECRET:'fixture-not-a-real-session-secret',
  BACKGROUND_QUEUE:{send: async job=>jobQueue.push(job)},
};
const credentials = await encryptPII(JSON.stringify({token:'fixture-send-token'}),env);
db.prepare("INSERT INTO customer_channels VALUES('page-a','a','messenger','12345','connected','r1',?,'صفحة أ')").run(credentials);
db.prepare("INSERT INTO customer_channels VALUES('page-b','b','messenger','67890','connected','r1',?,'صفحة ب')").run(credentials);
const origin = 'https://local.example', url = origin+'/api/client/messenger-personal';
const alice={id:'alice',tenantSlug:'a'}, bob={id:'bob',tenantSlug:'b'}, other={id:'other',tenantSlug:'a'};
const api = (member, body, originHeader=origin) => personalMessengerApi(body?new Request(url,{method:'POST',
  headers:{Origin:originHeader,'Content-Type':'application/json'},body:JSON.stringify(body)}):new Request(url),env,member);
const sendWeb = (who,text,id=crypto.randomUUID()) => api(who,{action:'message',text,id});
async function webhook(text,mid,page='12345',sender='76543') {
  const raw=JSON.stringify({object:'page',entry:[{id:page,messaging:[{
    sender:{id:sender},recipient:{id:page},timestamp:Date.now(),message:{mid,text}}]}]});
  const req=new Request(origin+'/webhooks/meta/messenger',{method:'POST',body:raw,
    headers:{'X-Hub-Signature-256':'sha256='+createHmac('sha256',env.META_APP_SECRET).update(raw).digest('hex')}});
  return messengerWebhook(req,env,undefined,e=>receiveMetaCustomerMessage(env,'messenger',e),false);
}
try {
  const page=await personalMessengerApi(new Request(url+'?view=page'),env,alice);
  assert.equal(page.status,200);assert.equal(page.headers.get('Cache-Control'),'no-store');
  assert.match(await page.text(),/الشات المتصل/u);
  assert.equal((await api(bob,{action:'start',page:'12345'})).status,409);
  assert.equal((await api(alice,{action:'start',page:'12345'},'https://other.example')).status,403);
  assert.equal((await sendWeb({id:'carol',tenantSlug:'c'},'No entitlement')).status,403);
  assert.equal((await (await api({id:'carol',tenantSlug:'c'})).json()).enabled,false);
  assert.equal((await sendWeb(alice,'سياق من الموقع')).status,200);
  const started=await api(alice,{action:'start',page:'12345'});
  assert.equal(started.status,200);
  const {command,url:link} = await started.json();
  assert.equal(link,'https://m.me/12345');assert.match(command,/^\/link [a-f0-9]{32}$/u);
  assert.equal((await api(alice,{action:'confirm'})).status,409);
  await webhook(command,'pair-wrong-page','67890');
  assert.equal((await (await api(alice)).json()).link.state,'pending');
  assert.equal((await webhook(command,'pair')).status,200);
  await webhook(command,'pair-retry','12345','76544');
  assert.equal((await (await api(alice)).json()).link.state,'claimed');
  assert.equal((await api(other,{action:'confirm'})).status,409);
  assert.equal((await api(alice,{action:'confirm'})).status,200);
  assert.equal((await webhook('كمّل من ماسنجر','turn-1')).status,200);
  assert.equal((await webhook('كمّل من ماسنجر','turn-1')).status,200);
  assert.equal(jobQueue.length,1);
  const first=jobQueue.shift();
  await processCustomerMessage(env,first);
  await processCustomerMessage(env,first);
  assert.equal(requests.length,1);
  assert.equal(requests[0].recipient.id,'76543');
  assert.equal(requests[0].messaging_type,'RESPONSE');
  assert.ok(prompts.at(-1).some(m=>m.content==='سياق من الموقع'));
  assert.ok(prompts.at(-1).some(m=>m.content==='كمّل من ماسنجر'));
  assert.equal(db.prepare("SELECT receipt_id FROM personal_messenger_turns WHERE source='messenger'").get().receipt_id,'fixture-receipt');
  const state=await (await api(alice)).json();
  assert.equal(state.turns.length,2);
  assert.equal(state.turns[1].source,'messenger');
  assert.equal((await (await api(bob)).json()).turns.length,0);
  assert.equal((await (await api(other)).json()).turns.length,0);
  assert.equal((await sendWeb(alice,'كمّل تاني من الموقع')).status,200);
  assert.ok(prompts.at(-1).some(m=>m.content==='كمّل من ماسنجر'));
  assert.equal(db.prepare("SELECT count(*) AS n FROM personal_messenger_turns WHERE input_enc LIKE '%سياق%' OR sender_enc='76543'").get().n,0);
  replies.push({}); // A successful HTTP status without a provider receipt must not be claimed as sent.
  assert.equal((await webhook('رد غير مؤكد','turn-2')).status,200);
  const uncertain=jobQueue.shift();
  await processCustomerMessage(env,uncertain); await processCustomerMessage(env,uncertain);
  assert.equal(requests.length,2);
  assert.equal(db.prepare("SELECT state FROM personal_messenger_turns WHERE id=?").get(uncertain.messageId).state,'uncertain');
  assert.equal((await (await api(alice)).json()).turns.length,3);
  await webhook('رسالة في الانتظار','turn-3');
  assert.equal((await api(alice,{action:'unlink'})).status,200);
  await processCustomerMessage(env,jobQueue.shift());
  assert.equal(requests.length,2);
  db.prepare("UPDATE personal_messenger_turns SET created_at=unixepoch()-1000 WHERE state='queued'").run();
  await recoverPersonalMessenger(env);
  assert.equal(db.prepare("SELECT count(*) AS n FROM personal_messenger_turns WHERE state='queued'").get().n,0);
  env.MIZAN_MESSENGER_PERSONAL=undefined;
  assert.equal((await api(alice)).status,404);
  console.log('Verified: real pairing SQL, signed Messenger webhook, web↔Messenger context, account and tenant isolation, duplicate prevention, uncertain delivery, unlink and recovery. Provider and model are fixtures.');
} finally { globalThis.fetch=realFetch; db.close(); }
