// Focused verification for the crm-autopilot skill module.
//
// Run from this folder:  node --test test.mjs
// (Node 24 strips the TypeScript types; module.ts has no runtime imports.)
//
// One test, four things it proves on dummy data only:
//   1. a deal untouched for 15 days appears EXACTLY ONCE in the next-step queue,
//      with its owner and its date (and its missing value stays "غير متاح");
//   2. an unapproved stage write leaves the stage unchanged: the proposal is an
//      approval task in state 'review', and only an approved task applies;
//   3. a duplicate pair is PROPOSED, never merged without approval (nothing is
//      deleted even after the approved merge);
//   4. tenant isolation: tenant B sees none of tenant A's queue, hygiene or
//      timeline, and cannot apply tenant A's approval task.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  CRM_AUTOPILOT_SCHEMA, NOT_AVAILABLE,
  applyApprovedMerge, applyApprovedStageChange, buildNextStepQueue, cairoIsoDate,
  logActivity, proposeMerge, proposeStageChange, runHygieneSweep,
} from "../src/lib/skills/crm-autopilot.ts";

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

const DAY = 86_400;
// Fixed clock for the run: 2026-01-15T00:00:00Z, in the past, so no activity is "future".
const NOW = 1_768_435_200;
const DUE = NOW + 2 * DAY;

// The native ledger as migration-025 creates it, plus tenants and company_tasks
// (migration-009) which carry the approval. Only the columns this skill reads.
function coreSchema(raw) {
  raw.exec(`
    CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE business_customers (tenant_slug TEXT NOT NULL, phone_key TEXT NOT NULL,
      display_name_enc TEXT, organization TEXT, source TEXT NOT NULL DEFAULT 'voice',
      first_seen_at INTEGER NOT NULL DEFAULT (unixepoch()), last_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (tenant_slug, phone_key));
    CREATE TABLE business_opportunities (id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, phone_key TEXT,
      title TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'new'
        CHECK(stage IN ('new','qualified','quotation','negotiation','won','lost','on_hold')),
      value_egp INTEGER, source_kind TEXT NOT NULL DEFAULT 'request',
      source_id TEXT, session_id TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed_won','closed_lost','cancelled')),
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE business_tasks (id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, phone_key TEXT,
      title TEXT NOT NULL, details TEXT, due_at INTEGER,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','done','cancelled')),
      assignee TEXT, source_kind TEXT NOT NULL DEFAULT 'manual', source_id TEXT, session_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE business_documents (id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, phone_key TEXT,
      kind TEXT NOT NULL, title TEXT NOT NULL, reference TEXT, session_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE company_tasks (id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT 'w',
      parent_id TEXT, role TEXT NOT NULL, brief TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
      result TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      touched INTEGER NOT NULL DEFAULT (unixepoch()), reviewed_by TEXT, delivery_id TEXT);
  `);
  for (const statement of CRM_AUTOPILOT_SCHEMA) raw.exec(statement);
}

