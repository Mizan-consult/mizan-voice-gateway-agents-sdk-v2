#!/usr/bin/env node
// ============================================================================
// Mizan Agent Quality Evaluation Runner (P6)
// ============================================================================
// Runs the representative evaluation dataset against execution evidence and
// compares the outcome with a stored baseline.
//
// Evidence is never invented: a case only runs when a matching evidence file
// exists and declares `"verified": true`. Cases without evidence are reported
// as `skipped` with the reason, so the report can never imply a quality score
// that was not actually measured.
//
// Evidence file shape (tests/evaluation/evidence/<caseId>.json):
//   {
//     "verified": true,
//     "source": "how the actual data was captured (call id, test name, ...)",
//     "capturedAt": "ISO timestamp",
//     "actual": { ...evidence fields the deterministic checker reads... }
//   }
//
// Usage:
//   node --import ./tests/ts-register.mjs scripts/evaluation-runner.mjs \
//     [--cases FILE] [--evidence DIR] [--baseline FILE] [--out FILE]
//     [--tenant SLUG] [--strict] [--update-baseline]
//
// Exit code: 0 unless --strict is passed and a case failed or a regression was
// detected. The default is non-blocking on purpose: an unvalidated signal must
// not stop a release.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDeterministicEvaluator,
  computeBaselineSummary,
  detectRegressions,
  buildReport
} from '../src/lib/agent-eval/evaluator.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

function parseArgs(argv) {
  const options = {
    cases: path.join(root, 'tests/evaluation/cases.json'),
    evidence: path.join(root, 'tests/evaluation/evidence'),
    baseline: path.join(root, 'docs/evidence/agent-quality-baseline.json'),
    out: path.join(root, 'docs/evidence/agent-quality-report.json'),
    tenant: 'mizan-hq',
    strict: false,
    updateBaseline: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cases') options.cases = argv[++i];
    else if (arg === '--evidence') options.evidence = argv[++i];
    else if (arg === '--baseline') options.baseline = argv[++i];
    else if (arg === '--out') options.out = argv[++i];
    else if (arg === '--tenant') options.tenant = argv[++i];
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--update-baseline') options.updateBaseline = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return options;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function readEvidence(dir, caseId) {
  const file = path.join(dir, caseId + '.json');
  if (!fs.existsSync(file)) return null;
  const evidence = readJson(file, null);
  if (!evidence || evidence.verified !== true || typeof evidence.actual !== 'object' || evidence.actual === null) return null;
  return evidence;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const dataset = readJson(options.cases, null);
  if (!dataset || !Array.isArray(dataset.cases)) throw new Error('Evaluation cases file is missing or malformed: ' + options.cases);

  const evaluator = createDeterministicEvaluator(options.tenant);
  const results = [];

  for (const caseDef of dataset.cases) {
    if (caseDef.type === 'model_based') {
      results.push(evaluator.evaluate(caseDef, null)); // skipped with reason
      continue;
    }
    const evidence = readEvidence(options.evidence, caseDef.id);
    if (!evidence) {
      results.push({
        caseId: caseDef.id,
        dimension: caseDef.dimension,
        status: 'skipped',
        checkType: caseDef.type,
        reason: 'No verified execution evidence available for this case.',
        metrics: {},
        tenantSlug: options.tenant,
        runId: evaluator.runId,
        timestamp: Date.now()
      });
      continue;
    }
    const result = evaluator.evaluate(caseDef, evidence.actual);
    result.redacted = { ...(result.redacted ?? {}), evidenceSource: evidence.source ?? 'unspecified' };
    results.push(result);
  }

  const report = buildReport(results, options.tenant, evaluator.runId);
  const summaries = computeBaselineSummary(results, options.tenant, evaluator.runId);

  // Baselines are tenant-scoped: another tenant's history is never compared.
  const stored = readJson(options.baseline, []);
  const previous = Array.isArray(stored) ? stored.filter(entry => entry.tenantSlug === options.tenant) : [];
  const regressions = detectRegressions(summaries, previous);
  if (Object.keys(regressions).length) report.regressions = regressions;

  const note = 'Deterministic checks only. Model-based dimensions are skipped without a live provider key. '
    + 'Skipped cases have no verified execution evidence and contribute no score. '
    + 'This report measures the evaluation workflow, not production voice quality.';
  report.note = note;

  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  fs.writeFileSync(options.out, JSON.stringify(report, null, 2) + '\n');

  if (options.updateBaseline) {
    const others = Array.isArray(stored) ? stored.filter(entry => entry.tenantSlug !== options.tenant) : [];
    fs.mkdirSync(path.dirname(options.baseline), { recursive: true });
    fs.writeFileSync(options.baseline, JSON.stringify([...others, ...summaries], null, 2) + '\n');
  }

  for (const summary of summaries) {
    console.log(
      summary.dimension.padEnd(28) +
      ' pass=' + String(summary.passed).padStart(2) +
      ' fail=' + String(summary.failed).padStart(2) +
      ' skip=' + String(summary.skipped).padStart(2) +
      ' rate=' + String(summary.passRate).padStart(3) + '%' +
      (summary.averageLatencyMs !== undefined ? ' avgLatency=' + summary.averageLatencyMs + 'ms' : '')
    );
  }
  const regressed = Object.entries(regressions);
  if (regressed.length) {
    console.log('\nRegressions against the last baseline:');
    for (const [dimension, delta] of regressed) {
      console.log('  ' + dimension + ': ' + delta.baseline + '% -> ' + delta.current + '% (' + delta.delta + ')');
    }
  }
  console.log('\nReport written to ' + options.out);
  console.log(note);

  const failed = results.filter(r => r.status === 'fail').length;
  if (options.strict && (failed || regressed.length)) process.exit(1);
  process.exit(0);
}

try { main(); }
catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
}
