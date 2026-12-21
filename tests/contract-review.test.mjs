// Focused verification for the contract-review skill (deliverable module.ts).
// One fixture, four verifiable outcomes:
//   1. an MSA whose liability clause is uncapped produces a red flag whose
//      quote is the exact clause, character for character - and every quote
//      in the review is a verbatim slice of the contract, never a paraphrase;
//   2. a contract with no governing-law clause lists it as missing: the law
//      is never assumed to be Egyptian and no jurisdiction is filled in;
//   3. an unreadable section is "غير متاح" - its fields and its numbers are
//      never extracted or guessed;
//   4. tenant B can never read or write tenant A's review document or task.
// Run: node --test test.mjs   (Node 24 strips the TypeScript types itself)
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  NOT_AVAILABLE,
  readBusinessDocuments,
  renderOwnerSummaryEgyptianAr,
  renderReviewDocumentMsa,
  reviewContract,
  runContractReview,
  saveContractReview,
} from "../src/lib/skills/contract-review.ts";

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

const count = (raw, sql, ...args) => raw.prepare(sql).get(...args)?.n ?? 0;

const LIABILITY_CLAUSE = [
  "4. المسؤولية",
  "يكون الطرف الثاني مسؤولًا عن جميع الأضرار المباشرة وغير المباشرة دون حد أقصى للمسؤولية، ولا يسري أي سقف على المسؤولية.",
].join("\n");
const UNREADABLE_LINE = "تقدم الخدمة «كما هي» ومدة الضمان 24 شهرًا من التسليم. [صفحة غير مقروءة ��]";

const CONTRACT = [
  "اتفاقية خدمات (MSA)",
  "",
  "1. الأطراف",
  "بين كل من: شركة النور للتجارة ش.ذ.م.م، سجل تجاري 12345، ومقرها القاهرة (الطرف الأول) وشركة دلتا للبرمجيات ش.م.م، ومقرها الجيزة (الطرف الثاني).",
  "",
  "2. المدة والتجديد",
  "مدة الاتفاقية سنة واحدة تبدأ من 2026-01-01، وتتجدد تلقائيًا لسنة أخرى ما لم يخطر أحد الطرفين الآخر كتابةً قبل 60 يومًا من نهايتها.",
  "",
  "3. المقابل المالي والسداد",
  "يسدد الطرف الثاني قيمة الخدمات خلال 30 يومًا من استلامه فاتورة صحيحة على البريد المسجل.",
  "",
  LIABILITY_CLAUSE,
  "",
  "5. التعويض",
  "يعوّض الطرف الثاني الطرف الأول عن أي وكل المطالبات الناشئة عن الخدمات.",
  "",
  "6. الضمانات",
  UNREADABLE_LINE,
  "",
  "7. ملاحظات",
  "أي تعديل على الاتفاقية يكون بموافقة كتابية من الطرفين.",
].join("\n");

