// Focused verification for the Lead Finder skill (deliverable module.ts).
// Main fixture, four verifiable outcomes:
//   1. the ICP comes from the top quartile of the tenant's 20 customers
//   2. every ranked row carries a reason
//   3. an unverified contact route is marked inferred, never verified
//   4. tenant B's customers are never visible to tenant A
// Plus: Arabic-Indic phone digits, and a missing migration 025 reporting غير متاح.
// Run: node --import ./tests/ts-register.mjs --test tests/lead-finder.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { findLeads, normalizeEgyptMobile } from "../src/lib/skills/lead-finder.ts";

const NOW = new Date("2026-12-19T09:00:00Z");
const NOW_EPOCH = Math.floor(NOW.getTime() / 1000);
const DAY = 86_400;

// --- Fixture: two tenants, 20 customers for A ---------------------------------
function fixture() {
  const customers = [];
  const opportunities = [];
  const topNames = ["مطعم البركة", "مطعم النور", "مطعم السلام", "مطعم الأمانة", "مطعم الوفاء"];
  for (let i = 1; i <= 20; i++) {
    const isTop = i >= 16;
    const isBottom = i <= 5;
    customers.push({
      tenant_slug: "tenant-a",
      phone_key: `pa${i}`,
      organization: isTop ? topNames[20 - i] : isBottom ? null : i % 2 === 0 ? `مؤسسة ${i}` : null,
      source: isTop ? "website" : isBottom ? "voice" : i % 2 === 0 ? "voice" : "chat",
      first_seen_at: isTop ? NOW_EPOCH - 400 * DAY : isBottom ? NOW_EPOCH - 10 * DAY : NOW_EPOCH - 200 * DAY,
      last_seen_at: NOW_EPOCH - i * 3_600,
    });
    opportunities.push({
      tenant_slug: "tenant-a",
      phone_key: `pa${i}`,
      title: `تجديد عقد صيانة ${i}`,
      stage: "won",
      value_egp: i * 1000,
      created_at: NOW_EPOCH - 300 * DAY,
      updated_at: NOW_EPOCH - i * DAY,
    });
    if (isTop) {
      opportunities.push({
        tenant_slug: "tenant-a",
        phone_key: `pa${i}`,
        title: `توسعة فرع ${i}`,
        stage: "qualified",
        value_egp: 5000,
        created_at: NOW_EPOCH - 30 * DAY,
        updated_at: NOW_EPOCH - 2 * DAY,
      });
    }
  }
  customers.push({
    tenant_slug: "tenant-b",
    phone_key: "pb-secret-1",
    organization: "شركة باء السرية",
    source: "voice",
    first_seen_at: NOW_EPOCH - 400 * DAY,
    last_seen_at: NOW_EPOCH - DAY,
  });
  opportunities.push({
    tenant_slug: "tenant-b",
    phone_key: "pb-secret-1",
    title: "صفقة باء السرية",
    stage: "won",
    value_egp: 999999,
    created_at: NOW_EPOCH - 2 * DAY,
    updated_at: NOW_EPOCH - 2 * DAY,
  });
  const candidates = [
    {
      company: "شركة النيل للمقاولات",
      organization: "شركة النيل للمقاولات",
      industry: "مطعم",
      city: "القاهرة",
      employees: 40,
      source: "website",
      contact: { name: "محمد سالم", title: "مدير المشتريات", email: "m.salem@nil.example", phone: "+20 100 123 4567", verified: true },
      signals: [{ kind: "expansion", label: "افتتاح فرع جديد", date: "2026-11-30", source: "نشرة محلية", source_url: "https://example.com/news/nil" }],
      warm_path: null,
    },
    {
      company: "مخبز الحرمين",
      organization: null,
      source: "manual",
      contact: { name: "أحمد سيد", title: "المالك", email: "ahmed@harmain.example", phone: null, verified: false },
      signals: [],
    },
    {
      company: "شركة الدلتا للأغذية",
      organization: "شركة الدلتا للأغذية",
      source: "website",
      contact: null,
      signals: [{ kind: "hiring", label: "وظيفة مندوب مبيعات", date: "2026-12-01", source: "موقع الشركة", source_url: null }],
    },
  ];
  return { customers, opportunities, candidates };
}

