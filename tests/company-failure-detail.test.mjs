// Focused verification for the owner-facing failure diagnosis on company tasks.
// Run: node --import ./tests/ts-register.mjs --test tests/company-failure-detail.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter } from './reliability-helpers.mjs';
import { failureDetail, runQueuedCompanyTask } from '../src/lib/company.ts';

test('failure details are one short user-facing Arabic sentence without internals', () => {
  const cases = [
    [new Error('Missing company harness'), 'execution_failed', /الذكاء الاصطناعي|محرك/],
    [new Error('D1_ERROR: no such table: company_tasks'), 'execution_failed', /قاعدة البيانات/],
    [new Error('Empty result'), 'empty_result', /من غير ما يرجّع/],
    [new Error('boom'), 'execution_timeout', /وقت أطول/],
    [new Error('weird'), 'execution_failed', /غير متوقع/],
  ];
  for (const [error, code, expected] of cases) {
    const detail = failureDetail(error, code);
    assert.match(detail, expected);
    assert.ok(detail.length < 120, 'kept short');
    assert.doesNotMatch(detail, /Error|D1_ERROR|no such table|harness|:\d+/u, 'no internals leak');
  }
});

test('a blocked task carries the readable reason in the database', async () => {
  const raw = openDatabase();
  const db = d1Adapter(raw);
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES ('t-a','tenant-a','منشأة ألف','active');`);
  raw.prepare(`INSERT INTO company_tasks(id, tenant_slug, role, brief, state) VALUES (?,?,?,?,?)`)
    .run('owner-test-1', 'tenant-a', 'orchestrator', 'خطة أسبوعية', 'queued');
  await runQueuedCompanyTask({ DB: db }, 'tenant-a', 'owner-test-1');
  const row = raw.prepare('SELECT state, failure_code, failure_detail FROM company_tasks WHERE id = ?').get('owner-test-1');
  assert.equal(row.state, 'blocked');
  assert.equal(row.failure_code, 'executor_unconfigured');
  assert.match(row.failure_detail, /محرك تنفيذ المهمة غير متاح/u);
});
