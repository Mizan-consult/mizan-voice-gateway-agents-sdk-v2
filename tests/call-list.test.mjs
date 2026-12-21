// Focused verification for the call-list skill module.
//
// Run from this folder:  node --test test.mjs
// (Node 24 strips the TypeScript types; module.ts has no runtime imports.)
//
// One test, four things it proves on dummy data only:
//   1. six tenant-A leads with `--n 5` give exactly five ranked rows, each
//      with a one-line reason and talking points;
//   2. a null opportunity value is "غير متاح" and scores as UNKNOWN, never as
//      zero (a null-value lead outranks an otherwise identical zero-value one);
//   3. every D1 statement binds the tenant, tenant B never appears in tenant
//      A's sheet, and mixed-tenant rows are refused outright;
//   4. the rendered document prints EGP with its ISO code and never a phone.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  NOT_AVAILABLE, UNKNOWN_VALUE_POINTS, aggregateCandidates, buildCallList,
  loadCallListInputs, parseCallListOptions, renderCallSheet, scoreCandidate,
} from "../src/lib/skills/call-list.ts";

// Minimal D1 adapter over node:sqlite, shaped like the Worker's D1Database.
// Every prepared statement is recorded so the test can prove tenant scoping.
function d1(db, statements = []) {
  return {
    prepare(sql) {
      statements.push(sql);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
      };
    },
  };
}

function insert(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    .run(...columns.map(column => row[column]));
}

const SCHEMA = [
  `CREATE TABLE business_customers (
    tenant_slug TEXT NOT NULL, phone_key TEXT NOT NULL, display_name_enc TEXT,
    organization TEXT, source TEXT NOT NULL DEFAULT 'voice',
    first_seen_at INTEGER NOT NULL DEFAULT 0, last_seen_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_slug, phone_key))`,
  `CREATE TABLE business_opportunities (
    id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, phone_key TEXT, title TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'new', value_egp INTEGER,
    source_kind TEXT NOT NULL DEFAULT 'request', source_id TEXT, session_id TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE business_tasks (
    id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, phone_key TEXT, title TEXT NOT NULL,
    details TEXT, due_at INTEGER, status TEXT NOT NULL DEFAULT 'open', assignee TEXT,
    source_kind TEXT NOT NULL DEFAULT 'manual', source_id TEXT, session_id TEXT,
    created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE client_queries (
    id TEXT PRIMARY KEY, client_name TEXT, client_email TEXT, subject TEXT, message TEXT,
    status TEXT NOT NULL DEFAULT 'open', created_at TEXT, updated_at TEXT, tenant_id TEXT,
    client_phone TEXT, phone_key TEXT, session_id TEXT, kind TEXT NOT NULL DEFAULT 'request')`,
  `CREATE TABLE call_sessions (
    id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, direction TEXT NOT NULL DEFAULT 'inbound',
    caller_name_enc TEXT, caller_phone_enc TEXT, call_status TEXT NOT NULL DEFAULT 'completed',
    selected_doctor TEXT, selected_slot TEXT, booking_confirmed INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL DEFAULT 0, ended_at INTEGER, intent_id TEXT,
    intent_resolved INTEGER NOT NULL DEFAULT 0, handed_off INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE crm_contacts_secure (
    phone_key TEXT NOT NULL, tenant_id TEXT NOT NULL, contact_enc TEXT NOT NULL,
    total_calls INTEGER NOT NULL DEFAULT 0, last_call_at INTEGER, updated_at INTEGER NOT NULL,
    PRIMARY KEY (phone_key, tenant_id))`,
];

const now = new Date("2026-12-20T10:00:00Z");
const nowSec = Math.floor(now.getTime() / 1000);
const DAY = 86400;
const at = daysAgo => nowSec - Math.round(daysAgo * DAY);
const iso = epoch => new Date(epoch * 1000).toISOString();

