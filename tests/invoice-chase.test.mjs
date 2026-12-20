// Focused verification for the invoice-chase skill (src/lib/skills/invoice-chase.ts).
// One test, three properties the skill must never lose:
//   1. an invoice settled in the last 14 days is flagged "possibly paid" and
//      excluded from the drafts (a name-only match stays, marked for review);
//   2. a missing balance renders "غير متاح" and is never treated as zero;
//   3. every D1 row is tenant-scoped: another tenant cannot read or approve it.
// Dummy data only. Run: node --import ./tests/ts-register.mjs --test tests/invoice-chase.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  MISSING_AR, approveChaseDrafts, listChaseRuns, readChaseRun, recordDraftDelivery, runInvoiceChase,
} from '../src/lib/skills/invoice-chase.ts';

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

function openFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE company_tasks (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    role TEXT NOT NULL,
    brief TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    result TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );`);
  return { db, env: { DB: d1(db) } };
}

// Fixed "today" in Africa/Cairo: 2026-12-19.
const NOW = new Date('2026-12-19T09:00:00+02:00');

// BOM at the start and a quoted thousands separator, as real exports have.
const CSV_TENANT_A = `\uFEFFCustomer,Email,Invoice Number,Invoice Date,Due Date,Balance,Currency,Invoice URL,Status
شركة النور للمقاولات,nour@example.test,INV-1001,2026-11-01,2026-11-29,"1,200.00",EGP,,overdue
مطعم البركة,,INV-1002,2026-10-20,2026-11-09,,EGP,,overdue
شركة النور للمقاولات,nour@example.test,INV-1003,2026-11-20,2026-12-09,500,EGP,https://books.example.test/inv/1003,overdue
مؤسسة الصفا,safa@example.test,INV-1004,2026-11-10,2026-12-01,800,EGP,,overdue
ورشة القاهرة,,INV-1005,2026-11-15,2026-12-05,300,EGP,,overdue
`;

const CSV_TENANT_B = `Customer,Invoice Number,Due Date,Balance
عميل ب,INV-B1,2026-11-01,9999
`;

const SETTLEMENTS = [
  // 5 days ago, matched by invoice number -> strong, excluded from drafts.
  { invoice_number: 'INV-1003', customer: 'شركة النور للمقاولات', amount: 500, currency: 'EGP', settled_at: '2026-12-14', source: 'instapay' },
  // 3 days ago, matched by email -> strong, excluded from drafts.
  { email: 'safa@example.test', customer: 'مؤسسة الصفا', amount: 800, currency: 'EGP', settled_at: '2026-12-16', source: 'paymob' },
  // 9 days ago, name only -> flagged but kept in the queue with a warning.
  { customer: 'ورشة القاهرة', amount: 300, currency: 'EGP', settled_at: '2026-12-10', source: 'kashier' },
  // 48 days ago -> outside the 14-day window, ordinary history, no flag.
  { invoice_number: 'INV-1001', customer: 'شركة النور للمقاولات', amount: 1200, currency: 'EGP', settled_at: '2026-11-01', source: 'bank' },
];

test('invoice-chase: possibly-paid exclusion, missing balance, tenant isolation', async () => {
  const { db, env } = openFixture();
  const batch = await runInvoiceChase(env, 'tenant-a', {
    ar: { kind: 'csv', text: CSV_TENANT_A },
    settlements: SETTLEMENTS,
    owner_name: 'منى عبد الرحمن',
  }, NOW);

  // --- 1. Settled in the last 14 days: flagged "possibly paid", excluded from drafts.
  const flagged = new Map(batch.possibly_paid.map(flag => [flag.invoice_number, flag.match]));
  assert.equal(flagged.get('INV-1003'), 'invoice_number', 'invoice-number match must flag');
  assert.equal(flagged.get('INV-1004'), 'email', 'email match must flag');
  assert.equal(flagged.get('INV-1005'), 'name_only', 'name-only match must be flagged as uncertain');
  assert.equal(flagged.has('INV-1001'), false, 'a settlement older than 14 days is not a flag');

  const drafted = batch.drafts.flatMap(draft => draft.invoices.map(line => line.invoice_number));
  assert.ok(!drafted.includes('INV-1003'), 'possibly-paid invoice must not be drafted');
  assert.ok(!drafted.includes('INV-1004'), 'possibly-paid invoice must not be drafted');
  assert.ok(drafted.includes('INV-1005'), 'name-only match stays in the queue');
  const cairoDraft = batch.drafts.find(draft => draft.invoices.some(line => line.invoice_number === 'INV-1005'));
  assert.ok(cairoDraft.notes.some(note => note.includes('بالاسم فقط')), 'name-only draft carries a warning');
  assert.equal(batch.drafts.length, 3, 'one consolidated draft per customer');

  // --- 2. A missing balance is "غير متاح", never zero.
  const baraka = batch.drafts.find(draft => draft.customer === 'مطعم البركة');
  assert.ok(baraka, 'the customer with a missing balance still gets a draft');
  assert.equal(baraka.total, null);
  assert.equal(baraka.missing_balance, 1);
  assert.ok(baraka.body.includes(MISSING_AR), 'missing balance renders غير متاح');
  assert.ok(!baraka.body.includes('0 EGP'), 'missing balance is never shown as zero');
  assert.ok(!/بمبلغ/u.test(baraka.subject), 'subject does not assert an amount that is missing');
  assert.equal(batch.totals.length, 1);
  assert.equal(batch.totals[0].currency, 'EGP');
  assert.equal(batch.totals[0].total, null, 'no total across a missing balance');
  assert.equal(batch.totals[0].known_total, 2800, 'known subtotal is real but separate from the total');
  assert.equal(batch.totals[0].missing, 1);
  assert.ok(batch.voice_summary.includes(MISSING_AR), 'the voice summary says the total is unavailable');

  // Approval task is tenant-scoped and waiting for review.
  const task = db.prepare('SELECT tenant_slug,role,state FROM company_tasks WHERE id=?').get(batch.approval_task_id);
  assert.equal(task.tenant_slug, 'tenant-a');
  assert.equal(task.role, 'invoice-chase');
  assert.equal(task.state, 'review');

  // --- 3. Tenant isolation.
  assert.deepEqual(await listChaseRuns(env, 'tenant-b'), [], 'tenant B sees no runs of A');
  assert.equal(await readChaseRun(env, 'tenant-b', batch.run_id), null, 'tenant B cannot read A run by id');
  const crossApprove = await approveChaseDrafts(env, 'tenant-b', batch.run_id, [batch.drafts[0].id], 'mallory');
  assert.equal(crossApprove.ok, false, 'tenant B cannot approve A drafts');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invoice_chase_runs WHERE tenant_slug=?').get('tenant-b').n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invoice_chase_drafts WHERE tenant_slug=? AND run_id=?').get('tenant-b', batch.run_id).n, 0);

  // The owning tenant can approve, and approval is still not a send.
  const deliveryBeforeApproval = await recordDraftDelivery(env, 'tenant-a', batch.run_id, batch.drafts[0].id, 'provider-msg-1');
  assert.equal(deliveryBeforeApproval.ok, false, 'an unapproved draft cannot take a delivery receipt');
  const approved = await approveChaseDrafts(env, 'tenant-a', batch.run_id, [batch.drafts[0].id], 'owner-1');
  assert.equal(approved.ok, true);
  const run = await readChaseRun(env, 'tenant-a', batch.run_id);
  assert.equal(run.drafts.find(draft => draft.id === batch.drafts[0].id).state, 'approved');
  const delivery = await recordDraftDelivery(env, 'tenant-a', batch.run_id, batch.drafts[0].id, 'provider-msg-1');
  assert.equal(delivery.ok, true);

  // Tenant B runs its own chase and still sees only its own rows.
  const batchB = await runInvoiceChase(env, 'tenant-b', { ar: { kind: 'csv', text: CSV_TENANT_B } }, NOW);
  const runsB = await listChaseRuns(env, 'tenant-b');
  assert.equal(runsB.length, 1);
  assert.equal(runsB[0].id, batchB.run_id);
  assert.equal(await readChaseRun(env, 'tenant-b', batch.run_id), null, 'still unreachable after B has its own runs');
  assert.equal((await readChaseRun(env, 'tenant-b', batchB.run_id)).run.tenant_slug, 'tenant-b');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invoice_chase_runs WHERE tenant_slug=?').get('tenant-a').n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invoice_chase_runs WHERE tenant_slug=?').get('tenant-b').n, 1);
});
