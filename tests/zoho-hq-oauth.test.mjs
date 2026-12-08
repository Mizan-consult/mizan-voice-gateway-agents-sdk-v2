import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {importTs, SqliteD1} from './helpers/runtime.mjs';

const root = mkdtempSync(join(tmpdir(),'mizan-hq-oauth-'));
const DB = new SqliteD1(join(root,'fixture.sqlite'));
const {chromium,expect} = await import('@playwright/test');
const {default:worker} = await importTs('src/index.ts');
const {createSessionResponse} = await importTs('src/lib/auth.ts');
const {decryptPII} = await importTs('src/lib/crypto.ts');
const {saveCallContact} = await importTs('src/lib/private-contact.ts');
const {executeTenantBusinessAction} = await importTs('src/lib/conversation-manager/db.ts');
const {syncSessionContact} = await importTs('src/lib/zoho/api.ts');
const host = 'https://www.mizanconsult.com';
const path = '/api/client/integrations/zoho/crm/oauth';
const redirect = host + path + '/callback';
const env = {DB,SESSION_SECRET:'synthetic-local-session-secret-with-length',CONTACT_ENC_KEY:Buffer.alloc(32,27).toString('base64'),
  ZOHO_CRM_OAUTH_CLIENT_ID:'synthetic-client-id',ZOHO_CRM_OAUTH_CLIENT_SECRET:'synthetic-client-secret',
  ZOHO_CRM_OAUTH_REDIRECT_URI:redirect};
env.ASSETS = {fetch(request) {
  const path = new URL(request.url).pathname;
  const file = 'public'+path;
  if (!/^\/(css|js|brand)\/[a-z0-9.-]+$/iu.test(path) || !existsSync(file)) return new Response(null,{status:404});
  return new Response(readFileSync(file),{headers:{'Content-Type':path.endsWith('.css')?'text/css':path.endsWith('.js')?'text/javascript':'image/webp'}});
}};
const codes = {valid:'test-code-valid', incomplete:'test-code-no-refresh', wrongDomain:'test-code-wrong-domain', unreachable:'test-code-network-failure', redirected:'test-code-redirected'};
const provider = {exchanges:0,refreshes:0,writes:0};
const originalFetch = globalThis.fetch;
globalThis.fetch = async function (url,init) {
  if (String(url) === 'https://www.zohoapis.com/crm/v8/Leads/upsert') {
    provider.writes++;
    assert.equal(init.redirect,'manual');
    assert.equal(init.method,'POST');
    const payload = JSON.parse(init.body);
    assert.deepEqual(payload.duplicate_check_fields,['Mizan_Reference']);
    assert.match(payload.data[0].Mizan_Reference,/^mizan_[a-f0-9]{64}$/u);
    return Response.json({data:[{status:'success',code:'SUCCESS',details:{id:'111111'}}]});
  }
  assert.equal(String(url),'https://accounts.zoho.com/oauth/v2/token');
  assert.equal(init.redirect,'manual');
  const fields = new URLSearchParams(init.body);
  assert.equal(fields.get('client_secret'),env.ZOHO_CRM_OAUTH_CLIENT_SECRET);
  if (fields.get('grant_type') === 'refresh_token') {
    provider.refreshes++;
    assert.equal(fields.get('refresh_token'),'synthetic-refresh-token');
    return Response.json({access_token:'synthetic-verified-token',expires_in:3600,api_domain:'https://www.zohoapis.com'});
  }
  assert.equal(this,globalThis);
  provider.exchanges++;
  assert.equal(fields.get('grant_type'),'authorization_code');
  assert.equal(fields.get('redirect_uri'),redirect);
  if (fields.get('code') === codes.redirected) return Response.redirect('https://example.test/token',307);
  if (fields.get('code') === codes.unreachable) throw new Error('synthetic-client-secret');
  return Response.json({
    access_token:'synthetic-access-token',
    ...(fields.get('code') === codes.incomplete ? {} : {refresh_token:'synthetic-refresh-token'}),
    api_domain:fields.get('code') === codes.wrongDomain ? 'https://www.zohoapis.eu' : 'https://www.zohoapis.com',
  });
};
const send = (suffix, {cookie='',method='POST',body={},origin=host,config=env}={}) => worker.fetch(
  new Request(host+suffix,{method,headers:{'Content-Type':'application/json',Cookie:cookie,Origin:origin},
    ...(method==='GET'?{}:{body:JSON.stringify(body)})}), config, {waitUntil(){}});
