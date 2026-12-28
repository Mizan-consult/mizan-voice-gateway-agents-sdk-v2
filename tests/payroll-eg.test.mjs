// Focused verification for the payroll-eg skill module.
//
// Run from this folder:  node --test test.mjs
// (Node 24 strips the TypeScript types; module.ts has no runtime imports.)
//
// One test, four things it proves on dummy data only:
//   1. a shift with a clock-in and no clock-out is flagged with the person and
//      the date, and its hours are never filled with an assumed time;
//   2. a missing tax table renders "غير متاح" and no net is invented;
//   3. all money is integer piastres: no float drift, exact half-up rates;
//   4. every D1 statement is tenant-scoped, and a run of tenant A can never be
//      decided by tenant B (and no pay function exists here).
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  NOT_AVAILABLE, PAYROLL_SCHEMA, computePayrollRun, decidePayrollRun, formatEgp,
  minutesPayMinor, mulBp, parseMoneyMinor, parsePeopleCsv, paymentGate, payrollRunStatus,
  renderPayrollDocument, stagePayrollRun,
} from "../src/lib/skills/payroll-eg.ts";

// Minimal D1 adapter over node:sqlite, shaped like the Worker's D1Database.
function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async run() { const result = db.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; },
      };
    },
  };
}

// Dummy rate table for arithmetic only: it is NOT the Egyptian statutory table.
const rateTable = {
  version: "test-table-v1",
  effectiveFrom: "2026-01-01",
  sourceUrl: "https://example.invalid/dummy",
  tax: {
    method: "annualized_monthly",
    personalExemptionEgp: "0",
    columns: [{ upToIncomeEgp: null, bands: [{ upToEgp: null, rateBp: 500 }] }],
  },
  socialInsurance: {
    employeeRateBp: 1000, employerRateBp: 2000, base: "insurable_wage",
    minInsurableEgp: "0", maxInsurableEgp: "10000",
  },
};
const period = { start: "2026-05-01", end: "2026-05-31", payDate: "2026-05-28" };
const people = [
  { employeeId: "E1", name: "سارة", hourlyRate: "100", insurableWage: "5000" },
  { employeeId: "E2", name: "محمود", monthlySalary: "10000", insurableWage: "10000" },
];
const shifts = [
  { employeeId: "E1", date: "2026-05-03", clockIn: "09:00", clockOut: "17:00" },
  // Clock-in with no clock-out: unknown hours, never filled.
  { employeeId: "E1", date: "2026-05-04", clockIn: "09:00" },
];

