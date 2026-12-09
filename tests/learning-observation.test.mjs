import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {importTs,SqliteD1} from './helpers/runtime.mjs';

const {default:worker,MizanVoiceAgent}=await importTs('src/index.ts');
const {readReviewedGuidance}=await importTs('src/lib/learning-observation.ts');
const {buildManagedSystemPrompt}=await importTs('src/lib/conversation-manager/prompt.ts');
const dir=mkdtempSync(join(tmpdir(),'mizan-learning-observation-'));
const db=new SqliteD1(join(dir,'fixture.sqlite'));
const tenant='tenant-observe';
const other='tenant-other';
const calls=['sample-first','sample-second','sample-other','sample-disabled'];
const candidates=[
  {category:'dialect',rule_ar:'راجع صياغة الرد لعميل الاختبار كريم سليم بالمصري.',rationale:'test@example.invalid',confidence:.8},
  {category:'dialect',rule_ar:'راجع الكلمات الطويلة واختار عامية مصرية طبيعية.',confidence:.7},
  {category:'confirmation',rule_ar:'راجع تفاصيل الطلب وسجل التأكيد قبل تسجيل أي نتيجة.',confidence:.65},
  {category:'domain_faq',rule_ar:'العيادة بتفتح في الوقت اللي قاله المتصل.',confidence:.99},
];
const env={
  DB:db,PRIMARY_LLM:'mock-model',LEARNING_OBSERVATION_TENANT:tenant,
  AI:{run:async()=>({response:JSON.stringify({score_overall:85,candidate_learnings:candidates})})},
};
const count=async table=>(await db.prepare('SELECT count(*) AS n FROM '+table).first()).n;
const list=async table=>(await db.prepare('SELECT * FROM '+table).all()).results;

async function closeCall(slug,sessionId,send,overrides={}) {
  const tasks=[];
  const agent=new MizanVoiceAgent({name:slug+':'+sessionId,waitUntil:task=>tasks.push(task)},
    {...env,...overrides,BACKGROUND_QUEUE:{send}});
  Object.assign(agent,{tenantSlug:slug,sessionId,conversation:[
    {role:'user',content:'أنا كريم سليم وعايز استفسر عن الخدمة.'},
    {role:'assistant',content:'قول لي بتدور على خدمة إيه؟'},
  ]});
  await agent.onClose({},1000,'fixture',true);
  await Promise.all(tasks);
}

function queued(body) {
  return {id:'local-test-event',body,acked:false,retried:false,
    ack(){this.acked=true;},retry(){this.retried=true;}};
}

