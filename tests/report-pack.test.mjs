// Focused verification for the report-pack skill (src/lib/skills/report-pack.ts).
// One test, four properties the skill must never lose:
//   1. a pack with one dead report still delivers: the combined artifact holds
//      the live report, names the dead one, and asks the owner nothing;
//   2. a requested cadence is never stored as if it were a live schedule: with
//      no scheduler in the runtime, the only real recurring thing is a dated
//      reminder task, and a stored "active" claim without a scheduler row is
//      downgraded on load;
//   3. tenant isolation: another tenant cannot load, list, run or extend a pack,
//      and a member report must belong to the caller's tenant;
//   4. no member is retried, and a member's error text never enters the output.
// Dummy data only. Run: node --test test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MISSING_AR, listPacks, loadPack, runPack, savePack } from '../src/lib/skills/report-pack.ts';

// Minimal D1 adapter over an in-memory SQLite database, same shape as the repo's harness.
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

const NOW = new Date('2026-12-20T09:00:00+02:00'); // Sunday, Cairo
const LIVE = 'rpt-' + '1'.repeat(40);
const DEAD = 'rpt-' + '2'.repeat(40);
const FOREIGN = 'rpt-' + '3'.repeat(40);
const cairoFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
});
const cairoDay = epoch => {
  const parts = cairoFormatter.formatToParts(new Date(epoch * 1000));
  const part = type => parts.find(entry => entry.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};

function openFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tenants (slug TEXT PRIMARY KEY);
    INSERT INTO tenants (slug) VALUES ('tenant-a'), ('tenant-b');
    CREATE TABLE report_definitions (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
      name TEXT NOT NULL, definition TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE business_tasks (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
      phone_key TEXT, title TEXT NOT NULL, details TEXT, due_at INTEGER,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','done','cancelled')),
      assignee TEXT, source_kind TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('request','opportunity','manual','chat','call')),
      source_id TEXT, session_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
  `);
  const insert = db.prepare('INSERT INTO report_definitions (id,tenant_slug,name,definition) VALUES (?,?,?,?)');
  insert.run(LIVE, 'tenant-a', 'تقرير المبيعات الشهري', '{}');
  insert.run(DEAD, 'tenant-a', 'تقرير المكالمات', '{}');
  insert.run(FOREIGN, 'tenant-b', 'تقرير المبيعات الشهري', '{}');
  return { db, env: { DB: d1(db) } };
}

test('report-pack: a dead report still ships, a cadence is a reminder not a schedule, tenants stay apart', async () => {
  const { db, env } = openFixture();
  const calls = [];
  const runReport = async id => {
    calls.push(id);
    // The error text names another tenant on purpose: it must never be echoed.
    if (id === DEAD) throw new Error('call_sessions unavailable for tenant-b');
    return { document: '## تقرير المبيعات الشهري\n\nالإجمالي: 12,400 EGP\n\n- يناير: 12,400 EGP' };
  };

  // --- 1. Save: the cadence is a request plus a real reminder task.
  const saved = await savePack(env, 'tenant-a', {
    name: 'حزمة المالك', reports: [LIVE, DEAD], cadence: 'weekly', channels: ['portal'],
  }, NOW);
  assert.equal(saved.ok, true);
  assert.equal(saved.pack.tenant, 'tenant-a');
  assert.equal(saved.pack.schedule.active, false, 'no scheduler exists, so nothing is scheduled');
  assert.equal(saved.pack.schedule.state, 'reminder');
  assert.equal(saved.pack.schedule.scheduler_ref, null);
  assert.ok(saved.pack.schedule.reminder_task_id, 'the reminder is the real recurring thing');
  assert.match(saved.detail, /مفيش تشغيل تلقائي/u);
  assert.ok(!/هتشتغل لوحدها|اتجدولت|هيتشغل تلقائي/u.test(saved.detail), 'never claims an automatic run');

  const storedRow = db.prepare('SELECT definition FROM report_definitions WHERE id=? AND tenant_slug=?').get(saved.pack.id, 'tenant-a');
  assert.ok(storedRow, 'the pack is one tenant-scoped definition row');
  assert.ok(!/"active":true/u.test(storedRow.definition), 'no stored active schedule');
  assert.ok(!/cron/u.test(storedRow.definition), 'no cron string stored');
  const stored = JSON.parse(storedRow.definition);
  assert.equal(stored.schedule.active, false);
  assert.equal(stored.schedule.scheduler_ref, null);

  const reminder = db.prepare('SELECT id,tenant_slug,due_at,status FROM business_tasks WHERE id=?').get(saved.pack.schedule.reminder_task_id);
  assert.equal(reminder.tenant_slug, 'tenant-a');
  assert.equal(reminder.status, 'open');
  assert.equal(cairoDay(reminder.due_at), '2026-12-24', 'next Thursday 08:00 Cairo');

  // A stored claim of an active schedule, with no scheduler row behind it, is
  // downgraded on load rather than repeated to the owner.
  db.prepare('UPDATE report_definitions SET definition=? WHERE id=?').run(JSON.stringify({
    ...stored, schedule: { active: true, state: 'reminder', scheduler_ref: null, reminder_task_id: reminder.id },
  }), saved.pack.id);
  const downgraded = await loadPack(env, 'tenant-a', saved.pack.id);
  assert.equal(downgraded.schedule.active, false);
  assert.equal(downgraded.schedule.state, 'reminder');
  db.prepare('UPDATE report_definitions SET definition=? WHERE id=?').run(storedRow.definition, saved.pack.id);

  // --- 2. Run now: one dead report, one combined artifact, no question.
  const run = await runPack(env, 'tenant-a', saved.pack.id, { runReport, now: NOW });
  assert.deepEqual(calls, [LIVE, DEAD], 'each member tried exactly once, in order, never retried');
  assert.equal(run.included, 1);
  assert.equal(run.failed, 1);
  const document = run.artifact.document;
  assert.ok(document.startsWith('## '), 'one artifact document, discoverable by its leading "## "');
  assert.match(document, /تقرير المبيعات الشهري/u);
  assert.match(document, /12,400 EGP/u);
  assert.equal((document.match(/12,400 EGP/gu) ?? []).length, 2, 'the report is embedded verbatim, never recomputed');
  assert.match(document, /تقرير المكالمات/u, 'the dead report is named');
  assert.match(document, new RegExp(MISSING_AR, 'u'), 'the gap is غير متاح');
  assert.match(document, /### الفجوات في الحزمة/u);
  assert.equal(run.members[1].ok, false);
  assert.equal(run.members[1].reason, MISSING_AR);
  assert.equal(run.members[1].document, null, 'a dead report contributes no number');
  assert.ok(!('question' in run), 'a scheduled run never asks');
  assert.equal(run.question, undefined);
  assert.ok(!/[؟?]/u.test(run.detail), 'the reply asks nothing');
  assert.ok(!/[؟?]/u.test(run.voice_summary), 'the voice summary asks nothing');
  assert.ok(!document.includes('tenant-b') && !run.detail.includes('tenant-b'), 'a member error text never leaks');
  assert.match(document, /المنشأة: tenant-a/u);
  assert.match(document, /مفيش تشغيل تلقائي/u, 'the artifact says the cadence is not automatic');
  assert.equal(db.prepare('SELECT due_at FROM business_tasks WHERE id=?').get(reminder.id).due_at, reminder.due_at, 'a run before the date does not push the reminder');

  // --- 3. Tenant isolation: load, list, run and save all refuse another tenant.
  assert.equal(await loadPack(env, 'tenant-b', saved.pack.id), null);
  assert.deepEqual((await listPacks(env, 'tenant-b')).packs, []);
  await assert.rejects(() => runPack(env, 'tenant-b', saved.pack.id, { runReport, now: NOW }), /pack_not_found/u);
  const foreign = await savePack(env, 'tenant-b', {
    name: 'حزمة المالك', reports: [LIVE], cadence: 'weekly',
  }, NOW);
  assert.equal(foreign.ok, false);
  assert.match(foreign.detail, /منشأتك/u, 'a member report from another tenant is refused');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM report_definitions WHERE tenant_slug='tenant-b' AND id LIKE 'pack-%'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM business_tasks WHERE tenant_slug='tenant-b'").get().n, 0);
  assert.ok(!calls.includes(FOREIGN), 'the foreign report was never run');
});
