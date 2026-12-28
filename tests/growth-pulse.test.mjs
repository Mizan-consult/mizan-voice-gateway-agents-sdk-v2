// Focused verification for the growth-pulse skill (src/lib/skills/growth-pulse.ts).
// One test, three properties the skill must never lose:
//   1. every read is tenant-scoped: tenant B's won deal never enters tenant A's pulse;
//   2. exactly three ranked actions, always;
//   3. a dead source renders "غير متاح" and is never turned into zero, and the
//      business's revenue is never the denominator of ad return.
// Dummy data only. Run: node --test test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MISSING_AR, VIEW_ORDER, runGrowthPulse } from '../src/lib/skills/growth-pulse.ts';

// Minimal D1 adapter over an in-memory SQLite database, same shape as the repo's test harness.
function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() {
          const result = db.prepare(sql).run(...args);
          return { meta: { changes: Number(result.changes) } };
        },
      };
    },
  };
}

const NOW = new Date('2026-12-19T09:00:00+02:00');
const epoch = iso => Math.floor(new Date(iso).getTime() / 1000);

function openFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE business_opportunities (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, phone_key TEXT, title TEXT NOT NULL,
      stage TEXT NOT NULL, value_egp INTEGER, source_kind TEXT NOT NULL DEFAULT 'manual',
      source_id TEXT, session_id TEXT, status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE client_queries (
      id TEXT PRIMARY KEY, subject TEXT, status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL, tenant_id TEXT NOT NULL
    );
    CREATE TABLE business_customers (
      tenant_slug TEXT NOT NULL, phone_key TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_slug, phone_key)
    );
  `);
  return { db, env: { DB: d1(db) } };
}

function seed(db) {
  const opp = db.prepare(`INSERT INTO business_opportunities
    (id,tenant_slug,title,stage,value_egp,source_kind,source_id,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  // Tenant A: one won (1,500 EGP), one lost, eight open across the funnel.
  opp.run('a-won', 'tenant-a', 'توريد أجهزة', 'won', 1500, 'request', 'req-a1', 'closed_won', epoch('2026-11-01T10:00:00Z'), epoch('2026-12-10T10:00:00Z'));
  opp.run('a-lost', 'tenant-a', 'عرض رفض', 'lost', 500, 'manual', null, 'closed_lost', epoch('2026-11-01T10:00:00Z'), epoch('2026-12-12T10:00:00Z'));
  for (const [id, stage, value, created, updated] of [
    ['a-new-1', 'new', null, '2026-12-02', '2026-11-01'],
    ['a-new-2', 'new', null, '2026-12-03', '2026-11-01'],
    ['a-new-3', 'new', null, '2026-12-04', '2026-12-15'],
    ['a-new-4', 'new', null, '2026-12-05', '2026-12-15'],
    ['a-qual-1', 'qualified', null, '2026-12-06', '2026-11-01'],
    ['a-qual-2', 'qualified', null, '2026-12-07', '2026-11-01'],
    ['a-quote-1', 'quotation', null, '2026-12-08', '2026-12-16'],
    ['a-neg-1', 'negotiation', 8000, '2026-12-09', '2026-12-17'],
  ]) {
    opp.run(id, 'tenant-a', `فرصة ${id}`, stage, value, 'chat', null, 'open', epoch(`${created}T10:00:00Z`), epoch(`${updated}T10:00:00Z`));
  }
  // Tenant B: a huge won deal that must stay invisible to tenant A.
  opp.run('b-won', 'tenant-b', 'صفقة ب', 'won', 999999, 'manual', null, 'closed_won', epoch('2026-11-01T10:00:00Z'), epoch('2026-12-10T10:00:00Z'));
  for (const id of ['b-open-1', 'b-open-2', 'b-open-3']) {
    opp.run(id, 'tenant-b', 'فرصة ب', 'new', null, 'chat', null, 'open', epoch('2026-12-05T10:00:00Z'), epoch('2026-12-05T10:00:00Z'));
  }

  const query = db.prepare('INSERT INTO client_queries (id,subject,status,created_at,tenant_id) VALUES (?,?,?,?,?)');
  query.run('req-a1', 'طلب عرض', 'open', '2026-12-08T10:00:00Z', 'tenant-a');
  query.run('req-a2', 'استفسار', 'open', '2026-12-09T10:00:00Z', 'tenant-a');
  query.run('req-a-old', 'قديم', 'closed', '2026-10-01T10:00:00Z', 'tenant-a');
  for (let n = 1; n <= 5; n++) query.run(`req-b${n}`, 'طلب ب', 'open', '2026-12-10T10:00:00Z', 'tenant-b');

  const customer = db.prepare('INSERT INTO business_customers (tenant_slug,phone_key,first_seen_at,last_seen_at) VALUES (?,?,?,?)');
  customer.run('tenant-a', 'k1', epoch('2026-10-01T00:00:00Z'), epoch('2026-12-10T00:00:00Z'));
  customer.run('tenant-a', 'k2', epoch('2026-11-01T00:00:00Z'), epoch('2026-12-12T00:00:00Z'));
  customer.run('tenant-a', 'k3', epoch('2026-12-15T00:00:00Z'), epoch('2026-12-15T00:00:00Z'));
  customer.run('tenant-a', 'k4', epoch('2026-10-01T00:00:00Z'), epoch('2026-11-10T00:00:00Z'));
  customer.run('tenant-b', 'kb1', epoch('2026-10-01T00:00:00Z'), epoch('2026-12-11T00:00:00Z'));
}

