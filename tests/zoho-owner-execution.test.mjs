// End-to-end owner-confirmed Zoho execution with a mocked provider:
// proposal -> explicit approval -> provider write -> durable receipt, plus
// isolation, permissions, invalid input, failure/ambiguity, reconciliation and
// Glass Box evidence. Provider responses are mocked; nothing is live-tested.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const actions = await bundleModule('src/lib/owner-actions.ts');
const zoho = await bundleModule('src/lib/zoho/api.ts');
const {zohoApi} = zoho;
const {executionEvidence} = await bundleModule('src/lib/glassbox-execution.ts');
const {encryptPII} = await bundleModule('src/lib/crypto.ts');

const KEY = 'a'.repeat(64);
const ENV = {CONTACT_ENC_KEY: KEY};
const {d1} = memoryDb();
const SLUG = 'tenant-a', SESSION = 's1';
const refFor = async id => 'mizan_' + [...new Uint8Array(await crypto.subtle.digest('SHA-256',
  new TextEncoder().encode(JSON.stringify([SLUG, id]))))].map(b => b.toString(16).padStart(2, '0')).join('');
const REF_S3 = await refFor('s3');

d1.prepare(`INSERT INTO tenants(slug,name,status) VALUES('tenant-a','A','active'),('tenant-b','B','active')`).bind().run();
d1.prepare(`INSERT INTO portal_users(id,tenant_slug,email,password_hash,role)
  VALUES('owner1','tenant-a','o1@example.com','x','super_admin'),('owner2','tenant-b','o2@example.com','x','super_admin'),
  ('employee1','tenant-a','e1@example.com','x','employee')`).bind().run();
const seedSession = async id => {
  d1.prepare(`INSERT INTO call_sessions(id,tenant_slug,started_at) VALUES(?,'tenant-a',unixepoch())`).bind(id).run();
  d1.prepare(`INSERT INTO call_contact_details(tenant_slug,session_id,details_enc) VALUES('tenant-a',?,?)`)
    .bind(id, await encryptPII(JSON.stringify({tenantSlug: SLUG, sessionId: id, name: 'أحمد محمد',
      phone: '01012345678'}), ENV)).run();
};
await seedSession(SESSION);

const credentials = JSON.stringify({tenant: SLUG, service: 'crm', region: 'us',
  client_id: 'client-id-123', client_secret: 'client-secret-123', refresh_token: 'refresh-token-123'});
d1.prepare(`INSERT INTO zoho_integrations(tenant_slug,service,region,config_json,secret_enc,revision,enabled)
  VALUES('tenant-a','crm','us',?,?, 'r1',1)`).bind(JSON.stringify({module: 'Leads', external_id_field: 'Mizan_Reference'}),
  await encryptPII(credentials, ENV)).run();
d1.prepare(`INSERT INTO zoho_owner_scopes(tenant_slug,service,region,organization_id,connection_revision,verified_by)
  VALUES('tenant-a','crm','us','100','r1','owner1')`).bind().run();

const ctx = role => ({slug: SLUG, role, channel: 'dashboard', sender: 'owner1', conversationId: 'owner:owner1',
  nowIso: new Date().toISOString()});
const ctxB = {slug: 'tenant-b', role: 'platform_owner', channel: 'dashboard', sender: 'owner2',
  conversationId: 'owner:owner2', nowIso: new Date().toISOString()};

// Mocked Zoho provider. Records every request so duplicate writes are visible.
function provider({upsert = 'ok'} = {}) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const href = String(url);
    calls.push({href, method: init.method ?? 'GET'});
    if (href === 'https://accounts.zoho.com/oauth/v2/token') {
      return Response.json({access_token: 'access-token-1234567890', expires_in: 3600, api_domain: 'https://www.zohoapis.com'});
    }
    if (href === 'https://www.zohoapis.com/crm/v8/org') {
      return Response.json({org: [{id: '100', type: 'production'}]});
    }
    if (href === 'https://www.zohoapis.com/crm/v8/Leads/upsert') {
      if (upsert === 'network') throw new TypeError('network down');
      if (upsert === 'error') return new Response('{}', {status: 500});
      return Response.json({data: [{status: 'success', code: 'SUCCESS', details: {id: '555'}}]});
    }
    if (href === 'https://www.zohoapis.com/crm/v8/Leads/555') {
      return Response.json({data: [{id: '555', Mizan_Reference: REF_S3}]});
    }
    throw new Error('unexpected provider url ' + href);
  };
  return {fetcher, calls, writes: () => calls.filter(c => c.href.endsWith('/upsert')).length};
}

// The approval path uses the Worker's global fetch; the test swaps it for the
// mocked provider only around those calls.
const withFetch = async (fetcher, fn) => {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await fn(); } finally { globalThis.fetch = original; }
};

// --- success path ---------------------------------------------------------
const ok = provider();
const env = {DB: d1, CONTACT_ENC_KEY: KEY};
const proposal = await actions.proposeOwnerExport(env, ctx('platform_owner'), 'crm', SESSION);
assert.ok(proposal.proposal?.id, 'proposal saved');
assert.equal(proposal.proposal.state, 'awaiting_confirmation');

const confirmed = await withFetch(ok.fetcher, () => actions.resolveOwnerApproval(env, ctx('platform_owner'), `/confirm ${proposal.proposal.id}`));
assert.match(confirmed, /تم التنفيذ وإيصال المزود المسجل: 555/u);
const receipt = await d1.prepare(`SELECT status, external_id FROM zoho_exports WHERE tenant_slug=? AND service='crm'`)
  .bind(SLUG).first();
assert.deepEqual({status: receipt.status, external_id: receipt.external_id}, {status: 'confirmed', external_id: '555'});