try {
  for(const file of ['schema.sql',...Array.from({length:8},(_,i)=>'migration-00'+(i+1)+'.sql')])db.apply(file);
  for(const slug of [tenant,other]){
    await db.prepare('INSERT INTO tenants(id,slug,name) VALUES(?,?,?)').bind(slug,slug,slug).run();
  }
  for(const [i,id] of calls.entries()){
    await db.prepare('INSERT INTO call_sessions(id,tenant_slug) VALUES(?,?)').bind(id,i===2?other:tenant).run();
  }

  // An ordinary call works against the old schema and never queries learning tables.
  await closeCall(tenant,calls[3],async()=>{},{LEARNING_OBSERVATION_TENANT:undefined,AI:undefined});
  assert.ok(!db.history.some(sql=>/learning_observation_/.test(sql)));
  db.apply('migration-011.sql');
  db.apply('migration-011.sql');

  const attempted=[];
  await closeCall(tenant,calls[0],async msg=>{
    attempted.push(msg);
    throw Error('synthetic queue offline');
  });
  assert.deepEqual(attempted.map(msg=>msg.type),['end_session','record_usage','observe_learning']);
  const job=attempted[2];
  assert.deepEqual(Object.keys(job).sort(),['evaluatorVersion','sessionId','tenantSlug','type']);
  assert.equal(await count('learnings'),0);
  assert.equal(await count('learning_observation_candidates'),0);
  const [pending]=await list('learning_observation_events');
  assert.deepEqual(JSON.parse(pending.signals_json),[['dialect',80],['confirmation',65]]);
  const evaluation=await db.prepare('SELECT evaluation_json FROM call_operations WHERE tenant_slug=? AND session_id=?')
    .bind(tenant,calls[0]).first();
  assert.deepEqual(JSON.parse(evaluation.evaluation_json).candidate_learnings,[]);
  assert.doesNotMatch(JSON.stringify(pending),/كريم|example.invalid/);

  const recovered=[];
  const cron=[];
  await worker.scheduled({cron:'*/5 * * * *',scheduledTime:Date.now()},
    {...env,BACKGROUND_QUEUE:{sendBatch:async messages=>recovered.push(...messages.map(msg=>msg.body))}},
    {waitUntil:promise=>cron.push(promise)});
  await Promise.all(cron);
  assert.deepEqual(recovered,[job]);

  const wrongTenant=queued({...job,tenantSlug:other});
  const wrongSession=queued({...job,sessionId:calls[2]});
  await worker.queue({messages:[wrongTenant,wrongSession]},env);
  assert.equal(wrongTenant.acked,true);
  assert.equal(wrongSession.acked,true);
  assert.equal(await count('learning_observation_candidates'),0);

  const paused=queued(job);
  await worker.queue({messages:[paused]},{DB:db});
  assert.equal(paused.acked,true);
  assert.equal(await count('learning_observation_candidates'),0);

  const interrupted=queued(job);
  const brokenTransaction={
    prepare:db.prepare.bind(db),
    batch:statements=>db.batch([...statements,db.prepare('SELECT * FROM simulated_missing_table')]),
  };
  await worker.queue({messages:[interrupted]},{...env,DB:brokenTransaction});
  assert.equal(interrupted.retried,true);
  assert.equal(await count('learning_observation_candidates'),0);
  assert.equal((await list('learning_observation_events'))[0].processed_at,null);

  await Promise.all([worker.queue({messages:[queued(job)]},env),worker.queue({messages:[queued(job)]},env)]);
  const firstRules=await list('learning_observation_candidates');
  assert.equal(firstRules.length,2);
  assert.ok(firstRules.every(rule=>rule.evidence_count===1 && rule.state==='pending' && rule.tenant_slug===tenant));
  assert.doesNotMatch(JSON.stringify(firstRules),/كريم|example.invalid|العيادة/);

  const second=[];
  await closeCall(tenant,calls[1],async msg=>second.push(msg),{
    AI:{run:async()=>({response:JSON.stringify({score_overall:54,candidate_learnings:candidates})})},
  });
  await worker.queue({messages:[queued(second.find(msg=>msg.type==='observe_learning'))]},env);
  const merged=await list('learning_observation_candidates');
  assert.equal(merged.length,2);
  assert.ok(merged.every(rule=>rule.evidence_count===2));
  assert.deepEqual(merged.map(rule=>rule.fingerprint).sort(),firstRules.map(rule=>rule.fingerprint).sort());

  const foreign=[];
  await closeCall(other,calls[2],async msg=>foreign.push(msg),{AI:undefined});
  assert.equal(foreign.some(msg=>msg.type==='observe_learning'),false);
  assert.equal(await count('learning_observation_events'),2);
  assert.equal(await count('learnings'),0);

  db.apply('migration-012.sql');
  const applicationEnv={...env,LEARNING_APPLICATION_TENANT:tenant};
  assert.deepEqual(await readReviewedGuidance(applicationEnv,tenant),[]);
  const approved=merged.find(row=>row.category==='confirmation');
  const tampered=merged.find(row=>row.category==='dialect');
  await db.prepare('UPDATE learning_observation_candidates SET rule_ar=? WHERE fingerprint=?')
    .bind('Untrusted text',tampered.fingerprint).run();
  const decision=(row,revision,state)=>db.prepare(`INSERT INTO learning_observation_reviews
    (tenant_slug,evaluator_version,fingerprint,revision,state,reviewer_id,reviewer_role)
    VALUES(?,?,?,?,?,'reviewer','super_admin')`).bind(tenant,row.evaluator_version,row.fingerprint,revision,state).run();
  await decision(approved,1,'approved');
  await decision(tampered,1,'approved');
  const reviewed=await readReviewedGuidance(applicationEnv,tenant);
  assert.deepEqual(reviewed,[approved.rule_ar]);
  assert.deepEqual(await readReviewedGuidance(applicationEnv,other),[]);
  assert.deepEqual(await readReviewedGuidance(env,tenant),[]);

  const context={
    clock:{localTime:'10:00',todayIso:'2026-11-24',weekday:'الثلاثاء',timezone:'Africa/Cairo',greetingWord:'صباح الخير'},
    business:{name:'Test business',agentName:'Test agent',hours:'',knowledge:''},
    caller:{firstName:null,title:null,gender:'unknown',lastSummary:null,lastCallAt:null,email:null},
  };
  const prompt=buildManagedSystemPrompt({ctx:context,personContext:{role:'caller'},liveState:'',language:'ar',
    learnings:['Legacy untrusted text'],reviewedGuidance:reviewed});
  assert.ok(!prompt.includes(approved.rule_ar));
  assert.doesNotMatch(prompt,/<reviewed_conversation_guidance>/);
  assert.doesNotMatch(prompt,/Legacy untrusted text|Untrusted text/);

  await decision(approved,2,'pending');
  assert.deepEqual(await readReviewedGuidance(applicationEnv,tenant),[]);
  await decision(approved,3,'rejected');
  assert.deepEqual(await readReviewedGuidance(applicationEnv,tenant),[]);
  console.log('PASS post-call observation, transactional retries, tenant isolation, and approved guidance with rollback');
} finally {
  rmSync(dir,{recursive:true,force:true});
}
