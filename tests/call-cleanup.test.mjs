import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {importTs} from './helpers/runtime.mjs';
const access=await importTs('src/lib/voice-access.ts');
const {processBackgroundMessage}=await importTs('src/lib/background.ts');
const {MizanVoiceAgent}=await importTs('src/agent.ts');
const {default:worker}=await importTs('src/index.ts');
const sqlite=new DatabaseSync(':memory:');sqlite.exec('PRAGMA foreign_keys=ON');
for(const file of ['schema.sql',...Array.from({length:7},(_,i)=>`migration-${String(i+1).padStart(3,'0')}.sql`)])sqlite.exec(fs.readFileSync(file,'utf8'));
function statement(sql,params=[]) {return {bind(...p){return statement(sql,p)},async first(){return sqlite.prepare(sql).get(...params)||null},async all(){return {results:sqlite.prepare(sql).all(...params)}},async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...params).changes)}}}};}
const db={prepare:statement,async batch(statements){sqlite.exec('BEGIN');try{const results=[];for(const s of statements)results.push(await s.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}}};
const secret='cleanup-test-session-secret-more-than-32-characters',origin='https://mizanconsult.com';
const env={DB:db,SESSION_SECRET:secret,CONTACT_ENC_KEY:Buffer.alloc(32,7).toString('base64'),TENANT_CONFIG:{get:async()=>null}};
for(const slug of ['tenant-a','tenant-b'])sqlite.prepare('INSERT INTO tenants(id,slug,name)VALUES(?,?,?)').run(slug,slug,slug);
let groups=0,ip=0;
async function test(name,fn){await fn();groups++;console.log('PASS '+name);}
async function live(slug='tenant-a') {
 const ticket=await access.reserveVoiceCall(db,slug,'ip-'+(++ip),30,origin,secret);assert.ok(ticket);
 assert.equal(await access.claimVoiceCall(db,slug,ticket.sessionId),true);
 sqlite.prepare("INSERT INTO call_sessions(id,tenant_slug,call_status,started_at)VALUES(?,?,'active',unixepoch()-60)").run(ticket.sessionId,slug);
 sqlite.prepare('UPDATE usage_reservations SET started_at=unixepoch()-60 WHERE session_id=?').run(ticket.sessionId);
 return ticket;
}
const endRequest=(ticket,extra={},requestOrigin=origin)=>new Request(origin+'/api/voice/end',{method:'POST',headers:{Origin:requestOrigin,'Content-Type':'application/json'},body:JSON.stringify({slug:'tenant-a',sessionId:ticket.sessionId,endToken:ticket.endToken,...extra})});
await test('separate-purpose close tokens survive opening-token expiry but cannot cross session, tenant or origin',async()=>{
 const t=await live();
 assert.equal(await access.verifyEndTicket(t.endToken,secret,'tenant-a',t.sessionId,origin),true);
 assert.equal(await access.verifyCallTicket(t.endToken,secret,'tenant-a',t.sessionId,origin),false);
 assert.equal(await access.verifyEndTicket(t.token,secret,'tenant-a',t.sessionId,origin),false);
 assert.equal(await access.verifyEndTicket(t.endToken,secret,'tenant-b',t.sessionId,origin),false);
 const realNow=Date.now;
 try {Date.now=()=>realNow()+120000;assert.equal(await access.verifyCallTicket(t.token,secret,'tenant-a',t.sessionId,origin),false);assert.equal(await access.verifyEndTicket(t.endToken,secret,'tenant-a',t.sessionId,origin),true);Date.now=()=>realNow()+1800000;assert.equal(await access.verifyEndTicket(t.endToken,secret,'tenant-a',t.sessionId,origin),false);}finally{Date.now=realNow;}
 assert.equal((await worker.fetch(endRequest(t,{},'https://evil.test'),env,{})).status,403);
 assert.equal((await worker.fetch(endRequest(t,{slug:'tenant-b'}),env,{})).status,403);
 assert.equal((await worker.fetch(endRequest(t,{sessionId:crypto.randomUUID()}),env,{})).status,403);
 assert.equal((await worker.fetch(endRequest(t),env,{})).status,200);
 const row=sqlite.prepare('SELECT * FROM call_sessions WHERE id=?').get(t.sessionId),usage=sqlite.prepare('SELECT * FROM usage_reservations WHERE session_id=?').get(t.sessionId);
 assert.equal(row.call_status,'completed');assert.ok(row.ended_at);assert.equal(usage.used_seconds,Math.min(usage.reserved_seconds,row.ended_at-usage.started_at));
 assert.equal(sqlite.prepare('SELECT state FROM voice_admissions WHERE session_id=?').get(t.sessionId).state,'closed');
 await access.releaseVoiceCall(db,'tenant-a',t.sessionId,row.ended_at+500);
 assert.equal(sqlite.prepare('SELECT ended_at FROM call_sessions WHERE id=?').get(t.sessionId).ended_at,row.ended_at);
 assert.equal(sqlite.prepare('SELECT used_seconds FROM usage_reservations WHERE session_id=?').get(t.sessionId).used_seconds,usage.used_seconds);
});
await test('admission, session and usage close atomically and retry after a database failure',async()=>{
 const t=await live();
 sqlite.exec(`CREATE TRIGGER reject_cleanup_usage BEFORE UPDATE ON usage_reservations BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`);
 await assert.rejects(access.releaseVoiceCall(db,'tenant-a',t.sessionId));
 assert.equal(sqlite.prepare('SELECT state FROM voice_admissions WHERE session_id=?').get(t.sessionId).state,'connected');
 assert.equal(sqlite.prepare('SELECT ended_at FROM call_sessions WHERE id=?').get(t.sessionId).ended_at,null);
 sqlite.exec('DROP TRIGGER reject_cleanup_usage');await access.releaseVoiceCall(db,'tenant-a',t.sessionId);
});
await test('queue redelivery repairs the admission even when its dedupe event already exists',async()=>{
 const t=await live(),ended=Math.floor(Date.now()/1000)-5;
 sqlite.prepare("INSERT INTO background_events(event_id) VALUES(?)").run(`end_session:tenant-a:${t.sessionId}:`);
 await processBackgroundMessage({type:'end_session',tenantSlug:'tenant-a',sessionId:t.sessionId,occurredAt:ended},env);
 assert.equal(sqlite.prepare('SELECT state FROM voice_admissions WHERE session_id=?').get(t.sessionId).state,'closed');
 assert.equal(sqlite.prepare('SELECT ended_at FROM call_sessions WHERE id=?').get(t.sessionId).ended_at,ended);
});
await test('20 expired calls recover without ending live leases, deleting call history, or dropping pending provider operations',async()=>{
 const ids=[];for(let i=0;i<20;i++){const t=await live();ids.push(t.sessionId);sqlite.prepare('UPDATE voice_admissions SET expires_at=unixepoch()-1 WHERE session_id=?').run(t.sessionId);}
 const active=await live('tenant-b');
 const reserved=await access.reserveVoiceCall(db,'tenant-a','never-connected',30,origin,secret);
 sqlite.prepare('UPDATE voice_admissions SET expires_at=unixepoch()-1 WHERE session_id=?').run(reserved.sessionId);
 sqlite.prepare('UPDATE usage_reservations SET expires_at=unixepoch()-1 WHERE session_id=?').run(reserved.sessionId);
 // Model the optional Zoho FK: deleting calls would destroy reconciliation evidence.
 sqlite.exec("CREATE TABLE zoho_exports(tenant_slug TEXT,session_id TEXT REFERENCES call_sessions(id) ON DELETE CASCADE,status TEXT)");
 sqlite.prepare("INSERT INTO zoho_exports VALUES('tenant-a',?,'pending')").run(ids[0]);
 sqlite.prepare("INSERT INTO booking_operations(tenant_slug,idempotency_key,session_id,status)VALUES('tenant-a','pending-remote-booking',?,'pending')").run(ids[0]);
 await access.cleanupVoiceCalls(db);
 assert.equal(sqlite.prepare(`SELECT COUNT(*) n FROM call_sessions WHERE id IN (${ids.map(()=>'?').join(',')}) AND call_status='abandoned'`).get(...ids).n,20);
 assert.equal(sqlite.prepare('SELECT call_status FROM call_sessions WHERE id=?').get(active.sessionId).call_status,'active');
 assert.equal(sqlite.prepare('SELECT used_seconds FROM usage_reservations WHERE session_id=?').get(reserved.sessionId).used_seconds,0);
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM zoho_exports').get().n,1);
 assert.equal(sqlite.prepare("SELECT status FROM booking_operations WHERE idempotency_key='pending-remote-booking'").get().status,'pending');
 const before=sqlite.prepare('SELECT COUNT(*) n FROM call_sessions').get().n;await access.cleanupVoiceCalls(db);assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM call_sessions').get().n,before);
 assert.ok(await access.reserveVoiceCall(db,'tenant-a','capacity-recovered',1,origin,secret));
});
await test('agent closes capacity immediately even if the queue is unavailable',async()=>{
 const t=await live();
 const agent=new MizanVoiceAgent({name:'tenant-a:'+t.sessionId},{...env,BACKGROUND_QUEUE:{send:async()=>{throw new Error('synthetic queue outage');}}});
 agent.tenantSlug='tenant-a';agent.sessionId=t.sessionId;
 await agent.onClose({close(){},send(){}},1000,'end',true);
 assert.equal(sqlite.prepare('SELECT state FROM voice_admissions WHERE session_id=?').get(t.sessionId).state,'closed');
 assert.equal(sqlite.prepare('SELECT call_status FROM call_sessions WHERE id=?').get(t.sessionId).call_status,'completed');
});
await test('agent still enqueues durable close recovery after direct D1 closure fails',async()=>{
 const t=await live(),messages=[];let fail=true;
 const flaky={prepare:db.prepare,batch:async rows=>{if(fail){fail=false;throw new Error('synthetic D1 outage');}return db.batch(rows);}};
 const agent=new MizanVoiceAgent({name:'tenant-a:'+t.sessionId},{...env,DB:flaky,BACKGROUND_QUEUE:{send:async msg=>messages.push(msg)}});
 agent.tenantSlug='tenant-a';agent.sessionId=t.sessionId;
 await agent.onClose({close(){},send(){}},1000,'end',true);
 assert.deepEqual(messages.map(m=>m.type),['end_session','record_usage']);
 await processBackgroundMessage(messages[0],env);
 assert.equal(sqlite.prepare('SELECT state FROM voice_admissions WHERE session_id=?').get(t.sessionId).state,'closed');
});
await test('first-audio rollout preserves transcript writes before migration 014',async()=>{
 const t=await live();
 const message={type:'record_turn',tenantSlug:'tenant-a',sessionId:t.sessionId,speaker:'agent',turnIndex:1,transcript:'fixture',firstAudioMs:500};
 await processBackgroundMessage(message,env);
 await processBackgroundMessage(message,env);
 const rows=sqlite.prepare("SELECT transcript_redacted FROM call_turns WHERE session_id=?").all(t.sessionId);
 assert.equal(rows.length,1);
 assert.equal(rows[0].transcript_redacted,'fixture');
});
sqlite.close();console.log(`Call cleanup: ${groups} groups passed; no live provider calls or remote resources.`);