// A second approval is a receipt replay, never a second provider write.
const again = await withFetch(ok.fetcher, () => actions.resolveOwnerApproval(env, ctx('platform_owner'), `/confirm ${proposal.proposal.id}`));
assert.match(again, /حالة الطلب: confirmed/u);
assert.equal(ok.writes(), 1, 'exactly one provider write');

// --- tenant isolation and permissions ------------------------------------
const statusB = await actions.ownerActionStatus(env, ctxB, proposal.proposal.id);
assert.deepEqual(statusB, {status: 'not_found'});
const foreign = await actions.resolveOwnerApproval(env, ctxB, `/confirm ${proposal.proposal.id}`);
assert.match(foreign, /مش موجود في حسابك/u);
assert.equal(await actions.resolveOwnerApproval(env, ctx('public_customer'), `/confirm ${proposal.proposal.id}`),
  'الأمر مش متاح للحساب ده.');
await assert.rejects(() => actions.proposeOwnerExport(env, ctx('public_customer'), 'crm', SESSION), /invalid_or_forbidden/u);
await assert.rejects(() => actions.proposeOwnerExport(env, ctx('platform_owner'), 'crm', 'missing-session'),
  /confirmed_session_contact_required/u);
await assert.rejects(() => actions.proposeOwnerExport(env, ctx('platform_owner'), 'billing', SESSION), /invalid_or_forbidden/u);

// --- connection revision change invalidates the approval -----------------
await seedSession('s2');
const proposal2 = await actions.proposeOwnerExport(env, ctx('platform_owner'), 'crm', 's2');
// A re-verified connection (new revision recorded for the scope) invalidates
// the old approval instead of executing it against new settings.
d1.prepare(`UPDATE zoho_integrations SET revision='r2' WHERE tenant_slug=? AND service='crm'`).bind(SLUG).run();
d1.prepare(`UPDATE zoho_owner_scopes SET connection_revision='r2' WHERE tenant_slug=? AND service='crm'`).bind(SLUG).run();
const changed = await withFetch(ok.fetcher, () => actions.resolveOwnerApproval(env, ctx('platform_owner'), `/confirm ${proposal2.proposal.id}`));
assert.match(changed, /إعدادات الربط اتغيرت/u);
d1.prepare(`UPDATE zoho_integrations SET revision='r1' WHERE tenant_slug=? AND service='crm'`).bind(SLUG).run();
d1.prepare(`UPDATE zoho_owner_scopes SET connection_revision='r1' WHERE tenant_slug=? AND service='crm'`).bind(SLUG).run();

// --- provider ambiguity is never auto-retried ---------------------------
const ambiguous = provider({upsert: 'network'});
await seedSession('s3');
const proposal3 = await actions.proposeOwnerExport(env, ctx('platform_owner'), 'crm', 's3');
const unconfirmed = await withFetch(ambiguous.fetcher, () => actions.resolveOwnerApproval(env, ctx('platform_owner'), `/confirm ${proposal3.proposal.id}`));
assert.match(unconfirmed, /التنفيذ غير مؤكد/u);
const pending = await d1.prepare(`SELECT status, external_id FROM zoho_exports WHERE session_id='s3'`).first();
assert.deepEqual({status: pending.status, external_id: pending.external_id}, {status: 'pending', external_id: null});
const replay = await withFetch(ambiguous.fetcher, () => actions.resolveOwnerApproval(env, ctx('platform_owner'), `/confirm ${proposal3.proposal.id}`));
assert.match(replay, /غير مؤكد|unconfirmed/u);
assert.equal(ambiguous.writes(), 1, 'no automatic provider replay');

// --- reconciliation verifies the remote record before confirming --------
const reconciled = await zohoApi(new Request('https://portal.example/api/client/sessions/s3/zoho/crm/reconcile', {
  method: 'POST', headers: {Origin: 'https://portal.example', 'Content-Type': 'application/json'},
  body: JSON.stringify({confirm: true, external_id: '555'}),
}), {...env, MIZAN_ACCOUNT_ORIGIN: undefined}, SLUG, 'super_admin', ambiguous.fetcher, 'owner1');
assert.equal(reconciled.status, 200);
assert.deepEqual(await reconciled.json(), {status: 'confirmed', external_id: '555'});

// --- explicit provider rejection: pending, never claimed as success -----
const rejected = provider({upsert: 'error'});
await seedSession('s4');
const proposal4 = await actions.proposeOwnerExport(env, ctx('platform_owner'), 'crm', 's4');
const rejectedMessage = await withFetch(rejected.fetcher, () => actions.resolveOwnerApproval(env, ctx('platform_owner'), `/confirm ${proposal4.proposal.id}`));
assert.match(rejectedMessage, /التنفيذ غير مؤكد/u);
const rejectedRow = await d1.prepare(`SELECT status, external_id FROM zoho_exports WHERE session_id='s4'`).first();
assert.deepEqual({status: rejectedRow.status, external_id: rejectedRow.external_id}, {status: 'pending', external_id: null});
assert.equal(rejected.writes(), 1);

// --- Glass Box evidence is derived from the durable receipt -------------
const evidence = await executionEvidence({DB: d1}, {id: 'owner1', tenantSlug: SLUG, role: 'super_admin'}, true, null, {kind: 'tool'});
const exportEvent = evidence.events.find(e => e.operation === 'tool.crm.export' && e.provider?.receipt_id === '555');
assert.ok(exportEvent, 'export event recorded');
assert.equal(exportEvent.status, 'succeeded');
assert.equal(exportEvent.provider.state, 'confirmed');
assert.equal(exportEvent.tenant_scope, SLUG);

console.log('zoho owner execution: ok');
