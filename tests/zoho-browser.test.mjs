import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {chromium,expect} from '@playwright/test';
import {SqliteD1,importTs} from './helpers/runtime.mjs';
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mizan-zoho-browser-'));
const db=new SqliteD1(path.join(temporary,'app.sqlite'));
const {default:worker,MizanVoiceAgent}=await importTs('src/index.ts');
const {createSessionResponse}=await importTs('src/lib/auth.ts');
const {saveCallContact}=await importTs('src/lib/private-contact.ts');
for(const file of ['schema.sql',...Array.from({length:8},(_,i)=>`migration-${String(i+1).padStart(3,'0')}.sql`),'migration-017.sql'])db.apply(file);
await db.prepare("INSERT INTO tenants(id,slug,name)VALUES('fixture','zoho-fixture','Synthetic Business')").run();
const env={DB:db,SESSION_SECRET:'zoho-browser-session-secret-more-than-32-characters',CONTACT_ENC_KEY:Buffer.alloc(32,24).toString('base64'),TENANT_CONFIG:{get:async()=>null,put:async()=>{},delete:async()=>{}}};
const cookie=await createSessionResponse({id:'fixture-user',email:'operator@example.test',role:'clinic_admin',tenantSlug:'zoho-fixture'},env);
await db.prepare("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES('fixture-user','zoho-fixture','operator@example.test','fixture','clinic_admin')").run();
const originalFetch=globalThis.fetch;let writes=0;
globalThis.fetch=async(url,init)=>{
 const u=new URL(url);
 if(u.origin==='https://accounts.zoho.com'&&u.pathname==='/oauth/v2/token') {
  const client=new URLSearchParams(init.body).get('client_id');
  return Response.json({access_token:'browser-test-access-token',expires_in:3600,api_domain:client.includes('desk')?'https://desk.zoho.com':'https://www.zohoapis.com'});
 }
 if(u.origin==='https://www.zohoapis.com'&&u.pathname==='/crm/v8/Leads/upsert'){writes++;return Response.json({data:[{code:'SUCCESS',status:'success',details:{id:'1234567'}}]});}
 if(u.origin==='https://desk.zoho.com'&&u.pathname==='/api/v1/tickets'){writes++;return Response.json({id:'2345678'});}
 if(u.origin==='https://www.zohoapis.com'&&u.pathname==='/bookings/v1/json/availableslots')return Response.json({response:{status:'success',returnvalue:{data:['10:00','10:30'],time_zone:'Africa/Cairo'}}});
 throw new Error('Live provider access forbidden in browser fixture');
};
const server=http.createServer(async(req,res)=>{
 try {
  if(req.url==='/fixture-login'){res.setHeader('Set-Cookie',cookie);res.writeHead(302,{Location:'/client'});res.end();return;}
  const chunks=[];for await(const c of req)chunks.push(c);
  const request=new Request('http://127.0.0.1:'+server.address().port+req.url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})});
  const response=await worker.fetch(request,env,{waitUntil(){}});
  res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
 }catch{res.writeHead(500);res.end('Synthetic fixture failed');}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='http://127.0.0.1:'+server.address().port;
