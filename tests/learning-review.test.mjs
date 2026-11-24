import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {importTs,SqliteD1} from './helpers/runtime.mjs';

const {default:worker}=await importTs('src/index.ts');
const {createSessionResponse}=await importTs('src/lib/auth.ts');
const dir=mkdtempSync(join(tmpdir(),'mizan-learning-review-'));
const db=new SqliteD1(join(dir,'review.sqlite'));
const env={DB:db,SESSION_SECRET:'learning-review-local-fixture-secret'};
const fingerprint='a'.repeat(64);
const version='post-call-v1';
const tenantA='tenant-review-a';
const tenantB='tenant-review-b';
const endpoint='/api/client/learning';
const detailPath=endpoint+'/'+version+'/'+fingerprint;
const adminPath='/api/admin/tenants/'+tenantA+'/learning';
const origin='https://test.mizan.invalid';

async function send(path,cookie,body,requestOrigin=origin){
 const headers=new Headers(cookie?{Cookie:cookie}:{});
 const method=body===undefined?'GET':'PATCH';
 if(body!==undefined){
   headers.set('Content-Type','application/json');
   headers.set('Origin',requestOrigin);
 }
 return worker.fetch(new Request(origin+path,{
   method,headers,...(body===undefined?{}:{body:JSON.stringify(body)}),
 }),env,{waitUntil(){}});
}

try {
 db.apply('schema.sql');
 db.apply('migration-001.sql');
 db.apply('migration-002.sql');
 db.apply('migration-011.sql');
 const cookieA=await createSessionResponse({id:'reviewer-a',email:'a@example.invalid',role:'clinic_admin',tenantSlug:tenantA},env);
 const cookieB=await createSessionResponse({id:'reviewer-b',email:'b@example.invalid',role:'clinic_admin',tenantSlug:tenantB},env);
 const superCookie=await createSessionResponse({id:'platform-reviewer',email:'owner@example.invalid',role:'super_admin',tenantSlug:tenantA},env);
 assert.equal((await send(endpoint,cookieA)).status,503,'missing migration handled safely');

 db.apply('migration-012.sql');
 db.apply('migration-012.sql');
 for(const [tenant,call,rule] of [[tenantA,'evidence-from-a','راجع تأكيد بيانات الطلب في المنشأة الأولى.'],
                                  [tenantB,'evidence-from-b','راجع تأكيد بيانات الطلب في المنشأة الثانية.']]){
   await db.prepare('INSERT INTO tenants(id,slug,name) VALUES(?,?,?)').bind(tenant,tenant,tenant).run();
   await db.prepare('INSERT INTO call_sessions(id,tenant_slug) VALUES(?,?)').bind(call,tenant).run();
   await db.prepare(`INSERT INTO learning_observation_events
     (tenant_slug,session_id,evaluator_version,signals_json,processed_at)
     VALUES(?,?,?, ?,unixepoch())`).bind(tenant,call,version,'[["confirmation",85]]').run();
   await db.prepare(`INSERT INTO learning_observation_candidates
     (tenant_slug,evaluator_version,fingerprint,category,rule_ar,max_confidence,first_seen_at,last_seen_at)
     VALUES(?,?,?,'confirmation',?,85,unixepoch(),unixepoch())`).bind(tenant,version,fingerprint,rule).run();
 }

 assert.equal((await send(endpoint)).status,401);
 assert.equal((await send(adminPath,cookieA)).status,403);
 assert.equal((await send('/api/admin/tenants/missing-tenant/learning',superCookie)).status,404);
 const readA=await send(endpoint,cookieA);
 assert.equal(readA.status,200);
 assert.equal(readA.headers.get('Cache-Control'),'no-store');
 const {candidates}=await readA.json();
 assert.equal(candidates.length,1);
 assert.match(candidates[0].rule_ar,/الأولى/);
 assert.equal(candidates[0].state,'pending');
 assert.equal(candidates[0].revision,0);

 const before=await (await send(detailPath,cookieA)).json();
 assert.deepEqual(before.evidence.map(item=>item.session_id),['evidence-from-a']);
 assert.equal(before.evidence[0].confidence,85);
 assert.deepEqual(before.history,[]);
 assert.deepEqual((await (await send(detailPath,cookieB)).json()).evidence.map(item=>item.session_id),['evidence-from-b']);
 assert.equal((await send(detailPath,cookieA,{decision:'approve',expectedRevision:0},'https://other.invalid')).status,403);
 assert.equal((await send(detailPath,cookieA,{decision:'approve',expectedRevision:0,tenantSlug:tenantB})).status,400);
 assert.equal((await send(detailPath,cookieA,{decision:'rollback',expectedRevision:0})).status,409);
 assert.equal((await send(endpoint+'/'+version+'/'+'b'.repeat(64),cookieA,{decision:'approve',expectedRevision:0})).status,404);

 const concurrent=await Promise.all([
   send(detailPath,cookieA,{decision:'approve',expectedRevision:0}),
   send(adminPath+'/'+version+'/'+fingerprint,superCookie,{decision:'reject',expectedRevision:0}),
 ]);
 assert.deepEqual(concurrent.map(item=>item.status).sort(),[200,409]);
 const after=await (await send(detailPath,cookieA)).json();
 assert.equal(after.candidate.revision,1);
 assert.equal(after.history.length,1);
 assert.ok(['reviewer-a','platform-reviewer'].includes(after.history[0].reviewer_id));
 assert.equal((await send(detailPath,cookieA,{decision:'rollback',expectedRevision:0})).status,409);

 const rolled=await send(detailPath,cookieA,{decision:'rollback',expectedRevision:1});
 assert.equal(rolled.status,200);
 const {revision,state}=await rolled.json();
 assert.deepEqual({revision,state},{revision:2,state:'pending'});
 const audit=await (await send(adminPath+'/'+version+'/'+fingerprint,superCookie)).json();
 assert.deepEqual(audit.history.map(row=>row.revision),[2,1]);
 assert.deepEqual(audit.history.map(row=>row.state),['pending',after.candidate.state]);
 assert.equal((await (await send(detailPath,cookieB)).json()).candidate.revision,0);
 assert.equal((await db.prepare('SELECT count(*) AS n FROM learnings').first()).n,0);
 console.log('PASS authenticated learning review, tenant evidence and history, concurrent decisions, and audited rollback');
} finally {
 rmSync(dir,{recursive:true,force:true});
}
