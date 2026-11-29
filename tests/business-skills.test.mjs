import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {importTs, SqliteD1} from './helpers/runtime.mjs';

const {companyApi,runCompany}=await importTs('src/lib/company.ts');
const dir=mkdtempSync(join(tmpdir(),'mizan-skills-'));
try {
  const db=new SqliteD1(join(dir,'fixture.sqlite'));
  db.apply('schema.sql');
  for(let i=1;i<=12;i++)db.apply('migration-'+String(i).padStart(3,'0')+'.sql');
  const env={DB:db,AI:{},PRIMARY_LLM:'test'};
  const post=(slug,action,body)=>companyApi(new Request('https://fixture.test',{method:'POST',body:JSON.stringify(body)}),env,slug,action,'owner');
  const list=async slug=>(await companyApi(new Request('https://fixture.test'),env,slug,'','owner')).json();
  const now=new Date('2026-11-30T07:05:00Z');
  for(const slug of ['business-a','business-b']){
    await db.prepare('INSERT INTO tenants(id,slug,name) VALUES(?,?,?)').bind(slug,slug,slug).run();
    await db.prepare("INSERT INTO client_queries(id,client_name,subject,message,created_at,updated_at,tenant_id) VALUES(?,?,?,?,?,?,?)")
      .bind(slug,'fixture',slug+'-subject','internal detail','2026-11-29','2026-11-29',slug).run();
    await db.prepare('INSERT INTO tenant_knowledge(id,tenant_slug,category,faq_text) VALUES(?,?,?,?)')
      .bind(slug,slug,'خدمات','fact-'+slug).run();
  }
  await post('business-a','manual',{name:'brand-style.md',body:'لغة بسيطة',revision:0});
  let calls=0;
  globalThis.__mizanGenerate=async({prompt})=>{
    calls++;
    assert.match(prompt,/fact-business-a/);
    assert.match(prompt,/لغة بسيطة/);
    assert.doesNotMatch(prompt,/business-b/);
    return {text:'مسودة اختبار'};
  };
  const skills=(await list('business-a')).businessSkills;
  assert.equal(Object.keys(skills).length,15);
  for(const [role,brief] of Object.entries(skills)){
    const response=await post('business-a','create',{role,brief});
    assert.equal(response.status,201,role);
    const {id}=await response.json();
    await runCompany(env,now,'business-a');
    const row=(await list('business-a')).tasks.find(t=>t.id===id);
    assert.equal(row.state,'review',role);
    assert.ok(row.result?.length,role);
    assert.doesNotMatch(row.result,/business-b/);
    if(['request-followup','inbox-manager'].includes(role))assert.match(row.result,/business-a-subject/);
    assert.equal((await post('business-b','approve',{id})).status,409);
    assert.equal((await post('business-a','approve',{id})).status,200);
  }
  assert.equal(calls,8);
  assert.equal((await list('business-b')).tasks.length,0);
  await post('business-a','schedule',{enabled:true});
  await runCompany(env,now,'business-a');
  await runCompany(env,now,'business-a');
  const scheduled=(await list('business-a')).tasks.filter(t=>t.id.includes('2026-11-30:monday-brief:'));
  assert.equal(scheduled.length,1);
  assert.equal(scheduled[0].state,'review');
  assert.match(scheduled[0].result,/2026-11-23T00:00:00.000Z/);
  console.log('PASS 15 business skills, grounded draft inputs, tenant isolation, owner review and weekly scheduling');
} finally {
  delete globalThis.__mizanGenerate;
  rmSync(dir,{recursive:true,force:true});
}
