// Focused verification for the report-builder skill (src/lib/skills/report-builder.ts).
// One test, four properties the skill must never lose:
//   1. a plain-language request becomes a definition whose SQL touches only
//      whitelisted, tenant-scoped columns - injection text never reaches SQL;
//   2. a dead source renders "غير متاح" and names it, never zero;
//   3. a partial month is labelled and compared with the same elapsed window of
//      the prior month, never with a full one;
//   4. a tenant only ever reads its own saved definitions and data.
// Dummy data only. Run: node --test test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  MISSING_AR, SOURCE_WHITELIST, compileReport, draftReportRequest, loadReportDefinition,
  listReportDefinitions, periodsFor, runReportBuilder, runSavedReport, saveReportDefinition,
} from '../src/lib/skills/report-builder.ts';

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

const NOW = new Date('2026-12-20T09:00:00+02:00');
const TODAY = '2026-12-20';
const epoch = iso => Math.floor(new Date(iso).getTime() / 1000);
const REQUEST = 'اعمل لي تقرير شهري للإيراد حسب المرحلة';

function openFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tenants (slug TEXT PRIMARY KEY);
    INSERT INTO tenants (slug) VALUES ('tenant-a'), ('tenant-b');
    CREATE TABLE business_opportunities (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, phone_key TEXT, title TEXT NOT NULL,
      stage TEXT NOT NULL, value_egp INTEGER, source_kind TEXT NOT NULL DEFAULT 'manual',
      source_id TEXT, session_id TEXT, status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE report_definitions (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
      name TEXT NOT NULL, definition TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
  `);
  const opportunity = db.prepare(`INSERT INTO business_opportunities
    (id,tenant_slug,title,stage,value_egp,source_kind,status,created_at,updated_at)
    VALUES (?,?,?,?,?,'manual','open',?,?)`);
  // Tenant A: 12,000 EGP of Dec pipeline (new 5,000 + qualified 7,000) and 3,000 EGP in Nov.
  opportunity.run('a-new', 'tenant-a', 'توريد أجهزة', 'new', 5000, epoch('2026-12-05T10:00:00Z'), epoch('2026-12-05T10:00:00Z'));
  opportunity.run('a-qual', 'tenant-a', 'صيانة سنوية', 'qualified', 7000, epoch('2026-12-10T10:00:00Z'), epoch('2026-12-10T10:00:00Z'));
  opportunity.run('a-nov', 'tenant-a', 'عقد نوفمبر', 'new', 3000, epoch('2026-11-10T10:00:00Z'), epoch('2026-11-10T10:00:00Z'));
  // Tenant B: a huge deal that must stay invisible to tenant A.
  opportunity.run('b-dec', 'tenant-b', 'صفقة ب', 'new', 999999, epoch('2026-12-06T10:00:00Z'), epoch('2026-12-06T10:00:00Z'));
  return { db, env: { DB: d1(db) } };
}

test('report-builder: whitelisted tenant-scoped SQL, dead source غير متاح, labelled partial month, tenant isolation', async () => {
  const { env } = openFixture();

  // --- 1. The request becomes a saved-shape definition over whitelisted columns.
  const draft = await draftReportRequest(REQUEST, { tenant: 'tenant-a', now: NOW });
  assert.equal(draft.ok, true);
  const definition = draft.definition;
  assert.equal(definition.tenant, 'tenant-a');
  assert.equal(definition.cadence, 'monthly');
  assert.deepEqual(definition.period, { kind: 'month' });
  assert.deepEqual(definition.group_by, { source: 'opportunities', column: 'stage' });
  assert.equal(definition.metrics.length, 1);
  assert.equal(definition.metrics[0].source, 'opportunities');
  assert.equal(definition.metrics[0].column, 'value_egp');
  assert.ok(definition.assumptions.some(line => /تقديرية/u.test(line)), 'deal value is labelled a forecast');

  // The compiled SQL: whitelisted identifiers only, tenant bound, no injected text.
  const periods = periodsFor(definition.period, TODAY);
  const compiled = compileReport(definition, 'tenant-a', periods).metrics[0];
  const query = compiled.grouped;
  assert.equal(compiled.current.args[0], 'tenant-a', 'the total query is tenant-bound too');
  assert.equal(query.source, 'opportunities');
  assert.equal(query.args[0], 'tenant-a', 'tenant is a bound parameter');
  assert.ok(!query.args.includes('tenant-b'));
  assert.match(query.sql, /FROM business_opportunities/u);
  assert.match(query.sql, /WHERE tenant_slug=\?/u);
  assert.match(query.sql, /GROUP BY stage/u);
  assert.ok(!/;|--|\/\*|\b(?:DROP|DELETE|UPDATE|INSERT|ALTER|ATTACH|PRAGMA)\b/iu.test(query.sql), 'no statement stacking');
  const allowed = new Set(['SELECT', 'FROM', 'WHERE', 'AND', 'GROUP', 'BY', 'ORDER', 'LIMIT', 'AS',
    'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'bucket', 'value', 'row_count', 'business_opportunities',
    'tenant_slug', 'created_at', 'stage', 'value_egp']);
  for (const token of query.sql.match(/[A-Za-z_][A-Za-z0-9_]*/gu)) {
    assert.ok(allowed.has(token), `identifier outside the whitelist: ${token}`);
  }
  const injected = await draftReportRequest(`${REQUEST}'; DROP TABLE tenants; --`, { tenant: 'tenant-a', now: NOW });
  assert.equal(injected.ok, true);
  assert.equal(compileReport(injected.definition, 'tenant-a', periods).metrics[0].grouped.sql, query.sql, 'request text never becomes SQL');

  // --- 2/3. Run it: numbers, no tenant B, labelled partial month, like-for-like prior.
  const run = await runReportBuilder(env, 'tenant-a', REQUEST, {}, NOW);
  assert.equal(run.ok, true);
  assert.equal(run.saved?.ok, true);
  const document = run.document;
  assert.match(document, /5,000 EGP/u);
  assert.match(document, /7,000 EGP/u);
  assert.match(document, /12,000 EGP/u);
  assert.match(document, /3,000 EGP/u, 'prior window total is shown');
  assert.ok(!document.includes('999,999'), 'tenant B data never enters tenant A');
  assert.match(document, /شهر جزئي/u, 'a partial month is labelled');
  assert.match(document, /نفس المدة من الشهر السابق/u, 'prior window is the same elapsed length');
  assert.ok(!document.includes('2026-11-30'), 'never compared with a full prior month');

  // A dead source is named and غير متاح - never zero.
  const dead = await runReportBuilder(env, 'tenant-a', 'تقرير شهري للمكالمات حسب النية', {}, NOW);
  assert.equal(dead.ok, true);
  assert.equal(dead.execution.metrics[0].total, null);
  assert.notEqual(dead.execution.metrics[0].total, 0);
  assert.match(dead.document, /غير متاح/u);
  assert.match(dead.document, /call_sessions/u);
  assert.ok(dead.document.includes(MISSING_AR));

  // --- 4. Tenant isolation in the definition store, and a rerun needs no interview.
  assert.equal((await loadReportDefinition(env, 'tenant-b', definition.id)), null);
  assert.deepEqual((await listReportDefinitions(env, 'tenant-b')).definitions, []);
  const tenantAList = await listReportDefinitions(env, 'tenant-a');
  assert.equal(tenantAList.definitions.length, 2, 'both runs saved a definition for tenant A');
  assert.ok(tenantAList.definitions.some(entry => entry.id === definition.id));
  const foreignSave = await saveReportDefinition(env, 'tenant-b', definition);
  assert.equal(foreignSave.ok, false);
  assert.match(foreignSave.detail, /منشأة/u);
  const rerun = await runSavedReport(env, 'tenant-a', definition.id, {}, NOW);
  assert.ok(rerun, 'the saved definition runs again');
  assert.equal(rerun.document, document, 'same definition and data render the same report');
  assert.equal(SOURCE_WHITELIST.opportunities.table, 'business_opportunities');
});