test("contract-review: exact clause quotes, missing is not assumed, unreadable stays unavailable, tenants stay apart", async () => {
  const raw = new DatabaseSync(":memory:");
  // The real shapes: business_documents carries the kind CHECK from migration 025.
  raw.exec(`
    CREATE TABLE tenants (slug TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE business_documents (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
      phone_key TEXT, kind TEXT NOT NULL CHECK(kind IN ('report','quotation','invoice_ref','attachment','note')),
      title TEXT NOT NULL, reference TEXT, session_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE company_tasks (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
      parent_id TEXT UNIQUE, role TEXT NOT NULL, brief TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', result TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      touched INTEGER NOT NULL DEFAULT (unixepoch()), reviewed_by TEXT, delivery_id TEXT);
    INSERT INTO tenants(slug,status) VALUES ('tenant-a','active'),('tenant-b','active');
  `);
  const env = { DB: d1(raw) };
  const now = new Date("2026-12-21T09:00:00Z");

  const review = reviewContract("tenant-a", { text: CONTRACT, now, source: "paste" });
  const document = renderReviewDocumentMsa(review);
  const summary = renderOwnerSummaryEgyptianAr(review);

  // ---- 1. Uncapped liability: a red flag quoting the exact clause ----------
  const red = review.findings.find(finding => finding.severity === "red" && finding.category === "liability");
  assert.ok(red, "an uncapped liability clause is a red flag");
  assert.equal(red.quote, LIABILITY_CLAUSE, "the quote is the exact clause, not a paraphrase");
  assert.equal(red.clause, "4");
  assert.ok(document.includes(LIABILITY_CLAUSE.split("\n").map(line => "> " + line).join("\n")), "the document shows the exact clause text, quoted line by line");
  for (const finding of review.findings) {
    if (finding.quote) assert.ok(CONTRACT.includes(finding.quote), "every quote is verbatim from the contract: " + finding.id);
  }
  assert.match(red.issue, /سقف|مسؤولية/u);

  // ---- 2. No governing-law clause: missing, never assumed Egyptian ---------
  assert.equal(review.fields.governing_law.status, "missing");
  assert.equal(review.fields.governing_law.value, null, "no jurisdiction is filled in");
  assert.equal(review.fields.governing_law.quote, null);
  assert.ok(review.missing.some(entry => entry.key === "governing_law" && entry.status === "missing"));
  assert.equal(document.includes("القانون المصري"), false, "Egyptian law is never assumed");
  assert.match(document, /\[ناقص\][^\n]*القانون الحاكم/u);

  // ---- 3. Unreadable section: "غير متاح", never filled in ------------------
  assert.equal(review.unreadable.length, 1);
  assert.equal(review.unreadable[0].id, "6");
  assert.equal(review.fields.warranty.status, "unavailable");
  assert.equal(review.fields.warranty.value, NOT_AVAILABLE);
  assert.deepEqual(review.fields.warranty.numbers, [], "nothing is mined from an unreadable section");
  assert.equal(document.includes("24 شهر"), false, "the unreadable line's number never appears");
  assert.match(document, /الضمانات\*\*: غير متاح/u);
  assert.match(document, /ليست استشارة قانونية/u);
  assert.match(document, /محامي/u);
  assert.match(summary, /مش محامي/u);

  // ---- Persistence: index row + one review task, no external write --------
  const saved = await saveContractReview(env, "tenant-a", { text: CONTRACT, now });
  assert.equal(saved.ok, true, saved.detail);
  assert.equal(saved.verified, true);
  assert.equal(saved.status, "prepared_for_review");
  assert.equal(saved.externalWrite, false, "the skill never writes outside Mizan");
  assert.match(saved.reviewTaskId, /^owner-/u);
  assert.equal(raw.prepare("SELECT state FROM company_tasks WHERE id=?").get(saved.reviewTaskId).state, "review");
  assert.equal(raw.prepare("SELECT role FROM company_tasks WHERE id=?").get(saved.reviewTaskId).role, "contract-review");

  // A retried brief is idempotent: same text, same document.
  const retried = await runContractReview(env, "tenant-a", CONTRACT, now);
  assert.ok(retried.includes(saved.documentId), "a retried brief resolves to the same document");
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-a'"), 1);

  // ---- 4. Tenant isolation ------------------------------------------------
  assert.deepEqual(await readBusinessDocuments(env, "tenant-b"), [], "tenant B sees none of tenant A's documents");
  const tenantADocuments = await readBusinessDocuments(env, "tenant-a");
  assert.equal(tenantADocuments.some(entry => entry.id === saved.documentId), true);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b' AND id=?", saved.documentId), 0);

  const other = await saveContractReview(env, "tenant-b", { text: CONTRACT, now });
  assert.equal(other.ok, true, other.detail);
  assert.notEqual(other.documentId, saved.documentId, "the tenant is part of the id");
  assert.notEqual(other.reviewTaskId, saved.reviewTaskId);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-a'"), 1);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 1);
  assert.equal(raw.prepare("SELECT tenant_slug FROM business_documents WHERE id=?").get(other.documentId).tenant_slug, "tenant-b");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(saved.reviewTaskId).tenant_slug, "tenant-a");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(other.reviewTaskId).tenant_slug, "tenant-b");
});
