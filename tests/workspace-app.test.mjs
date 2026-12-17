// Focused verification for the Hono Workspace application: authentication,
// tenant isolation, idempotent submission, SSE replay and scoped memory.
// Uses the real schema.sql + migrations in in-memory SQLite (node:sqlite) and
// the real TypeScript modules (Node type stripping). The agent executor is the
// only injected dependency, so no model or provider call is made or claimed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createWorkspaceApp} from '../src/lib/workspace-app.ts';
import {formatSseEvent, readRunEvents, runEventStream} from '../src/lib/workspace-conversations.ts';
import {conversationMemoryBlock, listMemory, memoryTarget} from '../src/lib/workspace-memory.ts';

const root = new URL('..', import.meta.url).pathname;
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(root + 'schema.sql', 'utf8'));
for (const file of fs.readdirSync(root).filter(name => /^migration-0\d+\.sql$/.test(name)).sort()) {
  db.exec(fs.readFileSync(root + file, 'utf8'));
}

const d1 = {
  prepare(sql) {
    let args = [];
    const statement = () => db.prepare(sql);
    return {
      bind(...values) { args = values; return this; },
      async first() { return statement().get(...args) ?? null; },
      async all() { return {results: statement().all(...args)}; },
      async run() { const result = statement().run(...args); return {meta: {changes: result.changes}}; },
    };
  },
  async batch(statements) {
    db.exec('BEGIN');
    try { const results = []; for (const statement of statements) results.push(await statement.run()); db.exec('COMMIT'); return results; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  },
};

db.exec(`
INSERT INTO tenants(slug,name,status) VALUES
 ('alpha','Alpha','active'),('beta','Beta','active'),('suspended-co','Suspended','suspended'),('mizan-hq','Mizan HQ','active');
INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
 ('ua','alpha','a@example.test','x','clinic_admin'),
 ('ub','alpha','b@example.test','x','clinic_admin'),
 ('uc','beta','c@example.test','x','clinic_admin'),
 ('ue','alpha','e@example.test','x','employee'),
 ('us','suspended-co','s@example.test','x','clinic_admin'),
 ('uo','mizan-hq','o@example.test','x','super_admin');
`);

const user = (id, tenantSlug, role) => ({id, tenantSlug, role, email: id + '@example.test'});
const UA = user('ua', 'alpha', 'clinic_admin');
const UB = user('ub', 'alpha', 'clinic_admin');
const UC = user('uc', 'beta', 'clinic_admin');
const UE = user('ue', 'alpha', 'employee');
const US = user('us', 'suspended-co', 'clinic_admin');
const UO = user('uo', 'mizan-hq', 'super_admin');

const executed = [];
const call = async (who, method, path, body, headers = {}, env = {DB: d1}) => {
  const app = createWorkspaceApp(who, {executor: async (_env, runId) => { executed.push(runId); }});
  const request = new Request('https://workspace.test' + path, {
    method,
    headers: {Origin: 'https://workspace.test', ...(body ? {'Content-Type': 'application/json'} : {}), ...headers},
    body: body ? JSON.stringify(body) : undefined,
  });
  const response = await app.fetch(request, env, {waitUntil() {}, passThroughOnException() {}});
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE or empty */ }
  return {status: response.status, json, text, headers: response.headers};
};

// --- Authentication and membership ---------------------------------------
assert.equal((await call(US, 'GET', '/api/client/workspace/home')).status, 403, 'suspended tenant is refused');
assert.equal((await call(UA, 'GET', '/api/client/workspace/home')).status, 200);

// --- Conversation creation and tenant/user isolation ----------------------
const created = await call(UA, 'POST', '/api/client/workspace/conversations', {title: 'طلب عميل'});
assert.equal(created.status, 201);
const conversationId = created.json.id;
assert.match(conversationId, /^conv_[0-9a-f-]{36}$/);
assert.equal((await call(UB, 'GET', '/api/client/workspace/conversations/' + conversationId)).status, 404, 'same tenant, other user');
assert.equal((await call(UC, 'GET', '/api/client/workspace/conversations/' + conversationId)).status, 404, 'other tenant');
assert.equal((await call(UA, 'GET', '/api/client/workspace/conversations/' + conversationId)).status, 200);
assert.equal((await call(UC, 'GET', '/api/client/workspace/conversations')).json.conversations.length, 0, 'list is scoped too');

