import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {registerHooks} from 'node:module';
import {importTs} from './helpers/runtime.mjs';

registerHooks({resolve(path,context,next){
  return next(['./crypto','./request-validation'].includes(path) && context.parentURL?.endsWith('/whatsapp.ts') ? path + '.ts' : path,context);
}});
const {whatsappWebhook,whatsappInbox,sendWhatsAppReply}=await import('../src/lib/whatsapp.ts');
const sqlite=new DatabaseSync(':memory:');
sqlite.exec('CREATE TABLE tenants(slug TEXT PRIMARY KEY); INSERT INTO tenants VALUES (\'one\'),(\'two\')');
sqlite.exec(readFileSync(new URL('../migration-whatsapp.sql',import.meta.url),'utf8'));
const DB={prepare(sql){return {bind(...args){
  const stmt=sqlite.prepare(sql);
  return {first:()=>stmt.get(...args),run:()=>stmt.run(...args),all:()=>({results:stmt.all(...args)})};
}}}};
const env={DB,META_APP_SECRET:'test-secret',WHATSAPP_VERIFY_TOKEN:'test-verify',WHATSAPP_ACCESS_TOKEN:'test-access',WHATSAPP_TENANT:'one',WHATSAPP_PHONE_ID:'123',CONTACT_ENC_KEY:'00'.repeat(32)};
const url='https://example.test/webhooks/meta/whatsapp';
const inbound=JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:'123'},messages:[{id:'mid1',from:'123456',type:'text',timestamp:String(Math.floor(Date.now()/1000)),text:{body:'موعدي إمتى؟'}}]}}]}]});
const signed=(body=inbound)=>new Request(url,{method:'POST',body,headers:{'x-hub-signature-256':'sha256='+createHmac('sha256',env.META_APP_SECRET).update(body).digest('hex')}});
assert.equal((await whatsappWebhook(new Request(url,{method:'POST',body:inbound}),env)).status,403);
const verifyRequest=new Request(url+'?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=abc');
const noSigningSecret={...env,META_APP_SECRET:undefined};
const challenge=await whatsappWebhook(verifyRequest,noSigningSecret);
assert.equal(challenge.status,200);
assert.equal(await challenge.text(),'abc');
assert.equal((await whatsappWebhook(signed(),noSigningSecret)).status,503);
assert.equal((await whatsappWebhook(new Request(url+'?hub.mode=subscribe&hub.verify_token=wrong'),env)).status,403);
await whatsappWebhook(signed(inbound.replace('"phone_number_id":"123"','"phone_number_id":"987"')),env);
await whatsappWebhook(signed(inbound.replace('"messages":[','"statuses":[')),env);
assert.equal((await (await whatsappInbox(env,'one')).json()).messages.length,0);
for(let i=0;i<2;i++) assert.equal((await whatsappWebhook(signed(),env)).status,200);
assert.equal((await (await whatsappInbox(env,'one')).json()).messages.length,1);
assert.equal((await whatsappInbox(env,'two')).status,409);
const args={phone_id:'123',mid:'mid1',text:'هنراجع الحجز'};
const original=globalThis.fetch;
let sends=0;
try {
  globalThis.fetch=async(url,init)=>{
    sends++;
    assert.equal(url,'https://example.test/v1/123/messages');
    assert.deepEqual(JSON.parse(init.body),{messaging_product:'whatsapp',to:'123456',type:'text',context:{message_id:'mid1'},text:{body:args.text}});
    return Response.json({messages:[{id:'sent-1'}]});
  };
  assert.equal((await sendWhatsAppReply(env,'two','admin',args,'https://example.test/v1')).status,409);
  const replies=await Promise.all([1,2].map(()=>sendWhatsAppReply(env,'one','admin',args,'https://example.test/v1')));
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  assert.equal(sends,1);
  assert.equal((await (await whatsappInbox(env,'one')).json()).messages[0].deliveryId,'sent-1');
  const {discoverCapabilities}=await importTs('src/lib/capabilities.ts');
  sqlite.exec('CREATE TABLE IF NOT EXISTS zoho_integrations(tenant_slug TEXT,service TEXT,enabled INTEGER); CREATE TABLE IF NOT EXISTS calendar_integrations(tenant_slug TEXT,enabled INTEGER); CREATE TABLE IF NOT EXISTS telegram_links(tenant_slug TEXT); CREATE TABLE IF NOT EXISTS company_settings(tenant_slug TEXT,page_id TEXT,token_enc TEXT)');
  const statusFor=async(overrides)=>(await discoverCapabilities({...env,...overrides},'one','tenant_admin','dashboard')).find(c=>c.id==='whatsapp').status;
  assert.equal(await statusFor({COMPANY_OPERATIONS:'enabled'}),'configured');
  assert.equal(await statusFor({COMPANY_OPERATIONS:'enabled',WHATSAPP_ACCESS_TOKEN:undefined}),'unavailable');
} finally { globalThis.fetch=original; sqlite.close(); }
