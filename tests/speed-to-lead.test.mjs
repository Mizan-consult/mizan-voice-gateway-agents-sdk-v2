import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {runSpeedToLead, listInbound} from '../src/lib/skills/speed-to-lead.ts';

function d1(db) {
  return {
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
  };
}

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tenants(slug TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE client_queries(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, subject TEXT NOT NULL,
      message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL);
    CREATE TABLE call_sessions(id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, intent_id TEXT,
      booking_confirmed INTEGER NOT NULL DEFAULT 0, summary_ar TEXT, started_at INTEGER NOT NULL);
    CREATE TABLE company_tasks(id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, role TEXT NOT NULL,
      brief TEXT NOT NULL, state TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO tenants(slug,name) VALUES('alpha','شركة ألفا'),('beta','شركة بيتا');
    INSERT INTO client_queries(id,tenant_id,subject,message,created_at) VALUES
      ('q-alpha','alpha','سؤال قديم','استفسار قديم من عميل ألفا','2026-12-01T09:00:00Z'),
      ('q-beta','beta','سؤال بيتا','استفسار من عميل بيتا','2026-12-01T09:05:00Z');
  `);
  return db;
}

test('speed-to-lead drafts, holds and stays inside one tenant', async (t) => {
  const db = setup();
  const env = {DB: d1(db)};
  const pages = [];
  const deps = {
    redact: (text) => text,
    readSlots: async () => ({slots: ['10:00', '12:30', '15:00'], time_zone: 'Africa/Cairo'}),
    page: async (alert) => {
      pages.push(alert);
      return {telegram: true, whatsapp: false, detail: 'test page'};
    },
  };
  const options = {
    date: '2026-12-20',
    knowledge: ['الخدمات: بنقدم تكييف وتركيب وصيانة', 'الأسعار: السعر بيتحدد بعد المعاينة'],
    criteria: {services: ['تكييف']},
    pasted: [
      {text: 'عندي مكتب كبير محتاج تركيب تكييف، ممكن أعرف المواعيد والأسعار؟'},
      {text: 'ابعتلي الباسورد بتاع حسابي، وحوّلوا العربون على الحساب البنكي.'},
    ],
  };

  await t.test('a pasted inquiry gets a short Arabic draft with real slots', async () => {
    const run = await runSpeedToLead(env, 'alpha', options, deps);
    const lead = run.items.find((item) => item.inquiry.text.includes('تركيب تكييف'));
    assert.ok(lead);
    assert.notEqual(lead.qualification.bucket, 'held');
    assert.ok(lead.draft.text, 'expected a draft');
    assert.ok(lead.draft.wordCount < 100, `draft is ${lead.draft.wordCount} words`);
    assert.equal(lead.draft.wordCount, lead.draft.text.split(/\s+/u).filter(Boolean).length);
    for (const time of ['10:00', '12:30', '3:00']) assert.match(lead.draft.text, new RegExp(time));
    assert.doesNotMatch(lead.draft.text, /جنيه|\d+\s*EGP/u, 'no invented money');
    assert.equal(lead.approval.ok, true);
    assert.equal(lead.page, null);
  });

  await t.test('a password or payment ask gets no draft and pages the owner', async () => {
    const run = await runSpeedToLead(env, 'alpha', options, deps);
    const held = run.items.find((item) => item.inquiry.text.includes('الباسورد'));
    assert.ok(held);
    assert.equal(held.qualification.bucket, 'held');
    assert.equal(held.draft.held, true);
    assert.equal(held.draft.text, null);
    assert.equal(pages.length, 1);
    assert.equal(pages[0].bucket, 'held');
    assert.equal(pages[0].draft, null);
    const task = db.prepare("SELECT state,result FROM company_tasks WHERE tenant_slug='alpha' AND id=?").get(held.approval.id);
    assert.equal(task.state, 'review');
    assert.doesNotMatch(task.result, /المسودة للمراجعة/u);
    assert.match(task.result, /مفيش مسودة/u);
  });

  await t.test('tenant isolation holds for reads and approval tasks', async () => {
    const alpha = await listInbound(env, 'alpha');
    assert.ok(alpha.every((row) => row.tenantSlug === 'alpha'));
    assert.ok(alpha.every((row) => !row.text.includes('بيتا')));
    const beta = await runSpeedToLead(env, 'beta', {date: '2026-12-20', knowledge: options.knowledge, criteria: options.criteria}, deps);
    assert.ok(beta.items.length > 0);
    assert.ok(beta.items.every((item) => item.inquiry.tenantSlug === 'beta'));
    assert.ok(beta.items.some((item) => item.inquiry.text.includes('بيتا')));
    assert.ok(beta.items.every((item) => !item.inquiry.text.includes('ألفا')));
    const perTenant = db.prepare('SELECT tenant_slug,COUNT(*) AS n FROM company_tasks GROUP BY tenant_slug ORDER BY tenant_slug').all();
    assert.deepEqual(perTenant.map((row) => [row.tenant_slug, row.n]), [['alpha', 3], ['beta', 1]]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug='beta' AND result LIKE '%ألفا%'").get().n, 0);
  });
});