// One revenue export for tenant A: 8,000 EGP this period against 10,000 EGP last period.
const REVENUE_CSV = `Date,Amount,Currency,Customer,Channel
2026-12-05,5000,EGP,شركة النور,online
2026-12-12,3000,EGP,مطعم البركة,walk-in
2026-11-15,10000,EGP,شركة النور,online
`;

test('growth-pulse: tenant isolation, three actions, dead source is غير متاح not zero', async () => {
  const { db, env } = openFixture();
  seed(db);
  const pulse = await runGrowthPulse(env, 'tenant-a', { revenue: { kind: 'csv', text: REVENUE_CSV } }, NOW);
  const view = id => pulse.views.find(entry => entry.id === id);
  const metric = (id, key) => view(id).metrics.find(entry => entry.key === key);

  // --- 1. Tenant isolation: B's 999,999 EGP won deal never enters A's numbers.
  assert.equal(metric('conversion', 'won_deals').value, 1, 'only tenant A has one won deal here');
  assert.equal(metric('conversion', 'won_value_egp').value, 1500, 'tenant B value excluded');
  assert.equal(metric('acquisition', 'inbound_requests').value, 2, 'tenant B requests excluded');

  // --- 2. Exactly three ranked actions, every view present with source and period.
  assert.deepEqual(pulse.views.map(entry => entry.id), [...VIEW_ORDER], 'five views, fixed order');
  for (const entry of pulse.views) {
    assert.ok(entry.source, `${entry.id} names a source`);
    assert.ok(entry.period, `${entry.id} names a period`);
  }
  assert.equal(pulse.actions.length, 3, 'exactly three actions');
  assert.deepEqual(pulse.actions.map(action => action.rank), [1, 2, 3]);

  // --- 3. A dead source is "غير متاح", never zero.
  const spend = view('spend');
  assert.equal(metric('spend', 'meta_spend').value, null);
  assert.equal(metric('spend', 'meta_spend').display, MISSING_AR);
  assert.equal(metric('spend', 'tiktok_spend').value, null);
  assert.equal(metric('spend', 'ads_total_spend').value, null);
  assert.notEqual(metric('spend', 'ads_total_spend').value, 0, 'no ads is not zero spend');
  assert.ok(spend.unavailable.some(entry => entry.source === 'Meta Ads'), 'Meta Ads named as unavailable');
  assert.ok(spend.unavailable.some(entry => entry.source === 'TikTok Ads'), 'TikTok Ads named as unavailable');
  assert.equal(metric('spend', 'roas_on_business_revenue').value, null, 'business revenue is never the denominator of ad return');

  // A missing table is a dead source too: call_sessions is not deployed in this fixture.
  assert.ok(view('acquisition').unavailable.some(entry => entry.source.includes('call_sessions')));

  // A missing opportunity value is not zero either: the known subtotal stays separate from the total.
  assert.equal(metric('conversion', 'open_pipeline_value').value, null);
  assert.equal(metric('conversion', 'open_pipeline_known').value, 8000);
});
