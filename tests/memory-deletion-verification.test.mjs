// Focused verification for memory-deletion receipts: a receipt is re-checked
// against the live database read-only, tenant admins cannot verify another
// tenant's receipt, and a content-bearing value in the audit log fails the
// verification instead of being reported as deleted.
import assert from 'node:assert/strict';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const {createMemory, purgeMemory, verifyMemoryDeletion, memoryTarget} =
  await bundleModule('src/lib/workspace-memory.ts');
const {d1} = memoryDb();
await d1.prepare("INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active'),('beta','Beta','active')").bind().run();

const admin = {id: 'ua', tenantSlug: 'alpha', role: 'clinic_admin', email: 'a@example.test'};
const outsider = {id: 'uc', tenantSlug: 'beta', role: 'clinic_admin', email: 'c@example.test'};
const target = memoryTarget({scope: 'tenant', user: admin, role: 'tenant_admin'});
const created = await createMemory(d1, target, {content: 'سر تجاري لا يجب أن يبقى', actorUserId: admin.id});
const receipt = await purgeMemory(d1, admin, 'tenant_admin', {memory_id: created.id}, {backupRetentionDays: 0});

const check = await verifyMemoryDeletion(d1, admin, 'tenant_admin', receipt.id);
assert.equal(check.verified, true);
assert.equal(check.checked_entries, 1);
assert.deepEqual(check.remaining_ids, []);
assert.equal(check.stores.find(s => s.store === 'd1:workspace_memory').status, 'clear');
assert.equal(check.stores.find(s => s.store === 'd1:workspace_memory_revisions').status, 'clear');
assert.equal(check.stores.find(s => s.store === 'r2:AUDIO_BUCKET').status, 'not_applicable');
assert.equal(check.stores.find(s => s.store === 'provider_traces').status, 'pending');
assert.equal(check.backup_status, 'expired', 'a zero-day backup window is reported expired, not verified');
assert.equal(check.receipt_id, receipt.id);

await assert.rejects(() => verifyMemoryDeletion(d1, outsider, 'tenant_admin', receipt.id), /Receipt not found/u,
  'receipts stay inside their tenant');

// A raw value where the log must hold only a hash fails the check.
await d1.prepare("UPDATE workspace_memory_revisions SET content_sha256='raw secret' WHERE memory_id=?").bind(created.id).run();
const tampered = await verifyMemoryDeletion(d1, admin, 'tenant_admin', receipt.id);
assert.equal(tampered.verified, false);
assert.match(tampered.stores.find(s => s.store === 'd1:workspace_memory_revisions').detail, /not content hashes/u);

console.log('memory deletion verification: ok');