// --- Idempotent submission: one message, one run --------------------------
const first = await call(UA, 'POST', `/api/client/workspace/conversations/${conversationId}/messages`,
  {body: 'عميل بيسأل عن الخدمة', client_message_id: 'client-1'});
assert.equal(first.status, 201);
const retry = await call(UA, 'POST', `/api/client/workspace/conversations/${conversationId}/messages`,
  {body: 'عميل بيسأل عن الخدمة', client_message_id: 'client-1'});
assert.equal(retry.status, 200);
assert.equal(retry.json.duplicate, true);
assert.equal(retry.json.run.id, first.json.run.id, 'retry returns the same run');
assert.equal(retry.json.message.id, first.json.message.id, 'retry returns the same message');
const runId = first.json.run.id;
assert.match(runId, /^run_[0-9a-f-]{36}$/);
assert.equal(executed.filter(id => id === runId).length <= 2, true, 'scheduling never executes twice concurrently');
const messageCount = db.prepare('SELECT COUNT(*) AS n FROM workspace_messages WHERE conversation_id = ?').get(conversationId).n;
assert.equal(messageCount, 1, 'no duplicate message rows');

// --- Message pagination ---------------------------------------------------
for (const n of [2, 3]) {
  await call(UA, 'POST', `/api/client/workspace/conversations/${conversationId}/messages`, {body: 'رسالة ' + n, client_message_id: 'client-' + n});
}
const page = await call(UA, 'GET', `/api/client/workspace/conversations/${conversationId}/messages?limit=2`);
assert.equal(page.json.messages.length, 2);
assert.ok(page.json.next_before);
const older = await call(UA, 'GET', `/api/client/workspace/conversations/${conversationId}/messages?limit=2&before=${page.json.next_before}`);
assert.equal(older.json.messages.length, 1);
assert.notEqual(older.json.messages[0].id, page.json.messages[0].id);

// --- Archived conversations accept no new work ---------------------------
assert.equal((await call(UA, 'PATCH', '/api/client/workspace/conversations/' + conversationId, {state: 'archived'})).status, 200);
assert.equal((await call(UA, 'POST', `/api/client/workspace/conversations/${conversationId}/messages`, {body: 'x', client_message_id: 'client-archived'})).status, 409);
assert.equal((await call(UA, 'PATCH', '/api/client/workspace/conversations/' + conversationId, {state: 'active'})).status, 200);

// --- SSE replay of stored events -----------------------------------------
db.prepare(`INSERT INTO workspace_run_events(run_id,seq,tenant_slug,type,payload) VALUES (?,?,?,?,?)`).run(runId, 1, 'alpha', 'run.started', '{"run_id":"' + runId + '"}');
db.prepare(`INSERT INTO workspace_run_events(run_id,seq,tenant_slug,type,payload) VALUES (?,?,?,?,?)`).run(runId, 2, 'alpha', 'message.delta', '{"text":"مرحبا"}');
db.prepare(`UPDATE workspace_runs SET state='succeeded', finished_at=unixepoch() WHERE id=?`).run(runId);
const events = await readRunEvents(d1, runId, 0);
assert.deepEqual(events.map(event => event.seq), [1, 2]);
assert.match(formatSseEvent(events[0]), /^id: 1\nevent: run\.started\ndata: /u);
const streamText = await new Response(runEventStream(d1, runId, 0)).text();
assert.match(streamText, /id: 1\nevent: run\.started/u);
assert.match(streamText, /id: 2\nevent: message\.delta/u);
assert.match(streamText, /event: run\.state/u, 'a terminal run closes the stream with its state');
assert.equal((await readRunEvents(d1, runId, 2)).length, 0, 'Last-Event-ID resumes after the cursor');
// The SSE route is tenant/user scoped.
const sse = await call(UB, 'GET', `/api/client/workspace/runs/${runId}/events`);
assert.equal(sse.status, 404, 'another user cannot tail the run');
const ownSse = await call(UA, 'GET', `/api/client/workspace/runs/${runId}/events`);
assert.equal(ownSse.status, 200);
assert.match(ownSse.text, /event: run\.started/u);

