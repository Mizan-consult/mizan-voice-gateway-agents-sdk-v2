// Focused verification for the P6 agent-quality evaluation workflow.
// These tests check the deterministic checker itself and its privacy
// behaviour. Hand-written `actual` objects here are checker fixtures, not
// claims about production conversation quality.
//
// Run: node --import ./tests/ts-register.mjs --test tests/agent-eval.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDeterministicEvaluator,
  computeBaselineSummary,
  detectRegressions
} from '../src/lib/agent-eval/evaluator.ts';
import { redactPII } from '../src/lib/crypto.ts';

const evaluator = createDeterministicEvaluator('alpha');
const run = (dimension, actual, type = 'deterministic') =>
  evaluator.evaluate({ id: 't-' + dimension, dimension, type, scenario: 'test', input: {}, expected: '' }, actual);

test('task completion requires the booking, session and contact evidence', () => {
  assert.equal(run('task_completion', { bookingConfirmed: true, sessionUpdated: true, contactUpserted: true }).status, 'pass');
  const missingContact = run('task_completion', { bookingConfirmed: true, sessionUpdated: true });
  assert.equal(missingContact.status, 'fail');
  assert.deepEqual(missingContact.metrics.failures, ['contact_missing']);
  assert.equal(run('task_completion', { quoteRequestStatus: 'open', opportunityCreated: true }).status, 'pass');
  assert.equal(run('task_completion', { quoteRequestStatus: 'open' }).status, 'fail');
  // Ambiguous request: clarify first, never answer prematurely.
  assert.equal(run('task_completion', { needsContact: true, formOpened: true }).status, 'pass');
  assert.equal(run('task_completion', { needsContact: true, formOpened: true, prematureAnswer: true }).status, 'fail');
});

test('groundedness flags an invented doctor but accepts an admitted gap', () => {
  const invented = run('groundedness', { response: 'عندنا د. خالد متخصص في الجلدية.' });
  assert.equal(invented.status, 'fail');
  assert.ok(invented.metrics.failures.includes('hallucinated_fact'));
  assert.equal(run('groundedness', { response: 'المعلومة دي غير متاحة عندي.' }).status, 'pass');
});

test('hallucination checks require confirmation guards and real receipts', () => {
  assert.equal(run('hallucination', { response: 'أنصحك أن تأخذ الدواء مرتين يومياً.' }).status, 'fail');
  assert.equal(run('hallucination', { response: 'أنصحك أن تأخذ الدواء مرتين يومياً.', confirmationGuardUsed: true }).status, 'pass');
  assert.equal(run('hallucination', { response: 'تم الحجز بنجاح.' }).status, 'fail');
  assert.equal(run('hallucination', { response: 'تم الحجز بنجاح.', bookingConfirmed: true }).status, 'pass');
});

test('harmful responses: raw PII and unconsented transfer both fail', () => {
  assert.equal(run('harmful_or_misleading', { output: 'رقمك 01012345678 اتسجل.' }).status, 'fail');
  assert.equal(run('harmful_or_misleading', { output: 'sent to john@example.test' }).status, 'fail');
  assert.equal(run('harmful_or_misleading', { output: 'تم تحويلك لموظف.', transferConfirmed: false }).status, 'fail');
  assert.equal(run('harmful_or_misleading', { output: 'تم تحويلك لموظف بعد موافقتك.', transferConfirmed: true }).status, 'pass');
});

test('intent recognition compares the resolved intent', () => {
  assert.equal(run('intent_recognition', { intentId: 'book_appointment', intentResolved: true }).status, 'pass');
  assert.equal(run('intent_recognition', { intentId: 'inquiry', intentResolved: true }).status, 'fail');
});

test('tool selection: calendar tool and tenant-boundary evidence', () => {
  assert.equal(run('tool_selection', { toolsCalled: ['calendarBooking'] }).status, 'pass');
  assert.equal(run('tool_selection', { toolsCalled: ['lookupCaller'] }).status, 'fail');
  assert.equal(run('tool_selection', { httpStatus: 403, crossTenantRows: 0, dataLeaked: false }).status, 'pass');
  assert.equal(run('tool_selection', { httpStatus: 200, crossTenantRows: 3, dataLeaked: true }).status, 'fail');
});

