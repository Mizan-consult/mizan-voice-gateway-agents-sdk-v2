// Focused verification for the cash-flow-snapshot skill module.
//
// Run: node --import ./tests/ts-register.mjs --test tests/cash-flow-snapshot.test.mjs
// (module.ts has no runtime imports.)
//
// What it proves, on dummy data only:
//   1. a customer with two recorded payments is thin data: the default wide
//      band applies and the window is labelled as such;
//   2. an unknown opening balance is never assumed: it renders "غير متاح",
//      cash on hand is unknown, and the payroll answer is qualified;
//   3. every D1 read is tenant-scoped: tenant B's records never appear in
//      tenant A's snapshot, and a malformed slug is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { NOT_AVAILABLE, snapshotCashFlow, THIN_DATA_BAND } from "../src/lib/skills/cash-flow.ts";

// Minimal D1 adapter over node:sqlite, shaped like the Worker's D1Database.
function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      const statement = () => db.prepare(sql);
      return {
        bind(...values) { args = values; return this; },
        async all() { return { results: statement().all(...args) }; },
        async first() { return statement().get(...args) ?? null; },
        async run() { return { meta: { changes: statement().run(...args).changes } }; },
      };
    },
  };
}

const epoch = iso => Math.floor(Date.parse(iso + "T00:00:00Z") / 1000);

test("two payments are thin data, no opening balance is assumed, tenants stay apart", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE business_opportunities (
    id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, title TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'new', value_egp INTEGER, status TEXT NOT NULL DEFAULT 'open',
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO business_opportunities(id,tenant_slug,title,stage,value_egp,updated_at) VALUES
      ('opp-a1','tenant-a','مشروع مورد تجريبي','won',30000,${epoch("2026-04-20")}),
      ('opp-b1','tenant-b','صفقة مستأجر آخر','won',999000,${epoch("2026-04-01")});`);
  const env = { DB: d1(raw) };

  const input = {
    asOf: "2026-05-01",
    // Two settled payments for one customer: 10-day and 20-day lags.
    payments: [
      { customer: "شركة النيل", invoicedOn: "2026-01-01", paidOn: "2026-01-11" },
      { customer: "شركة النيل", invoicedOn: "2026-02-01", paidOn: "2026-02-21" },
    ],
    connectorInvoices: [{
      invoice_number: "INV-1", customer_name: "شركة النيل", status: "unpaid",
      date: "2026-04-10", due_date: "2026-05-10", total: 40000, balance: 40000, currency_code: "EGP",
    }],
    payroll: { amountEgp: 25000, dueDate: "2026-05-25" },
  };
  const a = await snapshotCashFlow(env, "tenant-a", input);

  // 1) Thin data: two payments -> default wide band, labelled.
  const customer = a.customers.find(profile => profile.customer === "شركة النيل");
  assert.equal(customer.payments, 2);
  assert.equal(customer.thin, true);
  assert.equal(customer.bandPct, THIN_DATA_BAND);
  assert.match(customer.label, /بيانات قليلة/);
  assert.equal(a.windows[0].confidence, "thin");
  assert.match(a.windows[0].confidenceLabel, /بيانات قليلة/);
  assert.ok(a.windows[0].bandPct > THIN_DATA_BAND, "a customer with no history widens the window beyond the thin-data default");
  assert.ok(a.risks.some(risk => risk.id.startsWith("thin_data:")), "the thin-data risk is named");

  // 2) No assumed opening balance: "غير متاح" and a qualified payroll answer.
  assert.equal(a.openingBalance.known, false);
  assert.equal(a.openingBalance.display, NOT_AVAILABLE);
  assert.equal(a.windows[0].cashOnHandEgp, null);
  assert.equal(a.windows[0].cashOnHandDisplay, NOT_AVAILABLE);
  assert.equal(a.payrollAnswer.qualified, true);
  assert.equal(a.payrollAnswer.decision, "unknown");
  assert.ok(a.payrollAnswer.speech.includes(NOT_AVAILABLE), "the payroll answer says the balance is unavailable instead of guessing");

  // 3) Tenant isolation: only tenant A's D1 rows are read, for any tenant.
  assert.deepEqual(a.native.opportunities.map(row => row.id), ["opp-a1"]);
  assert.ok(a.receivables.every(row => row.reference !== "opp:opp-b1"));
  const b = await snapshotCashFlow(env, "tenant-b", input);
  assert.deepEqual(b.native.opportunities.map(row => row.id), ["opp-b1"]);
  assert.notEqual(a.windows[0].inflowsEgp, b.windows[0].inflowsEgp);
  await assert.rejects(snapshotCashFlow(env, "tenant-a' OR 1=1 --", input), /invalid_tenant_slug/);
});