const secrets = /synthetic-(?:client-secret|refresh-token|access-token|verified-token)/u;

try {
  for (const file of ['schema.sql', ...Array.from({length:8},(_,i)=>'migration-00'+(i+1)+'.sql')]) DB.apply(file);
  for (const tenant of ['mizan-hq','elsewhere']) await DB.prepare('INSERT INTO tenants(id,slug,name) VALUES(?,?,?)').bind(tenant,tenant,tenant).run();
  const legacy = process.env.MIZAN_TEST_LEGACY_OAUTH === '1';
  const oldRow = {state_hash:'old-state',tenant_slug:'mizan-hq',actor_id:'admin',config_json:'{}',expires_at:4102444800};
  if (legacy) {
    await DB.prepare(`CREATE TABLE zoho_oauth_states (
      state_hash TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, actor_id TEXT NOT NULL,
      config_json TEXT NOT NULL, expires_at INTEGER NOT NULL, UNIQUE(tenant_slug, actor_id)
    )`).run();
    await DB.prepare('INSERT INTO zoho_oauth_states VALUES(?,?,?,?,?)').bind(...Object.values(oldRow)).run();
  }
  DB.apply('migration-016.sql');
  DB.apply('migration-016.sql');
  assert.deepEqual((await DB.prepare('PRAGMA table_info(zoho_oauth_states_v2)').all()).results.map(column=>column.name),
    ['state_hash','tenant_slug','actor_id','session_hash','client_hash','expires_at']);
  const makeUser = async (id,tenantSlug,role) => {
    const email = id+'@example.test';
    await DB.prepare("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES(?,?,?,'fixture',?)")
      .bind(id,tenantSlug,email,role).run();
    return {id,tenantSlug,email,role};
  };
  const owner = await makeUser('owner','mizan-hq','super_admin');
  const admin = await makeUser('admin','mizan-hq','clinic_admin');
  const employee = await makeUser('employee','mizan-hq','employee');
  const outsider = await makeUser('outsider','elsewhere','clinic_admin');
  const login = async user => (await createSessionResponse(user,env)).split(';')[0];
  const [ownerCookie,adminCookie,employeeCookie,outsiderCookie,otherAdminSession] =
    await Promise.all([owner,admin,employee,outsider,admin].map(login));
  const start = cookie => send(path+'/start',{cookie,body:{share_contact:true}});
  const complete = (cookie,state,changes={}) => send(path+'/complete',{cookie,body:{state,code:codes.valid,...changes}});
  const newState = async cookie => {
    const response = await start(cookie);
    assert.equal(response.status,200);
    const payload = await response.text();
    assert.doesNotMatch(payload,secrets);
    const url = new URL(JSON.parse(payload).authorization_url);
    assert.equal(url.origin,'https://accounts.zoho.com');
    assert.equal(url.searchParams.get('redirect_uri'),redirect);
    assert.equal(url.searchParams.get('access_type'),'offline');
    assert.match(url.searchParams.get('scope'),/^ZohoCRM\.modules\.leads\./u);
    return url.searchParams.get('state');
  };

  assert.equal((await start('')).status,401);
  assert.equal((await start(employeeCookie)).status,403);
  assert.equal((await start(outsiderCookie)).status,403);
  assert.equal((await send(path+'/start',{cookie:ownerCookie,body:{share_contact:true},origin:'https://outside.example'})).status,403);
  assert.equal((await send(path+'/start',{cookie:ownerCookie})).status,400);
  assert.equal((await send(path+'/start',{cookie:ownerCookie,body:{share_contact:true},config:{...env,ZOHO_CRM_OAUTH_REDIRECT_URI:undefined}})).status,503);
  const page = await send(path+'/callback?state=synthetic-sensitive-query&code=synthetic-query-code',{method:'GET'});
  assert.equal(page.status,200);
  assert.equal(page.headers.get('Referrer-Policy'),'no-referrer');
  const html = await page.text();
  assert.doesNotMatch(html,/synthetic-sensitive-query|synthetic-query-code/u);
  assert.match(html,/history\.replaceState/u);
  assert.match(html,/location\.replace\("\/client#zoho"\)/u);

  const cancelled = await newState(ownerCookie);
  assert.equal((await complete(ownerCookie,cancelled,{cancelled:true,code:null})).status,200);
  assert.equal((await complete(ownerCookie,cancelled)).status,409);
  const expired = await newState(adminCookie);
  await DB.prepare('UPDATE zoho_oauth_states_v2 SET expires_at=unixepoch()-1').run();
  assert.equal((await complete(adminCookie,expired)).status,409);
  const scoped = await newState(adminCookie);
  assert.equal((await complete(otherAdminSession,scoped)).status,409);
  assert.equal((await complete(ownerCookie,scoped)).status,409);
  assert.equal((await complete(outsiderCookie,scoped)).status,403);
  await DB.prepare("UPDATE portal_users SET role='employee' WHERE id='admin'").run();
  assert.equal((await complete(adminCookie,scoped)).status,403);
  await DB.prepare("UPDATE portal_users SET role='clinic_admin' WHERE id='admin'").run();
  assert.equal(provider.exchanges,0);
  assert.equal((await complete(adminCookie,scoped,{code:codes.incomplete})).status,502);
  assert.equal((await complete(adminCookie,scoped)).status,409);
  assert.equal((await complete(adminCookie,await newState(adminCookie),{code:codes.wrongDomain})).status,502);
  const redirected = await newState(adminCookie);
  const rejectedRedirect = await complete(adminCookie,redirected,{code:codes.redirected});
  assert.equal(rejectedRedirect.status,502);
  assert.deepEqual(await rejectedRedirect.json(),{error:'zoho_oauth_exchange_failed'});
  assert.equal((await complete(adminCookie,redirected)).status,409);
  const unreachable = await newState(adminCookie);
  const originalWarn = console.warn;
  const events = [];
  console.warn = (...args) => events.push(args);
  try {
    const failed = await complete(adminCookie,unreachable,{code:codes.unreachable});
    assert.equal(failed.status,503);
    assert.deepEqual(await failed.json(),{error:'zoho_oauth_unavailable'});
    assert.deepEqual(events,[['zoho_crm_oauth_completion_failed',{stage:'exchange_code',failure:'unexpected'}]]);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal((await complete(adminCookie,unreachable)).status,409);
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM zoho_integrations').first()).n,0);

  const state = await newState(ownerCookie);
  const replies = await Promise.all([complete(ownerCookie,state),complete(ownerCookie,state)]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  for (const result of replies) assert.doesNotMatch(await result.text(),secrets);
  assert.equal(provider.exchanges,5);
  const row = await DB.prepare("SELECT config_json,secret_enc FROM zoho_integrations WHERE tenant_slug='mizan-hq' AND service='crm'").first();
  assert.deepEqual(JSON.parse(row.config_json),{module:'Leads',external_id_field:'Mizan_Reference'});
  assert.doesNotMatch(row.secret_enc,secrets);
  assert.equal(JSON.parse(await decryptPII(row.secret_enc,env)).refresh_token,'synthetic-refresh-token');
  const integration = '/api/client/integrations/zoho/crm';
  const status = await send(integration,{cookie:adminCookie,method:'GET'});
  assert.equal(status.status,200);
  assert.doesNotMatch(await status.text(),secrets);
  const verified = await send(integration+'/verify',{cookie:adminCookie});
  assert.equal(verified.status,200);
  assert.doesNotMatch(await verified.text(),secrets);
  assert.equal(provider.refreshes,1);

  const session = 'synthetic-hq-lead';
  await DB.prepare("INSERT INTO call_sessions(id,tenant_slug,call_status) VALUES (?,'mizan-hq','active')").bind(session).run();
  const contact = {name:'Synthetic Example',phone:'01012345678',email:'fixture@example.test'};
  await saveCallContact(DB,'mizan-hq',session,contact,env.CONTACT_ENC_KEY);
  const exportPath = '/api/client/sessions/'+session+'/zoho/crm';
  for (let i=0;i<2;i++) assert.equal((await send(exportPath,{cookie:ownerCookie,body:{confirm:true}})).status,200);
  assert.equal(provider.writes,1);

  assert.equal((await send(integration,{cookie:ownerCookie,method:'DELETE'})).status,200);
  const action = {db:DB,tenantSlug:'mizan-hq',sessionId:session,action:'request_callback',
    slots:{...contact,topic:'Synthetic callback'},idempotencyKey:'synthetic-key',contactEncKey:env.CONTACT_ENC_KEY};
  for (let i=0;i<2;i++) {
    assert.equal((await executeTenantBusinessAction(action)).ok,true);
    assert.equal(await syncSessionContact(env,'mizan-hq',session),null);
  }
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM client_queries WHERE tenant_id='mizan-hq'").first()).n,1);
  assert.equal(provider.writes,1);
  if (process.env.MIZAN_TEST_CHROMIUM) {
    const browser = await chromium.launch({headless:true,executablePath:process.env.MIZAN_TEST_CHROMIUM});
    try {
      const context = await browser.newContext();
      await context.addInitScript(() => localStorage.setItem('mizan_onboarding_done_client','1'));
      await context.addCookies([{name:'__Host-mizan_session',value:ownerCookie.slice(ownerCookie.indexOf('=')+1),
        url:host,httpOnly:true,secure:true,sameSite:'Strict'}]);
      let callbackCookie, completionCookie;
      await context.route('**/*',async route => {
        const input = route.request();
        const url = new URL(input.url());
        if (url.origin === 'https://accounts.zoho.com' && url.pathname === '/oauth/v2/auth') {
          const target = new URL(redirect);
          target.search = new URLSearchParams({state:url.searchParams.get('state'),code:codes.valid,location:'us'}).toString();
          return route.fulfill({status:200,contentType:'text/html',body:`<a href="${target.href.replaceAll('&','&amp;')}">Approve test grant</a>`});
        }
        if (url.origin !== host) return route.abort();
        const requestHeaders = await input.allHeaders();
        if (url.pathname === path+'/callback') callbackCookie = requestHeaders.cookie;
        if (url.pathname === path+'/complete') completionCookie = requestHeaders.cookie;
        const response = await worker.fetch(new Request(url,{method:input.method(),headers:requestHeaders,
          body:input.postDataBuffer() ?? undefined}),env,{waitUntil(){}});
        await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),
          body:Buffer.from(await response.arrayBuffer())});
      });
      const page = await context.newPage();
      await page.goto(host+'/client#zoho');
      const tour = page.locator('#mz-tour-close-btn');
      if (await tour.isVisible()) await tour.click();
      const button = page.getByRole('button',{name:'ربط Zoho CRM',exact:true});
      await expect(button).toBeVisible();
      await button.click();
      await expect(page.locator('#zoho-status')).toContainText('أكد مشاركة بيانات التواصل');
      await page.locator('#zoho-share').check();
      await button.click();
      await page.getByRole('link',{name:'Approve test grant'}).click();
      await expect(page.locator('#zoho-status')).toContainText('Zoho CRM مربوط');
      assert.equal(page.url(),host+'/client#zoho');
      assert.ok(!callbackCookie,'Zoho cross-site return does not have the Strict cookie');
      assert.ok(completionCookie === ownerCookie,'same-origin completion binds the original portal session');
      assert.equal(provider.writes,1,'authorizing the app does not export a contact');
      console.log('PASS Chromium CRM button and cross-site callback with the Strict session');
    } finally {
      await browser.close();
    }
  }
  if (legacy) {
    assert.deepEqual(await DB.prepare('SELECT * FROM zoho_oauth_states').first(),oldRow);
    assert.deepEqual((await DB.prepare('PRAGMA table_info(zoho_oauth_states)').all()).results.map(column=>column.name),
      Object.keys(oldRow));
  } else {
    assert.equal(await DB.prepare("SELECT 1 FROM sqlite_master WHERE name='zoho_oauth_states'").first(),null);
  }
  console.log(`PASS additive OAuth state migration and Worker flow on ${legacy ? 'legacy' : 'fresh'} schema`);
  console.log('PASS HQ CRM OAuth via Worker: scope, same-session consume, cancellation, expiry, missing grant, encrypted link, verify, replay and disconnected local request');
} finally {
  globalThis.fetch = originalFetch;
  rmSync(root,{recursive:true,force:true});
}
