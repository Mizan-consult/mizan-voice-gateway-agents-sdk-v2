// Focused local proof of one dummy cellular test-call cycle:
// active call/contact -> close_session outcome -> owner-approved CRM/Desk
// exports -> repeated retry/receipt replay (exactly one provider write each)
// -> explicit completed/failed/callback/no-transfer classification -> tenant
// isolation and privacy-safe Glass Box evidence. Provider HTTP is mocked;
// no live Zoho, production resource, real caller or audio is used.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const actions = await bundleModule('src/lib/owner-actions.ts');
const {zohoApi} = await bundleModule('src/lib/zoho/api.ts');
const {executionEvidence} = await bundleModule('src/lib/glassbox-execution.ts');
const {glassboxApi} = await bundleModule('src/lib/glassbox.ts');
const {mobileCallEvidence} = await bundleModule('src/lib/glassbox-mobile.ts');
const {recordDeviceEvent} = await bundleModule('src/lib/voice-devices.ts');
const {processBackgroundMessage} = await bundleModule('src/lib/background.ts');
const {encryptPII} = await bundleModule('src/lib/crypto.ts');

const KEY = Buffer.from('b'.repeat(32)).toString('base64');
const {d1} = memoryDb();
const ENV = {DB: d1, CONTACT_ENC_KEY: KEY};
const SLUG = 'tenant-a', OTHER = 'tenant-b';
const SESSION = '11111111-1111-4111-8111-111111111111';
const FAILED = '22222222-2222-4222-8222-222222222222';
const CALLBACK = '33333333-3333-4333-8333-333333333333';
const PROVIDER_ERROR = '44444444-4444-4444-8444-444444444444';
const DEVICE = 'dv_' + crypto.randomUUID();
const now = () => Math.floor(Date.now() / 1000);
const NAME = 'أحمد محمد';
const PHONE = '01012345678';
const EMAIL = 'caller@example.test';
const SECRET_TRANSCRIPT = 'private transcript text 01012345678 caller@example.test';

d1.prepare(`INSERT INTO tenants(slug,name,status) VALUES(?, 'Tenant A', 'active'), (?, 'Tenant B', 'active')`)
  .bind(SLUG, OTHER).run();
d1.prepare(`INSERT INTO portal_users(id,tenant_slug,email,password_hash,role)
  VALUES('owner1',?, 'o1@example.test','x','super_admin'),('owner2',?, 'o2@example.test','x','super_admin')`)
  .bind(SLUG, OTHER).run();
d1.prepare(`INSERT INTO voice_devices(id,tenant_slug,label,secret_hash,status,created_at)
  VALUES(?,?, 'Test phone', 'not-used-in-this-test', 'active', unixepoch())`)
  .bind(DEVICE, SLUG).run();

const seedAdmission = (sessionId, state = 'closed') => d1.prepare(`INSERT INTO voice_admissions
  (session_id,tenant_slug,ip_key,created_at,expires_at,state) VALUES(?,?,?,?,?,?)`)
  .bind(sessionId, SLUG, 'device:' + DEVICE, now() - 30, state === 'connected' ? now() + 1500 : now() - 1, state).run();
const seedSession = async (sessionId, {status = 'active', endReason = null, handedOff = 0, ended = 0} = {}) => {
  d1.prepare(`INSERT INTO call_sessions(id,tenant_slug,call_status,started_at,ended_at,handed_off,end_reason)
    VALUES(?,?,?,?,?,?,?)`).bind(sessionId, SLUG, status, now() - 20, ended ? now() : null, handedOff, endReason).run();
  d1.prepare(`INSERT INTO call_contact_details(tenant_slug,session_id,details_enc) VALUES(?,?,?)`)
    .bind(SLUG, sessionId, await encryptPII(JSON.stringify({tenantSlug: SLUG, sessionId,
      name: NAME, phone: PHONE, email: EMAIL}), ENV)).run();
};

// Dummy active cellular call with a confirmed private contact form.
await seedSession(SESSION);
await seedAdmission(SESSION, 'connected');

const credentials = service => JSON.stringify({tenant: SLUG, service, region: 'us',
  client_id: 'client-id-123', client_secret: 'client-secret-123', refresh_token: 'refresh-token-123'});
const crmConfig = JSON.stringify({module: 'Leads', external_id_field: 'Mizan_Reference'});
const deskConfig = JSON.stringify({org_id: '200', department_id: '201'});
d1.prepare(`INSERT INTO zoho_integrations(tenant_slug,service,region,config_json,secret_enc,revision,enabled)
  VALUES(?,'crm','us',?,?, 'r1',1)`).bind(SLUG, crmConfig, await encryptPII(credentials('crm'), ENV)).run();
