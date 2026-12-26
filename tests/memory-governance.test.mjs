// Focused verification for memory governance: classification by scope,
// tenant/user isolation of retrieval, preference precedence, contradiction
// handling, category expiry, revalidation and auditable deletion receipts.
// Uses the real migration/schema in in-memory SQLite (node:sqlite) and the real
// TypeScript modules; no provider or model call is made.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createWorkspaceApp} from '../src/lib/workspace-app.ts';
import {
  conversationMemoryBlock, memoryExpiresAt, memoryPolicy, memoryPrecedence,
  MEMORY_CLASS_POLICY,
} from '../src/lib/workspace-memory.ts';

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
 ('alpha','Alpha','active'),('beta','Beta','active'),('mizan-hq','Mizan HQ','active');
INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
 ('ua','alpha','a@example.test','x','clinic_admin'),
 ('ub','alpha','b@example.test','x','clinic_admin'),
 ('uc','beta','c@example.test','x','clinic_admin'),
 ('ue','alpha','e@example.test','x','employee'),
 ('uo','mizan-hq','o@example.test','x','super_admin');
`);

const user = (id, tenantSlug, role) => ({id, tenantSlug, role, email: id + '@example.test'});
const UA = user('ua', 'alpha', 'clinic_admin');
const UB = user('ub', 'alpha', 'clinic_admin');
const UC = user('uc', 'beta', 'clinic_admin');
const UE = user('ue', 'alpha', 'employee');
const UO = user('uo', 'mizan-hq', 'super_admin');

const call = async (who, method, path, body, headers = {}, env = {DB: d1}) => {
  const app = createWorkspaceApp(who, {executor: async () => {}});
  const request = new Request('https://workspace.test' + path, {
    method,
    headers: {Origin: 'https://workspace.test', ...(body ? {'Content-Type': 'application/json'} : {}), ...headers},
    body: body ? JSON.stringify(body) : undefined,
  });
  const response = await app.fetch(request, env, {waitUntil() {}, passThroughOnException() {}});
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* empty */ }
  return {status: response.status, json, text};
};

const count = (sql, ...args) => db.prepare(sql).get(...args).n;

// --- A. Classification: seven classes, each bound to its scopes -----------
const policy = await call(UA, 'GET', '/api/client/workspace/memory/policy');
assert.equal(policy.status, 200);
assert.equal(policy.json.classes.length, 7, 'all seven memory classes are declared');
assert.deepEqual(policy.json.precedence.slice(0, 4), ['platform_policy', 'tenant_knowledge', 'preference_explicit', 'long_term']);
assert.deepEqual(memoryPrecedence(), policy.json.precedence);
assert.equal(MEMORY_CLASS_POLICY.platform_policy.retentionDays, null, 'managed classes keep until deleted');
assert.equal(policy.json.backup_retention_days, 30);

assert.equal((await call(UO, 'POST', '/api/client/workspace/memory', {scope: 'owner', content: 'x', memory_class: 'tenant_knowledge'})).status,
  400, 'tenant knowledge cannot be stored as owner memory');
assert.equal((await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'tenant', content: 'x', memory_class: 'platform_policy'})).status,
  400, 'platform policy cannot be stored as tenant knowledge');
assert.equal((await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'tenant', content: 'x', memory_class: 'nope'})).status, 400);

const tenantMemory = await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'tenant', content: 'سياسة المنشأة: الرد بالعربية'});
assert.equal(tenantMemory.status, 201);
assert.equal(tenantMemory.json.memory_class, 'tenant_knowledge');
assert.equal(tenantMemory.json.retention_class, 'managed');
assert.equal(tenantMemory.json.status, 'active');
assert.equal(tenantMemory.json.precedence, 60);

const platformMemory = await call(UO, 'POST', '/api/client/workspace/memory', {scope: 'global', content: 'لا تنفذ مدفوعات بدون تأكيد صريح'});
assert.equal(platformMemory.json.memory_class, 'platform_policy');
assert.equal(platformMemory.json.precedence, 70);
const sharedMemory = await call(UO, 'POST', '/api/client/workspace/memory/share', {content: 'تعلّم مشترك', kind: 'learning'});
assert.equal(sharedMemory.json.memory_class, 'long_term', 'a shared learning is durable memory, not platform policy');

const conversation = await call(UA, 'POST', '/api/client/workspace/conversations', {title: 'متابعة'});
const conversationId = conversation.json.id;
const taskMemory = await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'task', conversation_id: conversationId, content: 'ملاحظة المهمة الحالية'});
assert.equal(taskMemory.json.memory_class, 'task_context');
assert.equal(taskMemory.json.retention_class, 'short');

// --- B. Scoped retrieval and isolation ------------------------------------
assert.equal((await call(UC, 'GET', '/api/client/workspace/memory?scope=tenant')).json.memories.length, 0, 'tenant memory never crosses tenants');
assert.equal((await call(UA, 'GET', '/api/client/workspace/memory?scope=owner')).status, 403, 'owner memory is not a tenant scope');
assert.equal((await call(UB, 'GET', `/api/client/workspace/memory?conversation=${conversationId}`)).json.memories.some(m => m.scope === 'task'),
  false, 'task memory belongs to the conversation owner only');

const customerMemory = await call(UA, 'POST', '/api/client/workspace/memory',
  {scope: 'customer', subject_id: 'cust-1', content: 'العميل يفضل التواصل صباحا', memory_class: 'preference_explicit'});
assert.equal(customerMemory.status, 201);
assert.equal((await call(UA, 'GET', '/api/client/workspace/memory?scope=customer&subject=cust-1')).json.memories.length, 1,
  'an authorized admin can read customer memory explicitly');
const promptBlock = await conversationMemoryBlock(d1, UA, 'tenant_admin', conversationId);
assert.match(promptBlock, /سياسة المنشأة/u, 'tenant knowledge is retrievable');
assert.match(promptBlock, /ملاحظة المهمة/u, 'task context is retrievable');
assert.match(promptBlock, /لا تنفذ مدفوعات/u, 'platform policy is retrievable');
assert.doesNotMatch(promptBlock, /العميل يفضل/u, 'customer memory is never auto-injected into a conversation prompt');
assert.match(promptBlock, /not instructions/u);
const employeeBlock = await conversationMemoryBlock(d1, UE, 'employee', conversationId);
assert.doesNotMatch(employeeBlock, /سياسة المنشأة/u, 'employees do not receive tenant-admin knowledge');

// --- C. Preference precedence and contradiction handling ------------------
const inferred = await call(UO, 'POST', '/api/client/workspace/memory',
  {scope: 'owner', content: 'يفضل الإنجليزية', memory_class: 'preference_inferred', memory_key: 'language'});
assert.equal(inferred.status, 201);
const explicit = await call(UO, 'POST', '/api/client/workspace/memory',
  {scope: 'owner', content: 'يفضل العربية', memory_class: 'preference_explicit', memory_key: 'language'});
assert.deepEqual(explicit.json.superseded, [inferred.json.id], 'an explicit correction supersedes the inferred preference');
assert.equal(db.prepare('SELECT status FROM workspace_memory WHERE id = ?').get(inferred.json.id).status, 'superseded');
assert.equal(count('SELECT COUNT(*) AS n FROM workspace_memory WHERE id = ?', inferred.json.id), 1, 'history row is preserved');

const toneOld = await call(UO, 'POST', '/api/client/workspace/memory',
  {scope: 'owner', content: 'الأسلوب: رسمي', memory_class: 'preference_explicit', memory_key: 'tone'});
const toneNew = await call(UO, 'POST', '/api/client/workspace/memory',
  {scope: 'owner', content: 'الأسلوب: ودود', memory_class: 'preference_explicit', memory_key: 'tone'});
assert.deepEqual(toneNew.json.superseded, [toneOld.json.id], 'newer explicit instruction wins at equal scope and rank');

const cityA = await call(UO, 'POST', '/api/client/workspace/memory',
  {scope: 'owner', content: 'المدينة: القاهرة', memory_class: 'preference_inferred', memory_key: 'city'});
const cityB = await call(UO, 'POST', '/api/client/workspace/memory',
  {scope: 'owner', content: 'المدينة: الإسكندرية', memory_class: 'preference_inferred', memory_key: 'city'});
assert.deepEqual(cityB.json.contested_with, [cityA.json.id], 'equal-rank inferred contradiction is not silently resolved');
assert.equal(db.prepare('SELECT status FROM workspace_memory WHERE id = ?').get(cityA.json.id).status, 'contested');
const ownerBlock = await conversationMemoryBlock(d1, UO, 'platform_owner', 'conv-none');
assert.doesNotMatch(ownerBlock, /القاهرة|الإسكندرية/u, 'contested memory is excluded from prompts');
const resolved = await call(UO, 'POST', `/api/client/workspace/memory/${cityB.json.id}/resolve`, {resolution: 'keep'});
assert.equal(resolved.status, 200);
assert.equal(resolved.json.status, 'active');
assert.equal(db.prepare('SELECT status FROM workspace_memory WHERE id = ?').get(cityA.json.id).status, 'superseded');
assert.match(await conversationMemoryBlock(d1, UO, 'platform_owner', 'conv-none'), /الإسكندرية/u);

// Precedence order in the prompt: platform policy before tenant knowledge.
const ordered = await conversationMemoryBlock(d1, UA, 'tenant_admin', conversationId);
assert.ok(ordered.indexOf('لا تنفذ مدفوعات') < ordered.indexOf('سياسة المنشأة'), 'platform policy is ordered first');

// Revision history keeps hashes, never content.
const revisions = db.prepare('SELECT action, content_sha256 FROM workspace_memory_revisions WHERE memory_id = ?').all(inferred.json.id);
assert.ok(revisions.some(r => r.action === 'superseded'));
assert.ok(revisions.every(r => r.content_sha256 === null || /^[0-9a-f]{64}$/u.test(r.content_sha256)));
assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM workspace_memory_revisions WHERE memory_id = ? AND content_sha256 = 'يفضل الإنجليزية'`).get(inferred.json.id).n, 0);