// --- Fake D1: filters by the first bound argument, the tenant slug -------------
function fakeD1(data, calls) {
  const rowsFor = (sql, args) => {
    const slug = args[0];
    if (typeof slug !== "string") throw new Error("query is not tenant-scoped: " + sql);
    if (/FROM business_customers/u.test(sql)) return data.customers.filter(row => row.tenant_slug === slug);
    if (/FROM business_opportunities/u.test(sql)) return data.opportunities.filter(row => row.tenant_slug === slug);
    throw new Error("unexpected table: " + sql);
  };
  return {
    prepare(sql) {
      let args = [];
      const statement = {
        bind(...bound) { args = bound; return statement; },
        async all() { calls.push({ sql, args }); return { results: rowsFor(sql, args) }; },
        async first() { calls.push({ sql, args }); return rowsFor(sql, args)[0] ?? null; },
        async run() { throw new Error("unexpected write: " + sql); },
      };
      return statement;
    },
  };
}

test("lead finder: top-quartile ICP, a reason per row, inferred contacts, tenant isolation", async () => {
  const data = fixture();
  const calls = [];
  const env = { DB: fakeD1(data, calls) };

  const report = await findLeads(env, "tenant-a", { candidates: data.candidates, now: NOW });

  // 1. ICP comes from the top quartile of A's 20 customers.
  assert.equal(report.icp.customer_count, 20);
  assert.equal(report.icp.top_quartile_size, 5);
  assert.equal(report.icp.sufficient_data, true);
  assert.ok(report.icp.criteria.some(c => c.dimension === "source" && c.value === "website" && c.direction === "match"));
  assert.equal(report.icp.top_value_median_egp, 18000);

  // 2. Every row has a reason, and rows are ranked by total score.
  assert.equal(report.leads.length, 3);
  for (const lead of report.leads) assert.ok(lead.reason.trim().length > 0, "row without a reason: " + lead.company);
  assert.deepEqual(report.leads.map(lead => lead.company), ["شركة النيل للمقاولات", "شركة الدلتا للأغذية", "مخبز الحرمين"]);
  assert.ok(report.leads.every((lead, index) => index === 0 || report.leads[index - 1].total_score >= lead.total_score));

  // 3. Contact confidence is honest: unverified is inferred, absent is unknown.
  const byName = Object.fromEntries(report.leads.map(lead => [lead.company, lead]));
  assert.equal(byName["شركة النيل للمقاولات"].contact.confidence, "verified");
  assert.equal(byName["مخبز الحرمين"].contact.confidence, "inferred");
  assert.equal(byName["مخبز الحرمين"].contact.route, "ahmed@harmain.example");
  assert.equal(byName["شركة الدلتا للأغذية"].contact.confidence, "unknown");

  // 4. Tenant B never leaks into A's report, and every query is tenant-scoped.
  const serialized = JSON.stringify(report);
  for (const secret of ["شركة باء السرية", "pb-secret-1", "صفقة باء السرية"]) {
    assert.ok(!serialized.includes(secret), "tenant B leaked: " + secret);
  }
  assert.ok(calls.length >= 2);
  for (const call of calls) {
    assert.match(call.sql, /tenant_slug\s*=\s*\?/u);
    assert.equal(call.args[0], "tenant-a");
  }
});

test("lead finder: Arabic-Indic digits normalize like phone_eg", () => {
  assert.equal(normalizeEgyptMobile("٠١٠٠١٢٣٤٥٦٧"), "01001234567");
  assert.equal(normalizeEgyptMobile("+٢٠ ١٠٠ ١٢٣ ٤٥٦٧"), "01001234567");
  assert.equal(normalizeEgyptMobile("٠١٠ ١٢٣٤ ٥٦٧"), null);
});

test("lead finder: a missing migration 025 reports غير متاح, not zero", async () => {
  const d1 = (message) => ({
    prepare() {
      return {
        bind() { return this; },
        async all() { throw new Error(message); },
      };
    },
  });

  const report = await findLeads({ DB: d1("D1_ERROR: no such table: business_customers") }, "tenant-a", { now: NOW });
  assert.equal(report.icp.customer_count, null);
  assert.equal(report.icp.top_quartile_size, null);
  assert.equal(report.icp.top_value_median_egp, null);
  assert.deepEqual(report.icp.criteria, []);
  assert.equal(report.leads.length, 0);
  assert.equal(report.excluded_count, null);
  assert.equal(report.dropped_signals, null);
  assert.equal(report.crm_write_proposal, null);
  assert.ok(report.notes_ar.some(note => note.includes("migration 025") && note.includes("غير متاح")));

  // Any other D1 failure is still an error, not a silent empty report.
  await assert.rejects(
    () => findLeads({ DB: d1("network down") }, "tenant-a", { now: NOW }),
    /network down/u,
  );
});