d1.prepare(`INSERT INTO zoho_integrations(tenant_slug,service,region,config_json,secret_enc,revision,enabled)
  VALUES(?,'desk','us',?,?, 'r1',1)`).bind(SLUG, deskConfig, await encryptPII(credentials('desk'), ENV)).run();
d1.prepare(`INSERT INTO zoho_owner_scopes(tenant_slug,service,region,organization_id,connection_revision,verified_by)
  VALUES(?,'crm','us','100','r1','owner1'),(?,'desk','us','200','r1','owner1')`).bind(SLUG, SLUG).run();

// Close the call through the real background close handler.
const closeJob = {type: 'end_session', tenantSlug: SLUG, sessionId: SESSION, occurredAt: now(),
  outcome: {intentId: 'book_appointment', intentResolved: true, handedOff: false,
    endReason: 'completed', totalTurns: 4, llmErrors: 0}};
await processBackgroundMessage(closeJob, ENV);
const closed = await d1.prepare(`SELECT call_status,end_reason,handed_off,end_reason AS reason
  FROM call_sessions WHERE tenant_slug=? AND id=?`).bind(SLUG, SESSION).first();
assert.deepEqual({call_status: closed.call_status, end_reason: closed.reason, handed_off: closed.handed_off},
  {call_status: 'completed', end_reason: 'completed', handed_off: 0});
// Redelivery of the close message is idempotent.
await processBackgroundMessage(closeJob, ENV);

// Mocked Zoho provider; records every request to assert exactly one write/service.
function provider() {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const href = String(url), method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    calls.push({href, method, headers});
    if (href === 'https://accounts.zoho.com/oauth/v2/token') {
      return Response.json({access_token: 'access-token-1234567890', expires_in: 3600, api_domain: 'https://www.zohoapis.com'});
    }
    if (href === 'https://www.zohoapis.com/crm/v8/org') {
      return Response.json({org: [{id: '100', type: 'production'}]});
    }
    if (href === 'https://www.zohoapis.com/crm/v8/Leads/upsert' && method === 'POST') {
      return Response.json({data: [{status: 'success', code: 'SUCCESS', details: {id: '555'}}]});
    }
    if (href === 'https://desk.zoho.com/api/v1/organizations/200') {
      return Response.json({id: '200'});
    }
    if (href === 'https://desk.zoho.com/api/v1/departments/201') {
      assert.equal(headers.get('orgId'), '200');
      return Response.json({id: '201', isEnabled: true});
    }
    if (href === 'https://desk.zoho.com/api/v1/tickets' && method === 'POST') {
      assert.equal(headers.get('orgId'), '200');
      return Response.json({id: '777', departmentId: '201'});
    }
    throw new Error('unexpected provider request ' + method + ' ' + href);
  };
  return {
    fetcher, calls,
    crmWrites: () => calls.filter(call => call.method === 'POST' && call.href.endsWith('/crm/v8/Leads/upsert')).length,
    deskWrites: () => calls.filter(call => call.method === 'POST' && call.href === 'https://desk.zoho.com/api/v1/tickets').length,
  };
}
const withFetch = async (fetcher, fn) => {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await fn(); } finally { globalThis.fetch = original; }
};
const ctx = role => ({slug: SLUG, role, channel: 'dashboard', sender: 'owner1',
  conversationId: 'owner:owner1', nowIso: new Date().toISOString()});
const ctxB = {slug: OTHER, role: 'platform_owner', channel: 'dashboard', sender: 'owner2',
  conversationId: 'owner:owner2', nowIso: new Date().toISOString()};

// Owner-approved CRM + Desk execution for the dummy call.
const live = provider();
const crmProposal = await actions.proposeOwnerExport(ENV, ctx('platform_owner'), 'crm', SESSION);
const crmConfirmed = await withFetch(live.fetcher, () =>
  actions.resolveOwnerApproval(ENV, ctx('platform_owner'), `/confirm ${crmProposal.proposal.id}`));
assert.match(crmConfirmed, /تم التنفيذ وإيصال المزود المسجل: 555/u);
const deskProposal = await actions.proposeOwnerExport(ENV, ctx('platform_owner'), 'desk', SESSION);
const deskConfirmed = await withFetch(live.fetcher, () =>
  actions.resolveOwnerApproval(ENV, ctx('platform_owner'), `/confirm ${deskProposal.proposal.id}`));
assert.match(deskConfirmed, /تم التنفيذ وإيصال المزود المسجل: 777/u);
assert.equal(live.crmWrites(), 1, 'one CRM record');
assert.equal(live.deskWrites(), 1, 'one Desk record');