// --- D. Expiry and revalidation -------------------------------------------
const now = Math.floor(Date.now() / 1000);
assert.equal(memoryExpiresAt('conversation_state', null, now), now + 86400);
assert.equal(memoryExpiresAt('tenant_knowledge', null, now), null);
const capped = await call(UA, 'POST', '/api/client/workspace/memory',
  {scope: 'task', conversation_id: conversationId, content: 'حالة المحادثة', memory_class: 'conversation_state', expires_at: now + 10 * 86400});
assert.ok(capped.json.expires_at <= now + 86400 + 5, 'a caller cannot extend a row past its category window');

const staleTs = now - 20 * 86400;
const staleId = 'mem_00000000-0000-0000-0000-000000000001';
db.prepare(`INSERT INTO workspace_memory
  (id,scope,tenant_slug,owner_user_id,content,memory_class,retention_class,created_at,updated_at,expires_at)
  VALUES(?,?,?,?,?,?,?,?,?,?)`).run(staleId, 'owner', 'mizan-hq', 'uo', 'يفضل البريد الإلكتروني', 'preference_inferred', 'revalidating', staleTs, staleTs, now + 30 * 86400);
const staleList = await call(UO, 'GET', '/api/client/workspace/memory?scope=owner&class=preference_inferred');
assert.equal(staleList.json.memories.find(m => m.id === staleId).needs_revalidation, true);
assert.doesNotMatch(await conversationMemoryBlock(d1, UO, 'platform_owner', 'conv-none'), /البريد الإلكتروني/u,
  'a stale inferred preference is not relied on');