function seed() {
  const raw = new DatabaseSync(":memory:");
  coreSchema(raw);
  raw.exec(`INSERT INTO tenants(id,slug,name) VALUES
    ('t-a','tenant-a','منشأة ألف'), ('t-b','tenant-b','منشأة باء');`);
  raw.exec(`
    INSERT INTO business_customers(tenant_slug,phone_key,organization,source,first_seen_at,last_seen_at)
      VALUES ('tenant-a','pk-a1','مؤسسة النور','voice',${NOW - 90 * DAY},${NOW - 15 * DAY});
    INSERT INTO business_opportunities(id,tenant_slug,phone_key,title,stage,value_egp,status,created_at,updated_at) VALUES
      ('opp-a1','tenant-a','pk-a1','تجديد عقد النور','new',25000,'open',${NOW - 40 * DAY},${NOW - 15 * DAY}),
      ('opp-a2','tenant-a',NULL,'استفسار بدون قيمة','qualified',NULL,'open',${NOW - 2 * DAY},${NOW - DAY}),
      ('opp-a3','tenant-a','pk-dup','صيانة فرع المعادي','quotation',8000,'open',${NOW - 9 * DAY},${NOW - 3 * DAY}),
      ('opp-a4','tenant-a','pk-dup','صيانة  فرع المعادي','negotiation',9000,'open',${NOW - 8 * DAY},${NOW - 2 * DAY});
    INSERT INTO business_tasks(id,tenant_slug,title,status,due_at,assignee,source_kind,source_id,created_at,updated_at) VALUES
      ('task-a1','tenant-a','اتصال بمؤسسة النور','open',${DUE},'سارة','opportunity','opp-a1',${NOW - 20 * DAY},${NOW - 15 * DAY}),
      ('task-a2','tenant-a','متابعة عرض النور','open',${DUE + DAY},'خالد','opportunity','opp-a1',${NOW - 20 * DAY},${NOW - 16 * DAY});
    INSERT INTO business_documents(id,tenant_slug,phone_key,kind,title,created_at)
      VALUES ('doc-a1','tenant-a','pk-a1','quotation','عرض سعر النور',${NOW - 5 * DAY});
    INSERT INTO business_opportunities(id,tenant_slug,phone_key,title,stage,value_egp,status,created_at,updated_at) VALUES
      ('opp-b1','tenant-b','pk-b1','تجديد عقد النور','new',25000,'open',${NOW - 40 * DAY},${NOW - 15 * DAY});
    INSERT INTO business_tasks(id,tenant_slug,title,status,due_at,assignee,source_kind,source_id,created_at,updated_at) VALUES
      ('task-b1','tenant-b','متابعة باء','open',${DUE},'منى','opportunity','opp-b1',${NOW - 20 * DAY},${NOW - 15 * DAY});
  `);
  return { raw, env: { DB: d1(raw) } };
}