// Retrying the owner approval replays the saved receipt, not a new write.
const crmAgain = await withFetch(live.fetcher, () =>
  actions.resolveOwnerApproval(ENV, ctx('platform_owner'), `/confirm ${crmProposal.proposal.id}`));
const deskAgain = await withFetch(live.fetcher, () =>
  actions.resolveOwnerApproval(ENV, ctx('platform_owner'), `/confirm ${deskProposal.proposal.id}`));
assert.match(crmAgain, /حالة الطلب: confirmed/u);
assert.match(deskAgain, /حالة الطلب: confirmed/u);

// Retrying the export endpoints also replays durable receipts without provider writes.
const replay = async service => zohoApi(new Request(
  `https://portal.example/api/client/sessions/${SESSION}/zoho/${service}`,
  {method: 'POST', headers: {Origin: 'https://portal.example', 'Content-Type': 'application/json'},
    body: JSON.stringify({confirm: true})}), ENV, SLUG, 'super_admin', live.fetcher, 'owner1');
for (const [service, id] of [['crm', '555'], ['desk', '777']]) {
  const response = await replay(service);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {status: 'confirmed', external_id: id, replayed: true});
}
assert.equal(live.crmWrites(), 1, 'CRM retry did not duplicate the provider record');
assert.equal(live.deskWrites(), 1, 'Desk retry did not duplicate the provider record');
const exports = await d1.prepare(`SELECT service,status,external_id FROM zoho_exports
  WHERE tenant_slug=? AND session_id=? ORDER BY service`).bind(SLUG, SESSION).all();
assert.deepEqual(exports.results.map(row => ({...row})), [
  {service: 'crm', status: 'confirmed', external_id: '555'},
  {service: 'desk', status: 'confirmed', external_id: '777'},
]);
assert.equal(await d1.prepare(`SELECT COUNT(*) AS n FROM zoho_exports WHERE session_id=?`).bind(CALLBACK).first().then(row => row.n), 0);

// --- explicit outcome classification and callback vs transfer ------------
const failed = await mobileCallEvidenceFor(FAILED, async () => {
  await seedSession(FAILED, {status: 'abandoned', ended: 1});
  await seedAdmission(FAILED);
});
assert.equal(failed.outcome_classification.state, 'failed');
assert.equal(failed.outcome_classification.transfer_verified, false);

const callback = await mobileCallEvidenceFor(CALLBACK, async () => {
  await seedSession(CALLBACK, {status: 'completed', ended: 1, handedOff: 1, endReason: 'handoff'});
  await seedAdmission(CALLBACK);
  assert.equal(await recordDeviceEvent(d1, {id: DEVICE, tenant_slug: SLUG}, {
    eventId: 'evt-callback-request', type: 'handoff_requested', sessionId: CALLBACK,
    outcome: 'human_required', detail: 'callback_only_no_live_transfer',
  }), 'accepted');
});
assert.equal(callback.outcome_classification.state, 'callback');
assert.equal(callback.outcome_classification.callback_requested, true);
assert.equal(callback.outcome_classification.transfer_status, 'not_implemented');
assert.equal(callback.outcome_classification.transfer_verified, false);
assert.equal(callback.human_transfer, 'not_implemented');
assert.notEqual(callback.outcome_classification.state, 'transfer');

const providerFailure = await mobileCallEvidenceFor(PROVIDER_ERROR, async () => {
  await seedAdmission(PROVIDER_ERROR);
  assert.equal(await recordDeviceEvent(d1, {id: DEVICE, tenant_slug: SLUG}, {
    eventId: 'evt-provider-failure', type: 'provider_error', sessionId: PROVIDER_ERROR,
    outcome: 'socket', detail: 'socket_failure',
  }), 'accepted');
});
assert.equal(providerFailure.outcome_classification.state, 'failed');
assert.equal(providerFailure.outcome_classification.basis, 'device_events');

// Main call evidence contains no free-form detail/outcome and no caller audio.
assert.equal(await recordDeviceEvent(d1, {id: DEVICE, tenant_slug: SLUG}, {
  eventId: 'evt-main-answered', type: 'call_answered', sessionId: SESSION,
  outcome: 'connected ' + PHONE, detail: `${NAME} ${EMAIL} ${SECRET_TRANSCRIPT}`,
}), 'accepted');
const completed = await mobileCallEvidence(d1, SLUG, SESSION);
assert.equal(completed.channel, 'cellular');
assert.equal(completed.outcome_classification.state, 'completed');
assert.equal(completed.outcome_classification.callback_requested, false);
assert.equal(completed.outcome_classification.transfer_status, 'not_implemented');
assert.equal(completed.outcome_classification.transfer_verified, false);
assert.equal(completed.outcome_classification.business_action_verified, false);
assert.equal(completed.human_transfer, 'not_implemented');
assert.equal(completed.server_outcome.end_reason, 'agent_reported_completed');
assert.equal(completed.events.some(event => event.type === 'call_answered'), true);
assert.equal(completed.events.every(event => Object.keys(event).sort().join(',') === 'callback_reviewed_at,created_at,type'), true);
assert.equal(JSON.stringify(completed).includes(NAME), false);
assert.equal(JSON.stringify(completed).includes(PHONE), false);
assert.equal(JSON.stringify(completed).includes(EMAIL), false);
assert.equal(JSON.stringify(completed).includes(SECRET_TRANSCRIPT), false);