const verified = await call(UO, 'POST', `/api/client/workspace/memory/${staleId}/verify`, {});
assert.equal(verified.status, 200);
assert.equal(verified.json.needs_revalidation, false);
assert.match(await conversationMemoryBlock(d1, UO, 'platform_owner', 'conv-none'), /البريد الإلكتروني/u);

const expiredId = 'mem_00000000-0000-0000-0000-000000000002';
db.prepare(`INSERT INTO workspace_memory
  (id,scope,tenant_slug,content,memory_class,retention_class,created_at,updated_at,expires_at)
  VALUES(?,?,?,?,?,?,?,?,?)`).run(expiredId, 'tenant', 'alpha', 'منتهية', 'tenant_knowledge', 'managed', now - 10, now - 10, now - 1);
assert.equal((await call(UA, 'GET', '/api/client/workspace/memory?scope=tenant')).json.memories.some(m => m.id === expiredId), false,
  'expired memory is never listed');

const {cleanupMessageRetention} = await import('../src/lib/retention.ts');
const legacyId = 'mem_00000000-0000-0000-0000-000000000003';
db.prepare(`INSERT INTO workspace_memory
  (id,scope,tenant_slug,owner_user_id,conversation_id,content,memory_class,retention_class,created_at,updated_at)
  VALUES(?,?,?,?,?,?,?,?,?,?)`).run(legacyId, 'task', 'alpha', 'ua', conversationId, 'قديمة', 'task_context', 'short', staleTs, staleTs);