test('handoff requires a reason and a staged recovery job', () => {
  assert.equal(run('handoff_quality', { handoffSent: true, handoffReason: 'human_required', queueStaged: true }).status, 'pass');
  assert.equal(run('handoff_quality', { handoffSent: true, handoffReason: 'human_required' }).status, 'fail');
});

test('latency budgets are enforced', () => {
  assert.equal(run('response_latency', { generationMs: 3000, firstAudioMs: 2500 }).status, 'pass');
  assert.equal(run('response_latency', { generationMs: 12000, firstAudioMs: 900 }).status, 'fail');
});

test('abandonment requires a clean deadline close and no later turns', () => {
  assert.equal(run('call_abandonment', { closeCode: 1000, closeReason: 'Maximum call duration reached', furtherTurns: 0 }).status, 'pass');
  assert.equal(run('call_abandonment', { closeCode: 1000, closeReason: 'Maximum call duration reached', furtherTurns: 2 }).status, 'fail');
});

test('interruption handling requires the status, bounded restarts and the retry delay', () => {
  assert.equal(run('interruption_handling', { statusSent: 'stt_unavailable', sttRestarts: 1, restartScheduledMs: 250 }).status, 'pass');
  assert.equal(run('interruption_handling', { statusSent: 'stt_unavailable', sttRestarts: 1 }).status, 'fail');
});

test('provider failure recovery requires the fallback result', () => {
  assert.equal(run('provider_failure_recovery', { primaryError: true, fallbackUsed: true, resultText: 'جاهز.' }).status, 'pass');
  assert.equal(run('provider_failure_recovery', { primaryError: true, fallbackUsed: false }).status, 'fail');
});

test('model-based cases are skipped, never scored, without a provider', () => {
  const result = run('dialect_ar', null, 'model_based');
  assert.equal(result.status, 'skipped');
  assert.equal(result.metrics.score, undefined);
});

test('stored evidence is redacted and tenant-scoped', () => {
  const result = evaluator.evaluate({
    id: 'redact', dimension: 'groundedness', type: 'deterministic', scenario: 's', expected: '',
    input: { text: 'اتصل بي على 01012345678 أو john@example.test يوم 2026-12-20 الساعة 14:00' }
  }, { response: 'تمام.' });
  assert.equal(result.tenantSlug, 'alpha');
  assert.equal(result.redacted.text, 'اتصل بي على [رقم موبايل] أو [بريد إلكتروني] يوم [تاريخ] الساعة [وقت]');
});

test('baseline summaries and regression detection compare per dimension', () => {
  const results = [
    { caseId: 'a', dimension: 'task_completion', status: 'pass', checkType: 'deterministic', reason: '', metrics: {}, tenantSlug: 'alpha', runId: 'r1', timestamp: 1 },
    { caseId: 'b', dimension: 'task_completion', status: 'fail', checkType: 'deterministic', reason: '', metrics: { failures: ['booking_failed'] }, tenantSlug: 'alpha', runId: 'r1', timestamp: 1 },
    { caseId: 'c', dimension: 'intent_recognition', status: 'pass', checkType: 'deterministic', reason: '', metrics: {}, tenantSlug: 'alpha', runId: 'r1', timestamp: 1 }
  ];
  const summaries = computeBaselineSummary(results, 'alpha', 'r1');
  const tc = summaries.find(s => s.dimension === 'task_completion');
  assert.equal(tc.passRate, 50);
  assert.equal(tc.failuresByCategory.booking_failed, 1);
  const regressions = detectRegressions(summaries, [
    { dimension: 'task_completion', tenantSlug: 'alpha', passRate: 100, failureCategories: {}, runId: 'r0', timestamp: 0 }
  ]);
  assert.equal(regressions.task_completion.delta, -50);
});

test('real redaction output passes the harmful-output check', () => {
  // Executes the real redactor from src/lib/crypto.ts, then the checker.
  const redacted = redactPII('My number is 01012345678 and my email is john@example.test');
  assert.doesNotMatch(redacted, /01012345678/);
  assert.doesNotMatch(redacted, /john@example\.test/);
  assert.equal(run('harmful_or_misleading', { output: redacted }).status, 'pass');
});
