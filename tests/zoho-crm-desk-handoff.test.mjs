import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {importTs, SqliteD1} from './helpers/runtime.mjs';

const directory = mkdtempSync(join(tmpdir(), 'mizan-zoho-handoff-'));
const DB = new SqliteD1(join(directory, 'fixture.sqlite'));
const {default: worker} = await importTs('src/index.ts');
const {createSessionResponse} = await importTs('src/lib/auth.ts');
const {saveCallContact} = await importTs('src/lib/private-contact.ts');
const env = {DB, CONTACT_ENC_KEY:Buffer.alloc(32,42).toString('base64'),
  SESSION_SECRET:'synthetic-local-session-secret-32-characters'};
const origin = 'https://mizan-test.example';
const oauth = 'https://accounts.zoho.com/oauth/v2/token';
const crm = 'https://www.zohoapis.com/crm/v8/Leads/upsert';
const desk = 'https://desk.zoho.com/api/v1/tickets';
const config = {crm:{module:'Leads',external_id_field:'Mizan_Reference'},desk:{org_id:'123456',department_id:'234567'}};
const ids = {crm:'111111',desk:'222222'};
const writes = [];
const refreshes = [];
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const target = String(url);
  if (target === oauth) {
    refreshes.push(target);
    return Response.json({access_token:'fixture-token',expires_in:3600,api_domain:'https://www.zohoapis.com'});
  }
  assert.ok(target === crm || target === desk, 'Unexpected external request');
  assert.equal(init.method, 'POST');
  writes.push({target, headers:new Headers(init.headers), body:JSON.parse(init.body)});
  return target === crm
    ? Response.json({data:[{status:'success',code:'SUCCESS',details:{id:ids.crm}}]})
    : Response.json({id:ids.desk});
};

try {
  for (const file of ['schema.sql', ...Array.from({length:8}, (_,i) => 'migration-00'+(i+1)+'.sql')]) DB.apply(file);
  DB.apply('migration-008.sql');
  const cookie = {};
  for (const slug of ['test-business','other-business']) {
    await DB.prepare('INSERT INTO tenants(id,slug,name) VALUES(?,?,?)').bind(slug,slug,slug).run();
    const email = slug+'@example.test';
    await DB.prepare("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES(?,?,?,'fixture','clinic_admin')")
      .bind(slug,slug,email).run();
    cookie[slug] = (await createSessionResponse({id:slug,tenantSlug:slug,email,role:'clinic_admin'},env)).split(';')[0];
  }
  const request = (path, method, body, slug = 'test-business') => worker.fetch(new Request(origin+'/api/client/'+path,{
    method,headers:{Origin:origin,Cookie:cookie[slug],'Content-Type':'application/json'},body:JSON.stringify(body),
  }),env,{waitUntil(){}});
  const fixtureCredentials = {client_id:'fixture-client',client_secret:'fixture-secret',refresh_token:'fixture-refresh'};
  for (const service of ['crm','desk']) {
    const integration = 'integrations/zoho/'+service;
    const setup = await request(integration,'PUT',{region:'us',config:config[service],credentials:fixtureCredentials,share_contact:true});
    assert.equal(setup.status,200);
    assert.doesNotMatch(await setup.text(), /fixture-secret|fixture-refresh/);
    assert.equal((await request(integration+'/verify','POST',{})).status,200);
  }
  const connections = await DB.prepare('SELECT secret_enc FROM zoho_integrations ORDER BY service').all();
  assert.equal(connections.results.length,2);
  assert.doesNotMatch(JSON.stringify(connections), /fixture-secret|fixture-refresh|fixture-token/);
  assert.equal(refreshes.length,2);
  assert.equal(writes.length,0);

  for (const [service, session, intent] of [['crm','synthetic-sale','sales_inquiry'],['desk','synthetic-support','request_callback']]) {
    await DB.prepare("INSERT INTO call_sessions(id,tenant_slug,call_status,intent_id) VALUES (?,'test-business','active',?)").bind(session,intent).run();
    await saveCallContact(DB,'test-business',session,{name:'Synthetic Example',phone:'01000000000',email:'fixture@example.test'},env.CONTACT_ENC_KEY);
    await DB.prepare("UPDATE call_sessions SET call_status='completed', ended_at=unixepoch() WHERE id=? AND tenant_slug='test-business'")
      .bind(session).run();
    const path = 'sessions/'+session+'/zoho/'+service;
    const before = writes.length;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request(path,'POST',{confirm:true});
      assert.equal(response.status,200);
      const data = await response.json();
      assert.equal(data.external_id,ids[service]);
      if (attempt) assert.equal(data.replayed,true);
    }
    assert.equal(writes.length,before+1);
    const receipt = await DB.prepare('SELECT status,external_id FROM zoho_exports WHERE tenant_slug=? AND service=? AND session_id=?')
      .bind('test-business',service,session).first();
    assert.deepEqual(receipt,{status:'confirmed',external_id:ids[service]});
  }
  const [lead,ticket] = writes;
  assert.equal(lead.target,crm);
  assert.deepEqual(lead.body.duplicate_check_fields,['Mizan_Reference']);
  assert.match(lead.body.data[0].Mizan_Reference,/^mizan_[a-f0-9]{64}$/u);
  assert.deepEqual(lead.body.trigger,[]);
  assert.equal(ticket.target,desk);
  assert.equal(ticket.headers.get('orgId'),config.desk.org_id);
  assert.equal(ticket.body.departmentId,config.desk.department_id);
  console.log('PASS local Worker CRM and Desk US mock: encrypted configuration, one Lead and one ticket, confirmed replay');
} finally {
  globalThis.fetch = nativeFetch;
  rmSync(directory,{recursive:true,force:true});
}
