// Focused local verification of the built Worker and the served support polling script.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_readConfig, unstable_splitSqlQuery } from 'wrangler';
import vm from 'node:vm';

const directory = mkdtempSync(join(tmpdir(), 'mizan-task-fixture-'));
const origin = 'https://www.mizanconsult.com';
const sessionSecret = 'synthetic-task-fixture-session-secret';
const modelCalls = [];
let modelTool, mf, db;
const unexpected = [];
function cookie(id, slug, role = 'clinic_admin') {
  const iat = Math.floor(Date.now()/1000);
  const payload = Buffer.from(JSON.stringify({ id, tenantSlug: slug, role, email: id+'@fixture.invalid', iat, exp: iat+600 }));
  return '__Host-mizan_session=' + payload.toString('base64url') + '.' + createHmac('sha256',sessionSecret).update(payload).digest('base64url');
}
function key(tenant, conversation, skill, brief) {
  return 'owner-' + createHash('sha256').update(JSON.stringify([tenant, conversation, skill, brief])).digest('hex');
}
function complete(message, finish_reason) {
  return Response.json({ id:'fixture-response', object:'chat.completion', created:1, model:'fixture-model',
    choices:[{index:0,finish_reason,message}], usage:{prompt_tokens:10,completion_tokens:3,total_tokens:13} });
}
try {
  const build = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js','deploy','--dry-run','--config','wrangler.toml','--outdir',directory],
    { encoding:'utf8', env:{...process.env,WRANGLER_SEND_METRICS:'false'} });
  assert.equal(build.status,0,'local Wrangler build failed');
  const {vars}=unstable_readConfig({config:'wrangler.toml'});
  mf = new Miniflare(convertV4MiniflareOptions({
    modules:true, modulesRoot:directory, scriptPath:join(directory,'index.js'), compatibilityDate:'2026-11-08',
    compatibilityFlags:['nodejs_compat'], d1Databases:{DB:'task-fixture'},
    bindings:{...vars, SESSION_SECRET:sessionSecret, CONTACT_ENC_KEY:'ab'.repeat(32), MIZAN_ACCOUNT_ORIGIN:origin,
      VOICE_LLM_PROVIDER:'openrouter', OPENROUTER_API_KEY:'fixture-model-key', OPENROUTER_BASE_URL:'https://model.fixture.invalid/v1',
      OPENROUTER_MODEL:'fixture-model', COMPANY_OPERATIONS:'enabled'},
    outboundService:async req=>{
      const url=new URL(req.url);
      if(url.origin!=='https://model.fixture.invalid') {unexpected.push(url.origin);return new Response('unexpected', {status:500});}
      const body=await req.json();modelCalls.push(body);
      if(modelTool) {
        const call=modelTool;modelTool=undefined;
        assert.ok(body.tools.some(t=>t.function.name===call.name),'tool not registered');
        return complete({role:'assistant',content:null,tool_calls:[{id:'fixture-tool',type:'function',function:{name:call.name,arguments:JSON.stringify(call.input)}}]},'tool_calls');
      }
      // Deliberately stale wording. The visible task state/result must come from D1.
      return complete({role:'assistant',content:'Synthetic stale model claim: queued'},'stop');
    }
  }));
  db=await mf.getD1Database('DB');
  for(const file of ['schema.sql','migration-001.sql','migration-007.sql','migration-008.sql','migration-009.sql','migration-010.sql','migration-018.sql']){
    await db.batch(unstable_splitSqlQuery(readFileSync(file,'utf8')).map(statement=>db.prepare(statement)));
  }
  await db.batch([
    db.prepare("INSERT INTO tenants(id,slug,name,plan_tier) VALUES ('one','one','Fixture One','production_pbx'),('two','two','Fixture Two','production_pbx')"),
    db.prepare("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES ('owner','one','owner@fixture.invalid','fixture','clinic_admin'),('colleague','one','colleague@fixture.invalid','fixture','clinic_admin'),('employee','one','employee@fixture.invalid','fixture','employee'),('other','two','other@fixture.invalid','fixture','clinic_admin')"),
  ]);
  const owner=cookie('owner','one'), colleague=cookie('colleague','one'), employee=cookie('employee','one','employee'), other=cookie('other','two');
  async function request(path,userCookie,body) {
    return mf.dispatchFetch(origin+path,{method:body===undefined?'GET':'POST',
      headers:{...(userCookie&&{Cookie:userCookie}),...(body!==undefined&&{Origin:origin,'Content-Type':'application/json'})},
      ...(body!==undefined&&{body:JSON.stringify(body)})});
  }
  async function state(user=owner) {
    const res=await request('/api/client/support',user);assert.equal(res.status,200);return res.json();
  }
  async function post(payload,user=owner,status=200) {
    const res=await request('/api/client/support',user,payload);assert.equal(res.status,status);return res.json();
  }
  const count=async()=> (await db.prepare('SELECT COUNT(*) AS total FROM company_tasks').first()).total;
  const legacy=key('one','owner:owner','business-pulse','Fixture previous report');
  const unrelated=key('one','owner:colleague','business-pulse','Fixture colleague report');
  const otherId=key('two','owner:other','business-pulse','Fixture other report');
  await db.batch([
    db.prepare("INSERT INTO company_tasks(id,tenant_slug,role,brief,state,result) VALUES (?,'one','business-pulse','Fixture previous report','review','Existing historical result')").bind(legacy),
    db.prepare("INSERT INTO company_tasks(id,tenant_slug,role,brief,state,result) VALUES (?,'one','business-pulse','Fixture colleague report','review','Private colleague result')").bind(unrelated),
    db.prepare("INSERT INTO company_tasks(id,tenant_slug,role,brief,state,result) VALUES (?,'two','business-pulse','Fixture other report','review','Private other result')").bind(otherId),
  ]);
  assert.deepEqual((await state()).tasks.map(t=>t.id),[legacy]);
  assert.deepEqual((await state(colleague)).tasks.map(t=>t.id),[unrelated]);
  assert.deepEqual((await state(other)).tasks.map(t=>t.id),[otherId]);
  assert.deepEqual((await state(employee)).tasks,[]);
  assert.equal((await request('/api/client/support',null)).status,401);

  // A deterministic report is delivered in this request, without a new task.
  for(const name of ['business_skill','create_task']){
    const before=await count();
    modelTool={name,input:{skill:'business-pulse',...(name==='create_task'?{brief:'Fixture direct report'}:{})}};
    const direct=await post({body:'Fixture direct business report'});
    assert.equal(await count(),before);
    assert.equal(direct.taskProposal,undefined);
    assert.ok(direct.messages.at(-1).body.includes('## '));
    assert.ok(direct.messages.at(-1).body.includes('مكالمات:'));
    assert.ok(!direct.messages.at(-1).body.includes('Synthetic stale model claim'));
  }
  // Existing authenticated explicit starts remain compatible; the queue can be
  // absent in this fixture, so cron recovery remains the fallback.
  async function requestTask(skill,brief) {
    const before=await count();
    const started=await post({task:{action:'start',skill,brief}});
    const task=started.tasks.find(item=>item.id===started.taskId);
    assert.equal(task.role,skill);
    assert.equal(task.state,'queued');
    assert.equal(await count(),before+1);
    assert.ok(started.messages.at(-1).body.includes(task.id));
    return task.id;
  }
  const pulse=await requestTask('business-pulse','Fixture pulse');
  const followup=await requestTask('request-followup','Fixture followup');
  const failed=await requestTask('request-followup','Fixture failed attempt');
  const duplicateCount=await count();
  const repeated=await post({task:{action:'start',skill:'business-pulse',brief:'Fixture pulse'}});
  assert.equal(repeated.taskId,pulse);
  assert.equal(await count(),duplicateCount);
  const beforePollModel=modelCalls.length, beforePollTasks=await count(), beforePollMessages=(await state()).messages.length;
  // Simulate worker persistence; the real runner and production are untouched.
  await db.batch([
    db.prepare("UPDATE company_tasks SET state='review',result='Pulse fixture output: <unsafe-looking text>',touched=unixepoch() WHERE id=?").bind(pulse),
    db.prepare("UPDATE company_tasks SET state='review',result='Fixture followup result',touched=unixepoch() WHERE id=?").bind(followup),
    db.prepare("UPDATE company_tasks SET state='failed',failure_code='execution_timeout',touched=unixepoch() WHERE id=?").bind(failed),
  ]);
  for(let i=0;i<3;i++){
    const polled=await state();
    const first=polled.tasks.find(item=>item.id===pulse),second=polled.tasks.find(item=>item.id===followup);
    assert.equal(first.state,'review');assert.equal(first.result,'Pulse fixture output: <unsafe-looking text>');
    assert.equal(second.state,'review');assert.equal(second.result,'Fixture followup result');
    assert.equal(polled.tasks.find(item=>item.id===failed).state,'failed');
    assert.equal(polled.tasks.find(item=>item.id===failed).failure_code,'execution_timeout');
    assert.equal(polled.messages.length,beforePollMessages);
    assert.ok(!JSON.stringify(polled).includes('Private colleague result'));
    assert.ok(!JSON.stringify(polled).includes('Private other result'));
  }
  assert.equal(modelCalls.length,beforePollModel,'GET must not invoke the model');
  assert.equal(await count(),beforePollTasks,'GET must not queue/retry');
  assert.deepEqual((await state(employee)).tasks,[]);
  assert.ok(!(await state(colleague)).tasks.some(t=>t.id===pulse));
  assert.ok(!(await state(other)).tasks.some(t=>t.id===pulse));

  // A natural status question invokes the existing task_status tool; its exact
  // record is rendered even if the model emits the stale queued sentence.
  modelTool={name:'task_status',input:{id:pulse}};
  const status=await post({body:'فين النتيجة؟'});
  assert.ok(status.messages.at(-1).body.includes('Pulse fixture output: <unsafe-looking text>'));
  assert.ok(!status.messages.at(-1).body.includes('Synthetic stale model claim'));
  modelTool={name:'task_status',input:{id:failed}};
  const failure=await post({body:'حالة المتابعة؟'});
  assert.ok(failure.messages.at(-1).body.includes('execution_timeout'));
  assert.equal(await count(),beforePollTasks);
  modelTool={name:'task_status',input:{id:otherId}};
  const denied=await post({body:'Fixture unauthorized task status'});
  assert.ok(!JSON.stringify(denied).includes('Private other result'));
  const ambiguous=await post({body:'تمام'});
  assert.equal(await count(),beforePollTasks);
  assert.equal(ambiguous.taskProposal,undefined);
  await post({task:{action:'start',skill:'business-pulse',brief:'denied'}},employee,403);
  await post({task:{action:'start',skill:'nonexistent',brief:'unsupported'}},owner,400);
  assert.equal(await count(),beforePollTasks);

  // Execute the actual browser script included by the built Worker against
  // fetched API states; verify polling updates the card with identical chat IDs.
  const html=await (await request('/support',owner)).text();
  assert.ok(html.includes('id="tasks"'));
  const script=html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
  class Node {
    constructor(){this.children=[];this.textContent='';this.hidden=false;this.innerHTML='';}
    append(...children){this.children.push(...children)}
    replaceChildren(...children){this.children=children}
    addEventListener(){}
    querySelector(){return null}
    get rendered(){return this.textContent+this.children.map(node=>node.rendered).join('')}
  }
  const elements=Object.fromEntries(['log','form','body','send','tasks','proposal'].map(id=>[id,new Node()]));
  let poll, calls=0;
  await db.prepare("UPDATE company_tasks SET state='queued',result=NULL WHERE id=?").bind(pulse).run();
  vm.runInNewContext(script,{document:{getElementById:id=>elements[id],createElement:()=>new Node()},
    setInterval:fn=>{poll=fn}, fetch:async()=>{calls++;return request('/api/client/support',owner)}, location:{}});
  async function settle(predicate){for(let i=0;i<100&&!predicate();i++)await new Promise(r=>setTimeout(r,10));assert.ok(predicate());}
  await settle(()=>elements.log.rendered.includes(pulse));
  assert.ok(elements.log.rendered.includes('في الانتظار'));
  await db.prepare("UPDATE company_tasks SET state='review',result='Visible polling result <b>literal</b>' WHERE id=?").bind(pulse).run();
  poll();await settle(()=>elements.log.rendered.includes('Visible polling result <b>literal</b>'));
  assert.ok(elements.log.rendered.includes('فشلت المهمة'));
  const cardCount=elements.log.children.length;poll();await settle(()=>calls>=3);
  assert.equal(elements.log.children.length,cardCount);
  // Optional real-browser check using an installed Chromium. The route is
  // intercepted and fulfilled exclusively by the local built Worker.
  if(process.env.MIZAN_FIXTURE_CHROMIUM) {
    const {chromium}=await import('playwright');
    const browser=await chromium.launch({executablePath:process.env.MIZAN_FIXTURE_CHROMIUM,headless:true,args:['--no-sandbox']});
    try {
      const page=await browser.newPage();
      await page.route('**/*',async route=>{
        const target=new URL(route.request().url());
        if(target.origin!==origin){await route.abort();return}
        const response=await request(target.pathname+target.search,owner);
        await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
      });
      await db.prepare("UPDATE company_tasks SET state='queued',result=NULL WHERE id=?").bind(pulse).run();
      await page.goto(origin+'/support');
      const card=page.locator('#log article').filter({hasText:pulse});
      await card.getByText('في الانتظار',{exact:false}).waitFor();
      const modelBefore=modelCalls.length;
      await db.prepare("UPDATE company_tasks SET state='review',result='Real browser fixture output' WHERE id=?").bind(pulse).run();
      await card.getByText('Real browser fixture output',{exact:true}).waitFor({timeout:15000});
      assert.equal(await card.count(),1);
      await page.reload();
      await page.locator('#log article').filter({hasText:pulse}).getByText('Real browser fixture output',{exact:true}).waitFor();
      assert.equal(modelCalls.length,modelBefore);
      console.log('Chromium: automatic 5-second task card refresh and reopen passed');
    } finally {await browser.close()}
  }
  assert.deepEqual(unexpected,[]);
  console.log('Built support Worker: direct report, explicit start, two skills, historical links, live GET result/failure, exact status reads, tenant/conversation/role isolation, polling UI passed');
} finally {
  await mf?.dispose();
  rmSync(directory,{recursive:true,force:true});
}