test("crm-autopilot: quiet deal queued once with owner and date, stage waits for approval, duplicates proposed only, tenant isolation", async () => {
  const { raw, env } = seed();
  const stageOf = id => raw.prepare("SELECT stage FROM business_opportunities WHERE id=?").get(id).stage;

  // 1) A deal untouched for 15 days appears exactly once, with owner and date.
  const queue = await buildNextStepQueue(env, "tenant-a", { now: NOW });
  assert.equal(queue.available, true);
  const a1 = queue.rows.filter(row => row.opportunity_id === "opp-a1");
  assert.equal(a1.length, 1, "the quiet deal appears once, not once per task");
  assert.equal(a1[0].owner, "سارة");
  assert.equal(a1[0].due_display, cairoIsoDate(DUE));
  assert.equal(a1[0].quiet, true);
  assert.equal(a1[0].quiet_days, 15);
  assert.equal(a1[0].documents_count, 1);
  assert.equal(a1[0].customer_organization, "مؤسسة النور");
  const a2 = queue.rows.find(row => row.opportunity_id === "opp-a2");
  assert.equal(a2.quiet, false, "a deal touched yesterday is not quiet");
  assert.equal(a2.value_display, NOT_AVAILABLE, "a missing value is غير متاح, never 0");
  assert.equal(a2.owner, NOT_AVAILABLE, "a missing owner is غير متاح");
  assert.equal(a2.documents_count, null, "no customer link means an unknown document count, not zero");

  // 2) The proposal is an approval task; without approval the stage is unchanged.
  const proposal = await proposeStageChange(env, "tenant-a", {
    opportunityId: "opp-a1", toStage: "qualified", evidence: "العميل طلب عرض سعر", createdBy: "owner-a",
  });
  assert.equal(proposal.ok, true);
  assert.equal(proposal.created, true);
  assert.equal(stageOf("opp-a1"), "new", "proposing never writes the stage");
  const taskRow = raw.prepare("SELECT tenant_slug,role,state FROM company_tasks WHERE id=?").get(proposal.taskId);
  assert.deepEqual({ ...taskRow }, { tenant_slug: "tenant-a", role: "crm-autopilot", state: "review" });
  const blocked = await applyApprovedStageChange(env, "tenant-a", proposal.taskId);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "approval_required");
  assert.equal(stageOf("opp-a1"), "new", "an unapproved stage write leaves the stage unchanged");
  const foreign = await applyApprovedStageChange(env, "tenant-b", proposal.taskId);
  assert.equal(foreign.ok, false);
  assert.equal(foreign.code, "not_found", "tenant B cannot apply tenant A's approval");
  assert.equal(stageOf("opp-a1"), "new");
  raw.prepare("UPDATE company_tasks SET state='approved',reviewed_by='owner-a' WHERE id=? AND tenant_slug='tenant-a'").run(proposal.taskId);
  const applied = await applyApprovedStageChange(env, "tenant-a", proposal.taskId);
  assert.equal(applied.ok, true);
  assert.equal(applied.verified, true, "success is only reported after the D1 re-read");
  assert.equal(applied.stage, "qualified");
  assert.equal(stageOf("opp-a1"), "qualified");
  assert.equal((await applyApprovedStageChange(env, "tenant-a", proposal.taskId)).code, "already_applied");

  // 3) A duplicate pair is proposed, not merged without approval.
  const hygiene = await runHygieneSweep(env, "tenant-a", { now: NOW });
  const duplicate = hygiene.proposals.find(item =>
    item.kind === "duplicate_opportunity" && item.record_ids.includes("opp-a3") && item.record_ids.includes("opp-a4"));
  assert.ok(duplicate, "the same customer and folded title is proposed as a duplicate");
  assert.equal(duplicate.requires_approval, true);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM business_opportunities WHERE id IN ('opp-a3','opp-a4') AND status='open'").get().n, 2);
  const merge = await proposeMerge(env, "tenant-a", { primaryId: "opp-a3", duplicateId: "opp-a4" });
  assert.equal(merge.ok, true);
  const mergeBlocked = await applyApprovedMerge(env, "tenant-a", merge.taskId);
  assert.equal(mergeBlocked.ok, false);
  assert.equal(mergeBlocked.code, "approval_required");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM business_opportunities WHERE id IN ('opp-a3','opp-a4') AND status='open'").get().n, 2,
    "nothing is merged before approval");
  raw.prepare("UPDATE company_tasks SET state='approved',reviewed_by='owner-a' WHERE id=?").run(merge.taskId);
  const merged = await applyApprovedMerge(env, "tenant-a", merge.taskId);
  assert.equal(merged.ok, true);
  assert.equal(merged.verified, true);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM business_opportunities WHERE id IN ('opp-a3','opp-a4')").get().n, 2,
    "the approved merge cancels the duplicate and never deletes it");
  assert.equal(raw.prepare("SELECT status FROM business_opportunities WHERE id='opp-a4'").get().status, "cancelled");

  // 4) Tenant isolation across queue, hygiene, timeline and approvals.
  const queueB = await buildNextStepQueue(env, "tenant-b", { now: NOW });
  assert.deepEqual(queueB.rows.map(row => row.opportunity_id), ["opp-b1"]);
  const hygieneB = await runHygieneSweep(env, "tenant-b", { now: NOW });
  assert.ok(hygieneB.proposals.every(item => !item.record_ids.some(id => id.startsWith("opp-a") || id === "task-a1")));
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug='tenant-b'").get().n, 0);
  const noApproval = await logActivity(env, "tenant-a", { kind: "call", summary: "مكالمة بدون طلب", approved: false });
  assert.equal(noApproval.ok, false);
  assert.equal(noApproval.code, "approval_required");
  const activityA = await logActivity(env, "tenant-a", {
    kind: "call", summary: "مكالمة مع مؤسسة النور: طلب عرض سعر", opportunityId: "opp-a1",
    occurredAt: NOW - 3600, idempotencyKey: "call-1", approved: true,
  });
  assert.equal(activityA.ok, true);
  const replayA = await logActivity(env, "tenant-a", {
    kind: "call", summary: "مكالمة مع مؤسسة النور: طلب عرض سعر", opportunityId: "opp-a1",
    occurredAt: NOW - 3600, idempotencyKey: "call-1", approved: true,
  });
  assert.equal(replayA.replayed, true, "the same key is one timeline entry");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM crm_autopilot_activities WHERE tenant_slug='tenant-a'").get().n, 3,
    "call-1 once, plus one note for each approved stage and merge");
  const activityB = await logActivity(env, "tenant-b", {
    kind: "call", summary: "مكالمة خاصة بمنشأة باء", occurredAt: NOW - 3600, idempotencyKey: "call-1", approved: true,
  });
  assert.equal(activityB.ok, true);
  assert.notEqual(activityB.id, activityA.id, "the same key under another tenant is another record");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM crm_autopilot_activities WHERE tenant_slug='tenant-b'").get().n, 1);
  await assert.rejects(buildNextStepQueue(env, "tenant-a' OR 1=1 --", { now: NOW }), /invalid_tenant_slug/);
});