test("call-list: --n 5 from 6 leads gives 5 ranked rows, null value stays غير متاح (not zero), tenant B never appears", async () => {
  const raw = new DatabaseSync(":memory:");
  for (const statement of SCHEMA) raw.exec(statement);

  // ---- Tenant A: six leads ------------------------------------------------
  insert(raw, "business_customers", {
    tenant_slug: "tenant-a", phone_key: "a1", organization: "أحمد للتكييف",
    source: "voice", first_seen_at: at(30), last_seen_at: at(4),
  });
  const opportunities = [
    ["opp-a1", "tenant-a", "a1", "تركيب تكييف مركزى", "negotiation", 25000, "request", "req-a1", null, at(20), at(4)],
    // No value recorded: unknown, not zero.
    ["opp-a2", "tenant-a", "a2", "عرض صيانة سنوية", "qualified", null, "request", "req-a2", "sess-a2", at(15), at(6)],
    ["opp-a3", "tenant-a", "a3", "تجربة صغيرة", "new", 0, "manual", null, null, at(5), at(1)],
    ["opp-a4", "tenant-a", "a4", "توريد أجهزة مكتب", "quotation", 80000, "quote", null, null, at(30), at(20)],
    ["opp-a5", "tenant-a", "a5", "استشارة سريعة", "new", 5000, "manual", null, null, at(60), at(40)],
  ];
  for (const [id, tenant, phone, title, stage, value, sourceKind, sourceId, sessionId, createdAt, updatedAt] of opportunities) {
    insert(raw, "business_opportunities", {
      id, tenant_slug: tenant, phone_key: phone, title, stage, value_egp: value,
      source_kind: sourceKind, source_id: sourceId, session_id: sessionId,
      status: "open", created_at: createdAt, updated_at: updatedAt,
    });
  }
  insert(raw, "client_queries", { id: "req-a1", tenant_id: "tenant-a", phone_key: "a1", session_id: null, kind: "request", subject: "صيانة تكييف", status: "open", created_at: iso(at(9)), updated_at: iso(at(9)) });
  insert(raw, "client_queries", { id: "req-a2", tenant_id: "tenant-a", phone_key: "a2", session_id: "sess-a2", kind: "request", subject: "متابعة عرض الصيانة", status: "open", created_at: iso(at(5)), updated_at: iso(at(5)) });
  insert(raw, "client_queries", { id: "req-a4", tenant_id: "tenant-a", phone_key: "a4", session_id: null, kind: "request", subject: "توريد أجهزة مكتب", status: "in_progress", created_at: iso(at(25)), updated_at: iso(at(20)) });
  insert(raw, "business_tasks", { id: "task-a1", tenant_slug: "tenant-a", phone_key: "a1", title: "متابعة دفعة الصيانة", due_at: at(2), status: "open", source_kind: "manual", created_at: at(3), updated_at: at(2) });
  insert(raw, "business_tasks", { id: "task-a6", tenant_slug: "tenant-a", phone_key: "a6", title: "زيارة ميدانية", due_at: at(-3), status: "open", source_kind: "manual", created_at: at(12), updated_at: at(10) });
  insert(raw, "call_sessions", { id: "sess-a2", tenant_slug: "tenant-a", intent_id: "callback_request", booking_confirmed: 0, handed_off: 0, started_at: at(2), ended_at: at(2) });
  insert(raw, "crm_contacts_secure", { phone_key: "a1", tenant_id: "tenant-a", contact_enc: "enc", total_calls: 3, last_call_at: at(5), updated_at: at(5) });

  // ---- Tenant B: real rows that must never leak into A's sheet ------------
  insert(raw, "business_customers", { tenant_slug: "tenant-b", phone_key: "b1", organization: "B-ONLY شركة", source: "voice", last_seen_at: at(1) });
  insert(raw, "business_opportunities", { id: "opp-b1", tenant_slug: "tenant-b", phone_key: "b1", title: "B-ONLY فرصة", stage: "new", value_egp: 999999, status: "open", created_at: at(2), updated_at: at(1) });
  insert(raw, "client_queries", { id: "req-b2", tenant_id: "tenant-b", phone_key: "b2", kind: "request", subject: "B-ONLY طلب", status: "open", created_at: iso(at(2)), updated_at: iso(at(2)) });

  // 1) The brief's --n is read, and the D1 load is tenant-scoped.
  const statements = [];
  const env = { DB: d1(raw, statements) };
  const options = parseCallListOptions("--n 5");
  assert.equal(options.n, 5);
  const loaded = await loadCallListInputs(env, "tenant-a", now);
  assert.deepEqual(loaded.unavailable, []);
  assert.equal(loaded.inputs.opportunities.length, 5);
  assert.equal(loaded.inputs.requests.length, 3);
  assert.ok(statements.length >= 5);
  for (const sql of statements) {
    assert.match(sql, /tenant_(?:slug|id)\s*=\s*\?/u, `every statement binds the tenant: ${sql.slice(0, 60)}`);
  }

  const list = buildCallList({ tenantSlug: "tenant-a", now, n: options.n, inputs: loaded.inputs, unavailableSources: loaded.unavailable });
  assert.equal(list.candidateCount, 6);
  assert.equal(list.rows.length, 5, "exactly --n rows when that many leads exist");
  assert.deepEqual(list.rows.map(row => row.rank), [1, 2, 3, 4, 5]);
  for (const row of list.rows) {
    assert.ok(row.reasonAr.trim().length > 0, "every row has a reason");
    assert.ok(row.talkingPoints.length >= 1, "every row has a talking point");
    assert.ok(row.callGoal.trim().length > 0);
  }

  // 2) The null value is "غير متاح" and scores as unknown, never as zero.
  const nullRow = list.rows.find(row => row.key === "phone:a2");
  assert.ok(nullRow, "the null-value lead is on the sheet");
  assert.equal(nullRow.valueEgp, null);
  assert.equal(nullRow.valueDisplay, NOT_AVAILABLE);
  assert.equal(nullRow.signals.value, UNKNOWN_VALUE_POINTS);
  assert.notEqual(UNKNOWN_VALUE_POINTS, 0);
  const pair = aggregateCandidates("tenant-a", {
    opportunities: [
      { id: "opp-null", tenantSlug: "tenant-a", phoneKey: "pair-null", title: "بدون قيمة", stage: "new", valueEgp: null, status: "open", sourceKind: null, sourceId: null, sessionId: null, createdAt: at(5), updatedAt: at(5) },
      { id: "opp-zero", tenantSlug: "tenant-a", phoneKey: "pair-zero", title: "قيمة صفر", stage: "new", valueEgp: 0, status: "open", sourceKind: null, sourceId: null, sessionId: null, createdAt: at(5), updatedAt: at(5) },
    ],
    requests: [], tasks: [], customers: [], calls: [], contacts: [],
  }, now);
  const nullScore = scoreCandidate(pair.find(candidate => candidate.key === "phone:pair-null"), now);
  const zeroScore = scoreCandidate(pair.find(candidate => candidate.key === "phone:pair-zero"), now);
  assert.ok(nullScore.composite > zeroScore.composite, "unknown value outranks a recorded zero, not ties it");

  // 3) Tenant B exists but is invisible from A, and mixed rows are refused.
  const tenantB = await loadCallListInputs({ DB: d1(raw) }, "tenant-b", now);
  assert.ok(tenantB.inputs.opportunities.some(row => row.title === "B-ONLY فرصة"));
  assert.throws(() => aggregateCandidates("tenant-a", tenantB.inputs, now), /tenant_mismatch/u);
  const document = renderCallSheet(list);
  assert.doesNotMatch(document, /B-ONLY/u);
  assert.ok(list.rows.every(row => !row.label.includes("B-ONLY")
    && !row.reasonAr.includes("B-ONLY")
    && row.talkingPoints.every(point => !point.includes("B-ONLY"))
    && row.sources.every(source => !/-b\d/u.test(source))));

  // 4) EGP keeps its ISO code; a phone number is never printed.
  assert.match(document, /\(EGP\)/u);
  assert.match(document, new RegExp(NOT_AVAILABLE));
  assert.doesNotMatch(document, /01[0125]\d{8}/u);
});