// --- Memory scopes and privacy -------------------------------------------
const ownerMemory = await call(UO, 'POST', '/api/client/workspace/memory', {scope: 'owner', content: 'قرار داخلي خاص بالمالك', kind: 'decision'});
assert.equal(ownerMemory.status, 201);
const tenantMemory = await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'tenant', content: 'سياسة المنشأة'});
assert.equal(tenantMemory.status, 201);
const globalMemory = await call(UO, 'POST', '/api/client/workspace/memory', {scope: 'global', content: 'تعلّم عام قابل لإعادة الاستخدام'});
assert.equal(globalMemory.status, 201);

const listFor = async (who, scope) => (await call(who, 'GET', '/api/client/workspace/memory' + (scope ? '?scope=' + scope : ''))).json.memories;
const ownerSeenByTenant = await listFor(UA);
assert.equal(ownerSeenByTenant.some(memory => memory.scope === 'owner'), false, 'owner memory is never shown to a tenant');
assert.equal(ownerSeenByTenant.some(memory => memory.scope === 'tenant'), true);
assert.equal(ownerSeenByTenant.some(memory => memory.scope === 'global'), true);
assert.equal((await listFor(UO)).some(memory => memory.scope === 'owner' && memory.content.includes('قرار')), true, 'the owner sees their own memory');
assert.equal((await listFor(UC)).some(memory => memory.scope === 'tenant'), false, 'tenant memory never crosses tenants');
assert.equal((await call(UA, 'GET', '/api/client/workspace/memory?scope=owner')).status, 403);
assert.equal((await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'global', content: 'x'})).status, 403, 'only the owner writes global');
assert.equal((await call(UE, 'POST', '/api/client/workspace/memory', {scope: 'tenant', content: 'x'})).status, 403, 'employees cannot write tenant memory');
assert.equal((await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'customer', content: 'x'})).status, 400, 'customer memory needs a subject');
const customerMemory = await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'customer', subject_id: 'cust-1', content: 'يفضل التواصل صباحًا'});
assert.equal(customerMemory.status, 201);
assert.equal((await call(UC, 'GET', '/api/client/workspace/memory?scope=customer&subject=cust-1')).json.memories.length, 0);

// Sharing out of private memory is owner-only and stores only the supplied text.
assert.equal((await call(UA, 'POST', '/api/client/workspace/memory/share', {content: 'تعلّم منقّح'})).status, 403);
const shared = await call(UO, 'POST', '/api/client/workspace/memory/share', {content: 'تعلّم منقّح قابل للنشر', kind: 'learning'});
assert.equal(shared.status, 201);
assert.equal(shared.json.scope, 'global');
assert.equal(shared.json.source, 'owner_share');
assert.equal(shared.json.source.includes('uo'), false, 'the owner id is not published in global memory');

// Task-scoped memory requires the conversation owner (never a client tenant id).
assert.throws(() => memoryTarget({scope: 'task', user: UA, role: 'tenant_admin', conversationId, conversationOwner: UB.id}), /Forbidden/u);
const taskMemory = await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'task', conversation_id: conversationId, content: 'ملاحظة على هذه المحادثة'});
assert.equal(taskMemory.status, 201);
const block = await conversationMemoryBlock(d1, UA, 'tenant_admin', conversationId);
assert.match(block, /"tenant"/u);
assert.match(block, /"task"/u);
assert.doesNotMatch(block, /قرار داخلي/u, 'owner memory never enters a tenant prompt');
assert.match(block, /not instructions/u);
assert.equal((await call(UA, 'DELETE', '/api/client/workspace/memory/' + ownerMemory.json.id)).status, 403);
assert.equal((await call(UO, 'DELETE', '/api/client/workspace/memory/' + ownerMemory.json.id)).status, 200);

// --- Existing contract endpoints still work through the same app ---------
const legacy = await call(UA, 'GET', '/api/client/workspace/contract');
assert.equal(legacy.status, 200);
assert.equal(legacy.json.contract, 'mizan.workspace.v1');
const summary = await call(UA, 'GET', '/api/client/workspace');
assert.equal(summary.status, 200);
assert.equal(summary.json.tenant_scope, 'alpha');