env.VOICE_WS_BASE=base.replace('http:','ws:');
let browser;
try {
 browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream'],executablePath:process.env.MIZAN_TEST_CHROMIUM || undefined});
 const context=await browser.newContext({permissions:['microphone'],viewport:{width:1280,height:900}});
 await context.addInitScript(()=>localStorage.setItem('mizan_onboarding_done_client','1'));
 await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
 const page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 let callId;
 await page.routeWebSocket('**/agents/mizan-voice-agent/**',async socket=>{
   callId=new URL(socket.url()).searchParams.get('session_id');
   const agent=new MizanVoiceAgent({name:'zoho-fixture:'+callId},env);
   await agent.onStart();
   socket.send(JSON.stringify({type:'status',status:'listening'}));
 });
 await page.goto(base+'/c/zoho-fixture');
 await page.locator('#voice-privacy-ack').check();
 await page.locator('#callBtn').click();
 await expect(page.locator('#call-phase')).toHaveText('ميزان بيسمع');
 // Fixture for an already-confirmed private form. No external media or provider calls.
 await saveCallContact(db,'zoho-fixture',callId,{name:'Synthetic Customer',phone:'01012345678',email:'synthetic@example.test'},env.CONTACT_ENC_KEY);
 await page.locator('#callBtn').click();
 await expect(page.locator('#call-result')).toHaveText('المكالمة انتهت.');
 await page.goto(base+'/fixture-login');
 // The onboarding overlay is unrelated; dismiss through its actual UI if shown.
 const tour=page.locator('#mz-tour-close-btn');if(await tour.isVisible())await tour.click();
 await page.locator('[data-page="zoho"]').click();
 await expect(page.locator('#zoho-status')).toContainText('الخدمة غير مفعلة');
 await page.locator('#zoho-external-field').fill('Mizan_Reference');
 async function credentials(service) {
  const details=page.locator('#zoho-config-form details');if(!await details.evaluate(el=>el.open))await details.locator('summary').click();
  await page.locator('#zoho-client-id').fill('client-'+service+'-example');
  await page.locator('#zoho-client-secret').fill('secret-example-123');
  await page.locator('#zoho-refresh-token').fill('refresh-example-123');
  await page.locator('#zoho-share').check();
  await page.getByRole('button',{name:'حفظ الربط',exact:true}).click();
  await expect(page.locator('#zoho-status')).toContainText('تم حفظ الربط');
  for(const id of ['client-id','client-secret','refresh-token'])await expect(page.locator('#zoho-'+id)).toHaveValue('');
  await page.locator('#zoho-verify').click();await expect(page.locator('#zoho-status')).toContainText('تجديد صلاحية OAuth نجح');
 }
 await credentials('crm');
 await page.locator('#zoho-session').fill(callId);await page.locator('#zoho-export-confirm').check();
 await page.locator('#zoho-export').click();await expect(page.locator('#zoho-export-status')).toContainText('1234567');
 await page.locator('#zoho-export').click();await expect(page.locator('#zoho-export-status')).toContainText('1234567');assert.equal(writes,1);
 await expect(page.locator('#zoho-history')).toContainText('مؤكد');
 await page.locator('#zoho-service').selectOption('desk');await expect(page.locator('#zoho-status')).toContainText('الخدمة غير مفعلة');
 await page.locator('#zoho-org').fill('111111');await page.locator('#zoho-department').fill('222222');await credentials('desk');
 await expect(page.locator('#zoho-export-confirm')).not.toBeChecked();await page.locator('#zoho-export-confirm').check();
 await page.locator('#zoho-export').click();await expect(page.locator('#zoho-export-status')).toContainText('2345678');assert.equal(writes,2);
 await page.locator('[data-page="settings"]').click();
 await expect(page.locator('#call-feedback p')).toHaveCount(2);
 await expect(page.locator('#call-feedback')).toContainText('وصل تأكيد من الخدمة');
 await expect(page.locator('#call-feedback')).not.toContainText('1234567');
 await page.locator('[data-page="zoho"]').click();
 await page.locator('#zoho-service').selectOption('bookings');await expect(page.locator('#zoho-status')).toContainText('الخدمة غير مفعلة');
 await page.locator('#zoho-booking-service').fill('333333');await page.locator('#zoho-staff').fill('444444');await credentials('bookings');
 await page.locator('#zoho-date').fill('2026-12-10');await page.locator('#zoho-availability').click();await expect(page.locator('#zoho-slots')).toContainText('Africa/Cairo');await expect(page.locator('#zoho-slots')).toContainText('10:30');
 page.once('dialog',dialog=>dialog.accept());await page.locator('#zoho-disconnect').click();await expect(page.locator('#zoho-status')).toContainText('تم فصل الربط المحلي');
 await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 assert.deepEqual(errors,[]);
 console.log('PASS Zoho browser: real portal/auth/API/SQLite, setup and secret clearing, OAuth verification, CRM/Desk export replay, availability, disconnect and mobile layout; provider I/O mocked.');
}finally {
 await browser?.close();await new Promise(resolve=>server.close(resolve));globalThis.fetch=originalFetch;fs.rmSync(temporary,{recursive:true,force:true});
}