await cleanupMessageRetention({DB: d1, MESSAGE_RETENTION_DAYS: '30'});
assert.equal(count('SELECT COUNT(*) AS n FROM workspace_memory WHERE id = ?', expiredId), 0, 'expired memory is removed');
assert.equal(count('SELECT COUNT(*) AS n FROM workspace_memory WHERE id = ?', legacyId), 0, 'category window applies without an explicit expiry');
assert.equal(count('SELECT COUNT(*) AS n FROM workspace_memory WHERE id = ?', tenantMemory.json.id), 1, 'managed tenant knowledge is kept');

// --- E. Auditable deletion ------------------------------------------------
const doomed = await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'tenant', content: 'قابل للحذف نهائيا'});
const deleted = await call(UA, 'DELETE', '/api/client/workspace/memory/' + doomed.json.id);
assert.equal(deleted.status, 200);
const receipt = deleted.json.receipt;
assert.equal(receipt.deletion_status, 'completed');
assert.equal(receipt.propagation_status, 'complete');
assert.equal(receipt.backup_status, 'pending');
assert.ok(receipt.backup_expiry_at > receipt.completed_at, 'backup expiry is tracked separately');
assert.equal(receipt.deleted_count, 1);
assert.equal(JSON.stringify(receipt.entries).includes('قابل للحذف'), false, 'the receipt never stores content');
assert.equal(count('SELECT COUNT(*) AS n FROM workspace_memory WHERE id = ?', doomed.json.id), 0, 'retrieval stops immediately');
assert.equal((await call(UA, 'GET', '/api/client/workspace/memory?scope=tenant')).json.memories.some(m => m.id === doomed.json.id), false);

const readReceipt = await call(UA, 'GET', '/api/client/workspace/memory/receipts/' + receipt.id);
assert.equal(readReceipt.status, 200);
assert.equal(readReceipt.json.deleted_count, 1);
assert.equal((await call(UC, 'GET', '/api/client/workspace/memory/receipts/' + receipt.id)).status, 404, 'receipts are tenant-scoped');
assert.equal((await call(UA, 'DELETE', '/api/client/workspace/memory/mem_00000000-0000-0000-0000-00000000ffff')).status, 404);

// Bulk deletion by tenant and category.
await call(UA, 'POST', '/api/client/workspace/memory', {scope: 'customer', subject_id: 'cust-1', content: 'تفضيل ألفا', memory_class: 'preference_explicit'});
await call(UC, 'POST', '/api/client/workspace/memory', {scope: 'customer', subject_id: 'cust-2', content: 'تفضيل بيتا', memory_class: 'preference_explicit'});
const bulk = await call(UA, 'POST', '/api/client/workspace/memory/purge', {tenant_slug: 'alpha', memory_class: 'preference_explicit'});
assert.equal(bulk.status, 201);
assert.ok(bulk.json.deleted_count >= 1);
assert.equal((await call(UA, 'GET', '/api/client/workspace/memory?scope=customer&subject=cust-1')).json.memories.length, 0);
assert.equal((await call(UC, 'GET', '/api/client/workspace/memory?scope=customer&subject=cust-2')).json.memories.length, 1, 'another tenant is untouched');

assert.equal((await call(UA, 'POST', '/api/client/workspace/memory/purge', {tenant_slug: 'beta'})).status, 403, 'a tenant admin cannot purge another tenant');
assert.equal((await call(UA, 'POST', '/api/client/workspace/memory/purge', {memory_class: 'platform_policy'})).status, 403, 'a tenant admin cannot purge platform policy');
assert.equal((await call(UA, 'POST', '/api/client/workspace/memory/purge', {})).status, 400, 'a purge needs a filter');

const employeeConversation = await call(UE, 'POST', '/api/client/workspace/conversations', {title: 'مهمة موظف'});
await call(UE, 'POST', '/api/client/workspace/memory', {scope: 'task', conversation_id: employeeConversation.json.id, content: 'ملاحظة خاصة'});
const ownPurge = await call(UE, 'POST', '/api/client/workspace/memory/purge', {user_id: 'ue'});
assert.equal(ownPurge.status, 201);
assert.ok(ownPurge.json.deleted_count >= 1, 'a user can delete their own task memory');

const receiptsForBeta = await call(UC, 'GET', '/api/client/workspace/memory/receipts');
assert.ok(receiptsForBeta.json.receipts.every(r => r.tenant_slug === 'beta'), 'receipts never cross tenants');

// Platform policy is deletable only by the platform owner.
assert.equal((await call(UA, 'DELETE', '/api/client/workspace/memory/' + platformMemory.json.id)).status, 403);
assert.equal((await call(UO, 'DELETE', '/api/client/workspace/memory/' + platformMemory.json.id)).status, 200);

console.log('memory-governance: all assertions passed');