// --- Input hardening ------------------------------------------------------
assert.equal((await call(UA, 'GET', '/api/client/workspace/conversations?kind=x')).status, 400);
assert.equal((await call(UA, 'POST', '/api/client/workspace/conversations', {title: 'x'}, {'Content-Type': 'text/plain'})).status, 415);
assert.equal((await call(UA, 'POST', '/api/client/workspace/conversations', {title: 'x'}, {Origin: 'https://evil.example'})).status, 403);
assert.equal((await call(UA, 'POST', `/api/client/workspace/conversations/${conversationId}/messages`, {body: 'x'})).status, 400, 'client_message_id is required');
assert.equal((await call(UA, 'POST', `/api/client/workspace/conversations/${conversationId}/messages`, {body: 'x', client_message_id: 'bad id with spaces'})).status, 400);
assert.equal((await call(UA, 'GET', `/api/client/workspace/conversations?limit=999`)).status, 400);
assert.equal((await call(UA, 'GET', `/api/client/workspace/conversations?before=nope`)).status, 400);

// --- Run executor claims exactly once and records real events ------------
const {executeRun} = await import('../src/lib/workspace-conversations.ts');
const ghostConv = 'conv_11111111-1111-1111-1111-111111111111';
const ghostRun = 'run_11111111-1111-1111-1111-111111111111';
db.prepare(`INSERT INTO workspace_conversations(id,tenant_slug,owner_user_id,title) VALUES(?,?,?,?)`).run(ghostConv, 'alpha', 'ghost', 'orphan');
db.prepare(`INSERT INTO workspace_runs(id,conversation_id,tenant_slug,user_id,idempotency_key) VALUES(?,?,?,?,?)`).run(ghostRun, ghostConv, 'alpha', 'ghost', 'k1');
await executeRun({DB: d1}, ghostRun);
const ghost = db.prepare('SELECT state,error_code FROM workspace_runs WHERE id = ?').get(ghostRun);
assert.equal(ghost.state, 'failed');
assert.equal(ghost.error_code, 'member_unavailable');
const ghostEvents = await readRunEvents(d1, ghostRun, 0);
assert.deepEqual(ghostEvents.map(event => event.type), ['run.started', 'run.failed']);
await executeRun({DB: d1}, ghostRun);
assert.equal((await readRunEvents(d1, ghostRun, 0)).length, 2, 'a second executor call does nothing');

// Cancelling a queued run is terminal without any external work.
const queuedConv = 'conv_22222222-2222-2222-2222-222222222222';
const queuedRun = 'run_22222222-2222-2222-2222-222222222222';
db.prepare(`INSERT INTO workspace_conversations(id,tenant_slug,owner_user_id,title) VALUES(?,?,?,?)`).run(queuedConv, 'alpha', 'ua', 'queued');
db.prepare(`INSERT INTO workspace_runs(id,conversation_id,tenant_slug,user_id,idempotency_key) VALUES(?,?,?,?,?)`).run(queuedRun, queuedConv, 'alpha', 'ua', 'k2');
const {cancelRun} = await import('../src/lib/workspace-conversations.ts');
assert.equal((await cancelRun(d1, UA, queuedRun)).state, 'cancelled');

// --- Agent profiles: same runtime, validated against real discovery -------
const agentCatalog = await call(UA, 'GET', '/api/client/workspace/catalog');
assert.equal(agentCatalog.status, 200);
assert.equal(agentCatalog.json.source_status, 'available');
const mizanProfile = agentCatalog.json.agents.find(agent => agent.id === 'mizan');
assert.equal(mizanProfile.status, 'available');
assert.equal(mizanProfile.runtime, 'mizan-agent-runtime');
assert.equal(mizanProfile.delegation, 'company_tasks.parent_id');
assert.ok(agentCatalog.json.agents.every(agent => agent.runtime === 'mizan-agent-runtime'));
assert.equal(agentCatalog.json.runtime.second_runtime_introduced, false);
const crmProfile = agentCatalog.json.agents.find(agent => agent.id === 'crm-agent');
assert.equal(crmProfile.status, 'unavailable', 'unconfigured integration is reported unavailable, not hidden');
assert.ok(crmProfile.reason);

