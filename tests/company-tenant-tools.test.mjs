// Focused verification for the tenant-scoped company tools.
// Run: node --import ./tests/ts-register.mjs --test tests/company-tenant-tools.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter } from './reliability-helpers.mjs';
import { searchTenantKnowledge, tenantKnowledgeTool } from '../src/lib/company-tools.ts';

function seed() {
  const raw = openDatabase();
  const db = d1Adapter(raw);
  const now = Math.floor(Date.now() / 1000);
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES
    ('t-a','tenant-a','منشأة ألف','active'),
    ('t-b','tenant-b','منشأة باء','active');`);
  raw.prepare(`INSERT INTO tenant_knowledge(id, tenant_slug, category, faq_text, updated_at) VALUES (?,?,?,?,?)`)
    .run('k1', 'tenant-a', 'pricing', 'سعر الباقة السنوية 12000 جنيه', now);
  raw.prepare(`INSERT INTO tenant_knowledge(id, tenant_slug, category, faq_text, updated_at) VALUES (?,?,?,?,?)`)
    .run('k2', 'tenant-a', 'schedules', 'المواعيد من 9 صباحاً حتى 5 مساءً', now);
  raw.prepare(`INSERT INTO tenant_knowledge(id, tenant_slug, category, faq_text, updated_at) VALUES (?,?,?,?,?)`)
    .run('k3', 'tenant-b', 'pricing', 'سعر الباقة السنوية 99000 جنيه', now);
  return { raw, db };
}

test("a tenant's search sees only its own knowledge", async () => {
  const { db } = seed();
  const a = await searchTenantKnowledge(db, 'tenant-a', 'سعر');
  assert.equal(a.length, 1);
  assert.match(a[0].faq, /12000/);
  const b = await searchTenantKnowledge(db, 'tenant-b', 'سعر');
  assert.equal(b.length, 1);
  assert.match(b[0].faq, /99000/);
});

test('category matches work and an empty query reads nothing', async () => {
  const { db } = seed();
  assert.equal((await searchTenantKnowledge(db, 'tenant-a', 'schedules')).length, 1);
  assert.deepEqual(await searchTenantKnowledge(db, 'tenant-a', '   '), []);
});

test('LIKE wildcards in the query match literally', async () => {
  const { db } = seed();
  assert.deepEqual(await searchTenantKnowledge(db, 'tenant-a', '%'), []);
  assert.deepEqual(await searchTenantKnowledge(db, 'tenant-a', '_'), []);
});

test('a malformed tenant is refused, not guessed', async () => {
  const { db } = seed();
  await assert.rejects(searchTenantKnowledge(db, 'Tenant A', 'سعر'), /Invalid tenant scope/);
  await assert.rejects(searchTenantKnowledge(db, '', 'سعر'), /Invalid tenant scope/);
});

test('results are capped at five entries', async () => {
  const { raw, db } = seed();
  for (let index = 0; index < 8; index++) {
    raw.prepare(`INSERT INTO tenant_knowledge(id, tenant_slug, category, faq_text) VALUES (?,?,?,?)`)
      .run('x' + index, 'tenant-a', 'general', 'سياسة عامة ' + index);
  }
  assert.equal((await searchTenantKnowledge(db, 'tenant-a', 'سياسة')).length, 5);
});

test('the Pi tool refuses to run without a tenant scope', async () => {
  let touched = false;
  const tool = tenantKnowledgeTool({
    get DB() { touched = true; return null; },
    tenantSlug: null,
  });
  const result = await tool.execute({ query: 'سعر' }, {}, {});
  assert.match(result.output[0].text, /No business is in scope/);
  assert.equal(touched, false);
});

test('the Pi tool answers from the scoped tenant only', async () => {
  const { db } = seed();
  const tool = tenantKnowledgeTool({ DB: db, tenantSlug: 'tenant-b' });
  const result = await tool.execute({ query: 'سعر' }, {}, {});
  const rows = JSON.parse(result.output[0].text);
  assert.equal(rows.length, 1);
  assert.match(rows[0].faq, /99000/);
});