// --- tenant isolation -----------------------------------------------------
assert.deepEqual(await actions.ownerActionStatus(ENV, ctxB, crmProposal.proposal.id), {status: 'not_found'});
assert.match(await actions.resolveOwnerApproval(ENV, ctxB, `/confirm ${crmProposal.proposal.id}`), /مش موجود في حسابك/u);
const foreignEvidence = await executionEvidence({DB: d1}, {id: 'owner2', tenantSlug: OTHER, role: 'super_admin'}, true, null, {kind: 'tool'});
assert.equal(foreignEvidence.events.some(event => event.customer_scope === SESSION || event.provider?.receipt_id === '555' || event.provider?.receipt_id === '777'), false);
const foreignMobile = await mobileCallEvidence(d1, OTHER, SESSION);
assert.equal(foreignMobile.channel, 'unknown');
assert.equal(foreignMobile.device, null);
assert.equal(foreignMobile.events, null);

// --- Glass Box execution + call detail are privacy-safe -------------------
const evidence = await executionEvidence({DB: d1}, {id: 'owner1', tenantSlug: SLUG, role: 'super_admin'}, true, null, {kind: 'tool'});
const crmEvent = evidence.events.find(event => event.operation === 'tool.crm.export' && event.provider?.receipt_id === '555');
const deskEvent = evidence.events.find(event => event.operation === 'tool.desk.export' && event.provider?.receipt_id === '777');
for (const event of [crmEvent, deskEvent]) {
  assert.ok(event, 'export event recorded');
  assert.equal(event.status, 'succeeded');
  assert.equal(event.provider.state, 'confirmed');
  assert.equal(event.tenant_scope, SLUG);
  assert.deepEqual(event.result_refs, [event.provider.receipt_id]);
}
const evidenceJson = JSON.stringify(evidence);
for (const sensitive of [NAME, PHONE, EMAIL, SECRET_TRANSCRIPT]) {
  assert.equal(evidenceJson.includes(sensitive), false, 'evidence leaks ' + sensitive);
}
for (const event of evidence.events) {
  assert.equal(Object.keys(event).includes('arguments'), false);
  assert.equal(Object.keys(event).includes('result'), false);
  assert.equal(Object.keys(event).includes('transcript'), false);
  assert.equal(Object.keys(event).includes('audio'), false);
}

const glass = await glassboxApi(new Request(
  `https://portal.example/api/admin/glassbox?tenant=${SLUG}&kind=call&id=${SESSION}`),
ENV, {id: 'owner1', tenantSlug: SLUG, role: 'super_admin'}, true);
assert.equal(glass.status, 200);
const detail = await glass.json();
assert.equal(detail.mobile_gateway.outcome_classification.state, 'completed');
assert.equal(detail.mobile_gateway.human_transfer, 'not_implemented');
assert.equal(detail.availability.call_record, 'metadata_only_transcript_disabled');
assert.equal(detail.conversation, null);
assert.equal(detail.operations.some(operation => operation.category === 'contact_record' && operation.receipt_ref === '555' && operation.state === 'verified'), true);
assert.equal(detail.operations.some(operation => operation.category === 'support_record' && operation.receipt_ref === '777' && operation.state === 'verified'), true);
assert.equal(detail.mobile_gateway.events.every(event => !('outcome' in event) && !('detail' in event)), true);
const detailJson = JSON.stringify(detail);
for (const sensitive of [NAME, PHONE, EMAIL, SECRET_TRANSCRIPT]) {
  assert.equal(detailJson.includes(sensitive), false, 'Glass Box detail leaks ' + sensitive);
}
assert.equal(detail.conversation, null);
assert.equal(detail.mobile_gateway.events.every(event => Object.keys(event).sort().join(',') === 'callback_reviewed_at,created_at,type'), true);

async function mobileCallEvidenceFor(sessionId, setup) {
  await setup();
  return mobileCallEvidence(d1, SLUG, sessionId);
}

console.log('dummy call cycle CRM/Desk: one record each, retries replay, outcomes separated, privacy-safe');