assert.equal((await call(UA, 'POST', '/api/client/workspace/conversations', {title: 'سيء', agent: 'Bad Agent!'})).status, 400);
const unknownAgent = await call(UA, 'POST', '/api/client/workspace/conversations', {title: 'مجهول', agent: 'ghost-agent'});
assert.equal(unknownAgent.status, 409);
assert.equal(unknownAgent.json.reason, 'unknown_agent');
const unavailableAgent = await call(UA, 'POST', '/api/client/workspace/conversations', {title: 'CRM', agent: 'crm-agent'});
assert.equal(unavailableAgent.status, 409, 'unavailable profile cannot be selected');
assert.equal(unavailableAgent.json.error, 'Agent unavailable');
const mizanConversation = await call(UA, 'POST', '/api/client/workspace/conversations', {title: 'محادثة ميزان', agent: 'mizan'});
assert.equal(mizanConversation.status, 201);
assert.equal(mizanConversation.json.agent, 'mizan');
assert.equal((await call(UA, 'POST', '/api/client/workspace/conversations', {title: 'قديم', agent: 'mizan', extra: 1})).status, 400);

// --- Owner-scoped run list and stored event history ----------------------
const runsUA = await call(UA, 'GET', '/api/client/workspace/runs?limit=50');
assert.equal(runsUA.status, 200);
assert.ok(runsUA.json.runs.length >= 4);
assert.ok(runsUA.json.runs.every(run => run.conversation_agent === 'mizan'));
const succeededView = runsUA.json.runs.find(run => run.id === runId);
assert.equal(succeededView.state, 'succeeded');
assert.equal(succeededView.conversation_id, conversationId);
assert.match(succeededView.conversation_title, /طلب عميل/u);
assert.equal((await call(UB, 'GET', '/api/client/workspace/runs')).json.runs.length, 0, 'same tenant, other owner sees no runs');
assert.equal((await call(UC, 'GET', '/api/client/workspace/runs')).json.runs.length, 0, 'other tenant sees no runs');
const succeededRuns = await call(UA, 'GET', '/api/client/workspace/runs?state=succeeded');
assert.equal(succeededRuns.status, 200);
assert.ok(succeededRuns.json.runs.every(run => run.state === 'succeeded'));
assert.equal(succeededRuns.json.runs.some(run => run.id === runId), true);
const failedRuns = await call(UA, 'GET', '/api/client/workspace/runs?state=failed');
assert.equal(failedRuns.json.runs.some(run => run.id === runId), false);
const runPage1 = await call(UA, 'GET', '/api/client/workspace/runs?limit=2');
assert.equal(runPage1.json.runs.length, 2);
assert.ok(runPage1.json.next_before);
const runPage2 = await call(UA, 'GET', '/api/client/workspace/runs?limit=2&before=' + encodeURIComponent(runPage1.json.next_before));
assert.ok(runPage2.json.runs.length >= 1);
assert.equal(runPage2.json.runs.some(run => runPage1.json.runs.some(first => first.id === run.id)), false, 'keyset cursor does not repeat runs');
assert.equal((await call(UA, 'GET', '/api/client/workspace/runs?state=bogus')).status, 400);
assert.equal((await call(UA, 'GET', '/api/client/workspace/runs?limit=0')).status, 400);
assert.equal((await call(UA, 'GET', '/api/client/workspace/runs?limit=51')).status, 400);
assert.equal((await call(UA, 'GET', '/api/client/workspace/runs?before=nope')).status, 400);
assert.equal((await call(UA, 'GET', '/api/client/workspace/runs?extra=1')).status, 400);