test("payroll-eg: missing punch flagged never filled, missing tax table is غير متاح, integer piastres, tenant isolation", async () => {
  // 3) Integer arithmetic: EGP strings become exact piastres, rates round half up.
  assert.equal(parseMoneyMinor("0.1") + parseMoneyMinor("0.2"), parseMoneyMinor("0.3"));
  assert.equal(parseMoneyMinor("0.29"), 29); // 0.29 * 100 is 28.999999999999996 as a float
  assert.equal(parseMoneyMinor("١٢٬٣٤٥٫٦٧"), 1234567);
  assert.equal(formatEgp(30), "0.30 جنيه مصري (EGP)");
  assert.equal(mulBp(33333, 1000), 3333); // 10% of 333.33 EGP
  assert.equal(mulBp(1, 5000), 1);        // 0.5 piastre rounds half away from zero
  assert.equal(minutesPayMinor(10000, 480), 80000);
  const csvPeople = parsePeopleCsv("كود الموظف,الاسم,الراتب\nE1,سارة,10000");
  assert.equal(csvPeople[0].employeeId, "E1");
  assert.equal(csvPeople[0].name, "سارة");

  // 1) Missing clock-out: flagged with person and date, hours stay known-only.
  const run = computePayrollRun({ tenantSlug: "tenant-a", period, rateTable, people, shifts });
  const e1 = run.lines.find(line => line.employeeId === "E1");
  assert.ok(e1.flags.some(flag => flag.id === "missing_clock_out" && flag.employeeId === "E1" && flag.date === "2026-05-04"),
    "the missing punch is flagged against the person and the date");
  assert.equal(e1.hoursUnknownShifts, 1);
  assert.equal(e1.hoursMinutes, 480, "only the complete shift counts");
  assert.equal(minutesPayMinor(10000, e1.hoursMinutes), 80000, "the 8 complete hours would be 800 EGP");
  assert.equal(e1.grossMinor, null, "an incomplete shift leaves the hourly gross unknown, never paid as if final");
  assert.equal(e1.netMinor, null, "an unresolved punch blocks the net");
  assert.equal(e1.readyForApproval, false);
  const e2 = run.lines.find(line => line.employeeId === "E2");
  assert.equal(e2.netMinor, 855000, "10000 - 1000 SI - 450 tax, exact");
  assert.equal(Number.isInteger(e2.netMinor), true);

  // 2) Missing tax table: "غير متاح", never a zero or a guessed net.
  const noTax = computePayrollRun({
    tenantSlug: "tenant-a", period, people, shifts: [],
    rateTable: { version: "test-si-only", effectiveFrom: "2026-01-01", socialInsurance: rateTable.socialInsurance },
  });
  assert.ok(noTax.flags.some(flag => flag.id === "tax_table_missing"));
  assert.equal(noTax.lines.find(line => line.employeeId === "E2").taxMinor, null);
  assert.equal(noTax.lines.find(line => line.employeeId === "E2").netMinor, null);
  assert.match(renderPayrollDocument(noTax), new RegExp(NOT_AVAILABLE));

  // 4) Tenant isolation through the real staging path, on the module's schema.
  const raw = new DatabaseSync(":memory:");
  for (const statement of PAYROLL_SCHEMA) raw.exec(statement);
  const env = { DB: d1(raw) };
  const staged = await stagePayrollRun(env, "tenant-a", { period, rateTable, people, shifts, createdBy: "owner-a" });
  assert.equal(staged.saved, true);
  assert.equal(staged.state, "pending_approval");
  assert.equal((await payrollRunStatus(env, "tenant-b", staged.runId)).found, false);
  const foreign = await decidePayrollRun(env, "tenant-b", staged.runId, "owner-b", "approve");
  assert.equal(foreign.ok, false);
  assert.equal(foreign.code, "not_found");
  const blocked = await decidePayrollRun(env, "tenant-a", staged.runId, "owner-a", "approve");
  assert.equal(blocked.ok, false, "a run with a blocking missing punch cannot be approved");
  assert.equal(blocked.code, "conflict");
  assert.equal((await payrollRunStatus(env, "tenant-a", staged.runId)).state, "pending_approval");
  const clean = await stagePayrollRun(env, "tenant-a", {
    period, rateTable, people, shifts: shifts.filter(shift => shift.clockOut), createdBy: "owner-a",
  });
  assert.equal(clean.saved, true);
  assert.equal(clean.state, "pending_approval");
  const own = await decidePayrollRun(env, "tenant-a", clean.runId, "owner-a", "approve");
  assert.equal(own.ok, true);
  assert.equal(own.state, "approved");
  assert.equal(own.payGate.gate, "R4");
  assert.equal(own.payGate.performedByThisSkill, false, "approving the run never pays it");
  assert.equal(paymentGate(own.state).ready, true);
  assert.equal((await decidePayrollRun(env, "tenant-a", clean.runId, "owner-a", "approve")).code, "conflict");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM payroll_runs WHERE tenant_slug='tenant-b'").get().n, 0);
  assert.equal(raw.prepare("SELECT tenant_slug FROM payroll_runs").get().tenant_slug, "tenant-a");
  await assert.rejects(stagePayrollRun(env, "tenant-a' OR 1=1 --", { period, rateTable, people, shifts }), /invalid_tenant_slug/);
});