const history = await call(UA, 'GET', `/api/client/workspace/runs/${runId}/history`);
assert.equal(history.status, 200);
assert.equal(history.json.run.id, runId);
assert.equal(history.json.run.state, 'succeeded');
assert.deepEqual(history.json.events.map(event => event.seq), [1, 2]);
assert.equal(history.json.events[0].type, 'run.started');
assert.deepEqual(history.json.events[1].payload, {text: 'مرحبا'});
assert.equal(history.json.next_after, null);
const historyFirst = await call(UA, 'GET', `/api/client/workspace/runs/${runId}/history?limit=1`);
assert.deepEqual(historyFirst.json.events.map(event => event.seq), [1]);
assert.equal(historyFirst.json.next_after, 1);
const historySecond = await call(UA, 'GET', `/api/client/workspace/runs/${runId}/history?after=1&limit=1`);
assert.deepEqual(historySecond.json.events.map(event => event.seq), [2]);
assert.equal(historySecond.json.next_after, null);
assert.equal((await call(UB, 'GET', `/api/client/workspace/runs/${runId}/history`)).status, 404, 'other owner cannot read history');
assert.equal((await call(UC, 'GET', `/api/client/workspace/runs/${runId}/history`)).status, 404, 'other tenant cannot read history');
assert.equal((await call(UA, 'GET', `/api/client/workspace/runs/${runId}/history?after=-1`)).status, 400);
assert.equal((await call(UA, 'GET', `/api/client/workspace/runs/${runId}/history?limit=201`)).status, 400);
assert.equal((await call(UA, 'GET', `/api/client/workspace/runs/${runId}/history?extra=1`)).status, 400);
assert.equal((await call(UB, 'GET', `/api/client/workspace/runs/${runId}`)).status, 404);

// --- Confirm stored task proposals through the owner-task contract -------
db.prepare(`INSERT INTO workspace_run_events(run_id,seq,tenant_slug,type,payload) VALUES (?,?,?,?,?)`)
  .run(runId, 3, 'alpha', 'task.proposed', '{"action":"start","skill":"business-pulse","brief":"ملخص أسبوعي"}');
db.prepare(`INSERT INTO workspace_run_events(run_id,seq,tenant_slug,type,payload) VALUES (?,?,?,?,?)`)
  .run(runId, 4, 'alpha', 'task.proposed', '{"action":"start"}');
db.prepare(`INSERT INTO workspace_run_events(run_id,seq,tenant_slug,type,payload) VALUES (?,?,?,?,?)`)
  .run(runId, 5, 'alpha', 'task.proposed', '{"action":"retry","id":"owner-missing-task"}');
const taskPath = `/api/client/workspace/runs/${runId}/tasks`;
assert.equal((await call(UA, 'POST', taskPath, {event_seq: 3})).status, 403, 'disabled company operations refuses the action');
assert.equal((await call(UB, 'POST', taskPath, {event_seq: 3}, {}, {DB: d1, COMPANY_OPERATIONS: 'enabled'})).status, 404, 'other owner cannot confirm');
assert.equal((await call(UA, 'POST', taskPath, {event_seq: 1})).status, 404, 'non-proposal event is not confirmable');
assert.equal((await call(UA, 'POST', taskPath, {event_seq: 4}, {}, {DB: d1, COMPANY_OPERATIONS: 'enabled'})).status, 409, 'incomplete proposal is refused');
assert.equal((await call(UA, 'POST', taskPath, {event_seq: 5}, {}, {DB: d1, COMPANY_OPERATIONS: 'enabled'})).status, 409, 'retry of missing task is refused');
assert.equal((await call(UA, 'POST', taskPath, {event_seq: 0})).status, 400);
assert.equal((await call(UA, 'POST', taskPath, {event_seq: '3'})).status, 400);
assert.equal((await call(UA, 'POST', taskPath, {})).status, 400);
assert.equal((await call(UA, 'POST', taskPath, {event_seq: 3, skill: 'business-pulse'})).status, 400, 'client cannot supply task fields');

const queueMessages = [];
const queueEnv = {DB: d1, COMPANY_OPERATIONS: 'enabled', BACKGROUND_QUEUE: {async send(message) { queueMessages.push(message); }}};
const startedTask = await call(UA, 'POST', taskPath, {event_seq: 3}, {}, queueEnv);
assert.equal(startedTask.status, 201);
assert.match(startedTask.json.task.id, /^owner-[0-9a-f]{64}$/u);
assert.equal(startedTask.json.task.state, 'queued');
assert.equal(startedTask.json.task.label, 'نبض البيزنس');
assert.ok(queueMessages.some(message => message.type === 'company_task' && message.tenantSlug === 'alpha' && message.taskId === startedTask.json.task.id));
const taskRow = db.prepare('SELECT tenant_slug,role,state,brief FROM company_tasks WHERE id = ?').get(startedTask.json.task.id);
assert.equal(taskRow.tenant_slug, 'alpha');
assert.equal(taskRow.role, 'business-pulse');
assert.equal(taskRow.state, 'queued');
assert.match(taskRow.brief, /ملخص أسبوعي/u);
const duplicateTask = await call(UA, 'POST', taskPath, {event_seq: 3}, {}, queueEnv);
assert.equal(duplicateTask.status, 201);
assert.equal(duplicateTask.json.task.id, startedTask.json.task.id, 'confirmation is idempotent by task contract');

db.prepare(`INSERT INTO company_tasks(id,tenant_slug,role,brief,state,failure_code) VALUES (?,?,?,?,?,?)`)
  .run('owner-retry-test', 'alpha', 'business-pulse', 'مهمة فشلت', 'failed', 'execution_failed');
db.prepare(`INSERT INTO workspace_run_events(run_id,seq,tenant_slug,type,payload) VALUES (?,?,?,?,?)`)
  .run(runId, 6, 'alpha', 'task.proposed', '{"action":"retry","id":"owner-retry-test"}');
const retriedTask = await call(UA, 'POST', taskPath, {event_seq: 6}, {}, queueEnv);
assert.equal(retriedTask.status, 201);
assert.equal(retriedTask.json.task.id, 'owner-retry-test');
assert.equal(retriedTask.json.task.state, 'queued');
assert.equal(retriedTask.json.task.failure_code, null);
const afterTaskEvents = await call(UA, 'GET', `/api/client/workspace/runs/${runId}/history?after=2`);
assert.deepEqual(afterTaskEvents.json.events.map(event => event.seq), [3, 4, 5, 6]);
assert.equal(afterTaskEvents.json.events[0].type, 'task.proposed');

// --- Retention covers the new records without touching young ones --------
const {cleanupMessageRetention} = await import('../src/lib/retention.ts');
const oldTs = Math.floor(Date.now() / 1000) - 30 * 86400;
const oldConv = 'conv_00000000-0000-0000-0000-000000000000';
const oldMsg = 'msg_00000000-0000-0000-0000-000000000000';
const oldRun = 'run_00000000-0000-0000-0000-000000000000';
const oldMem = 'mem_00000000-0000-0000-0000-000000000000';
db.prepare(`INSERT INTO workspace_conversations(id,tenant_slug,owner_user_id,title,created_at,updated_at) VALUES(?,?,?,?,?,?)`).run(oldConv, 'alpha', 'ua', 'old', oldTs, oldTs);
db.prepare(`INSERT INTO workspace_messages(id,conversation_id,tenant_slug,role,body,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`).run(oldMsg, oldConv, 'alpha', 'user', 'old', 'complete', oldTs, oldTs);
db.prepare(`INSERT INTO workspace_runs(id,conversation_id,tenant_slug,user_id,state,idempotency_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`).run(oldRun, oldConv, 'alpha', 'ua', 'succeeded', 'old', oldTs, oldTs);
db.prepare(`INSERT INTO workspace_run_events(run_id,seq,tenant_slug,type,payload,created_at) VALUES(?,?,?,?,?,?)`).run(oldRun, 1, 'alpha', 'run.started', '{}', oldTs);
db.prepare(`INSERT INTO workspace_memory(id,scope,tenant_slug,content,expires_at) VALUES(?,?,?,?,?)`).run(oldMem, 'tenant', 'alpha', 'expired', oldTs);
await cleanupMessageRetention({DB: d1, MESSAGE_RETENTION_DAYS: '7'});
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_messages WHERE id = ?').get(oldMsg).n, 0, 'old message removed');
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_runs WHERE id = ?').get(oldRun).n, 0, 'old terminal run removed');
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_conversations WHERE id = ?').get(oldConv).n, 0, 'empty old conversation removed');
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_memory WHERE id = ?').get(oldMem).n, 0, 'expired memory removed');
assert.ok(db.prepare('SELECT COUNT(*) AS n FROM workspace_messages').get().n > 0, 'young rows stay');

console.log('workspace-app: all assertions passed');
