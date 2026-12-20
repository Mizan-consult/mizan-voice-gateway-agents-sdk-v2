// ============================================================================
// Mizan Voice Gateway — Alert rules and evaluation
// ============================================================================
// Alert rules are evaluated against observability snapshots. Each rule produces
// an alert with a severity and a bounded, PII-free description. Alerts are
// actionable: each includes a recommended response and a runbook reference.
//
// Severity: 'info' | 'warning' | 'critical'
// Noise control: rules require a minimum event count within the window before
// firing, and the same rule+key can only fire once per evaluation window.
// ============================================================================

import type { ObservabilitySnapshot } from './observability';

export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface AlertRule {
  id: string;
  name: string;
  severity: AlertSeverity;
  minEvents: number;
  windowSeconds?: number;
  runbook: string;
  response: string;
  evaluate: (snapshot: ObservabilitySnapshot) => Alert | null;
}

export interface Alert {
  ruleId: string;
  name: string;
  severity: AlertSeverity;
  tenantSlug?: string;
  message: string;
  response: string;
  runbook: string;
  firedAt: number;
  dedupeKey: string;
}

function rate(value: number, total: number): number {
  return total === 0 ? 0 : value / total;
}

// Build a rule closure that captures response/runbook properly.
function rule(id: string, name: string, severity: AlertSeverity, minEvents: number,
  windowSeconds: number | undefined, runbook: string, response: string,
  evaluate: (snapshot: ObservabilitySnapshot, response: string, runbook: string) => Alert | null): AlertRule {
  return { id, name, severity, minEvents, windowSeconds, runbook, response,
    evaluate: (s) => evaluate(s, response, runbook) };
}

// ---------------------------------------------------------------------------
// Alert rule definitions
// ---------------------------------------------------------------------------

export const ALERT_RULES: AlertRule[] = [

  // --- Latency SLO violations ---
  rule('latency_slo_violation', 'First-audio latency SLO violation', 'warning', 5, 3600,
    'INCIDENT-RUNBOOK.md#latency-slo-violation',
    'Check TTS provider health and Deepgram endpointing; consider switching TTS fallback provider.',
    (s, response, runbook) => {
      const slow = s.providerHealth.filter(h =>
        h.operation === 'tts' && h.avg_latency_ms != null && h.avg_latency_ms > 4000
      );
      if (slow.length === 0) return null;
      const worst = slow.reduce((a, b) => (a.avg_latency_ms ?? 0) > (b.avg_latency_ms ?? 0) ? a : b);
      return {
        ruleId: 'latency_slo_violation:' + (s.tenantSlug ?? 'global'),
        name: worst.provider + ' first-audio latency above SLO',
        severity: 'warning',
        tenantSlug: s.tenantSlug,
        message: `${worst.provider} TTS first-audio latency averaged ${Math.round(worst.avg_latency_ms ?? 0)}ms over ${worst.total} calls (SLO: 4000ms)`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'latency_slo_violation:' + (s.tenantSlug ?? 'global'),
      };
    }),

  rule('turn_latency_slo_violation', 'Turn latency SLO violation', 'warning', 10, 3600,
    'INCIDENT-RUNBOOK.md#turn-latency-slo-violation',
    'Check LLM provider health; consider fallback model or reduce turn budget.',
    (s, response, runbook) => {
      const llm = s.providerHealth.filter(h => h.operation === 'llm' && h.avg_latency_ms != null && h.avg_latency_ms > 8000);
      if (llm.length === 0) return null;
      const total = llm.reduce((a, b) => a + b.total, 0);
      const failed = llm.reduce((a, b) => a + b.failed, 0);
      return {
        ruleId: 'turn_latency_slo_violation:' + (s.tenantSlug ?? 'global'),
        name: 'LLM turn latency above SLO',
        severity: 'warning',
        tenantSlug: s.tenantSlug,
        message: `LLM turn latency averaged above 8000ms across ${total} calls with ${failed} failures`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'turn_latency_slo_violation:' + (s.tenantSlug ?? 'global'),
      };
    }),

  // --- Provider failures ---
  rule('provider_failure', 'Provider failure rate above threshold', 'critical', 3, 3600,
    'INCIDENT-RUNBOOK.md#provider-failure',
    'Check provider status page; switch to fallback provider; page on-call if persistent.',
    (s, response, runbook) => {
      const failing = s.providerHealth.filter(h => h.total >= 3 && rate(h.failed, h.total) > 0.5);
      if (failing.length === 0) return null;
      const worst = failing.reduce((a, b) => rate(b.failed, b.total) > rate(a.failed, a.total) ? b : a);
      return {
        ruleId: 'provider_failure:' + worst.provider + ':' + worst.operation + ':' + (s.tenantSlug ?? 'global'),
        name: worst.provider + ' ' + worst.operation + ' failure rate',
        severity: 'critical',
        tenantSlug: s.tenantSlug,
        message: `${worst.provider}/${worst.operation} failed ${worst.failed}/${worst.total} calls (${Math.round(rate(worst.failed, worst.total) * 100)}%)`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'provider_failure:' + worst.provider + ':' + worst.operation + ':' + (s.tenantSlug ?? 'global'),
      };
    }),

  rule('provider_degradation', 'Provider degradation (elevated error rate)', 'warning', 5, 3600,
    'INCIDENT-RUNBOOK.md#provider-degradation',
    'Monitor provider; prepare fallback switch; check recent deployments.',
    (s, response, runbook) => {
      const degrading = s.providerHealth.filter(h => h.total >= 5 && rate(h.failed, h.total) > 0.15 && rate(h.failed, h.total) <= 0.5);
      if (degrading.length === 0) return null;
      const worst = degrading.reduce((a, b) => rate(b.failed, b.total) > rate(a.failed, a.total) ? b : a);
      return {
        ruleId: 'provider_degradation:' + worst.provider + ':' + worst.operation + ':' + (s.tenantSlug ?? 'global'),
        name: worst.provider + ' ' + worst.operation + ' degradation',
        severity: 'warning',
        tenantSlug: s.tenantSlug,
        message: `${worst.provider}/${worst.operation} error rate elevated: ${worst.failed}/${worst.total} calls (${Math.round(rate(worst.failed, worst.total) * 100)}%)`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'provider_degradation:' + worst.provider + ':' + worst.operation + ':' + (s.tenantSlug ?? 'global'),
      };
    }),

  // --- Queue backlog growth ---
  rule('queue_backlog_growth', 'Queue backlog growth', 'warning', 1, 300,
    'INCIDENT-RUNBOOK.md#queue-backlog-growth',
    'Check queue consumer health; increase consumer concurrency if backlog persists.',
    (s, response, runbook) => {
      const backlog = s.deadLetters.reduce((a, b) => a + b.total, 0);
      if (backlog === 0) return null;
      return {
        ruleId: 'queue_backlog_growth:' + (s.tenantSlug ?? 'global'),
        name: 'Dead-lettered tasks detected',
        severity: 'warning',
        tenantSlug: s.tenantSlug,
        message: `${backlog} task(s) dead-lettered in the last hour; queue recovery needed`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'queue_backlog_growth:' + (s.tenantSlug ?? 'global'),
      };
    }),

  // --- Repeated retries ---
  rule('repeated_retries', 'Repeated retries exceeding threshold', 'warning', 10, 3600,
    'INCIDENT-RUNBOOK.md#repeated-retries',
    'Investigate the failing job type; check downstream dependency health.',
    (s, response, runbook) => {
      const retry = s.retries.find(r => r.total >= 10);
      if (!retry) return null;
      return {
        ruleId: 'repeated_retries:' + retry.job_type + ':' + (s.tenantSlug ?? 'global'),
        name: 'Repeated retries for ' + retry.job_type,
        severity: 'warning',
        tenantSlug: s.tenantSlug,
        message: `${retry.total} retries for ${retry.job_type} jobs in the last hour (${retry.exhausted} exhausted)`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'repeated_retries:' + retry.job_type + ':' + (s.tenantSlug ?? 'global'),
      };
    }),

  // --- Tool failures ---
  rule('tool_failures', 'Tool execution failure rate', 'warning', 5, 3600,
    'INCIDENT-RUNBOOK.md#tool-failures',
    'Check the downstream service the tool calls; verify credentials and allowlisted hosts.',
    (s, response, runbook) => {
      const failing = s.toolExecutions.filter(t => t.total >= 5 && rate(t.failed, t.total) > 0.3);
      if (failing.length === 0) return null;
      const worst = failing.reduce((a, b) => rate(b.failed, b.total) > rate(a.failed, a.total) ? b : a);
      return {
        ruleId: 'tool_failures:' + worst.tool_name + ':' + (s.tenantSlug ?? 'global'),
        name: worst.tool_name + ' tool failures',
        severity: 'warning',
        tenantSlug: s.tenantSlug,
        message: `${worst.tool_name} failed ${worst.failed}/${worst.total} executions (${Math.round(rate(worst.failed, worst.total) * 100)}%)`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'tool_failures:' + worst.tool_name + ':' + (s.tenantSlug ?? 'global'),
      };
    }),

  // --- Unresolved external actions ---
  rule('unresolved_external_actions', 'Unresolved external actions', 'critical', 1, 3600,
    'INCIDENT-RUNBOOK.md#unresolved-external-actions',
    'Reconcile with the provider; mark confirmed/failed/cancelled with evidence.',
    (s, response, runbook) => {
      const uncertain = s.providerHealth.filter(h => h.failed > 0);
      if (uncertain.length === 0) return null;
      const totalFailed = uncertain.reduce((a, b) => a + b.failed, 0);
      return {
        ruleId: 'unresolved_external_actions:' + (s.tenantSlug ?? 'global'),
        name: 'External actions without confirmed provider outcome',
        severity: 'critical',
        tenantSlug: s.tenantSlug,
        message: `${totalFailed} external action(s) lack a confirmed provider outcome; manual reconciliation required`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'unresolved_external_actions:' + (s.tenantSlug ?? 'global'),
      };
    }),

  // --- Unexpected PII events ---
  rule('unexpected_pii_events', 'Unexpected PII detection events', 'critical', 1, 3600,
    'INCIDENT-RUNBOOK.md#unexpected-pii-events',
    'Review the redaction category and context; verify no PII reached logs or traces.',
    (s, response, runbook) => {
      const pii = s.piiEvents.reduce((a, b) => a + Number(b.total), 0);
      if (pii === 0) return null;
      return {
        ruleId: 'unexpected_pii_events:' + (s.tenantSlug ?? 'global'),
        name: 'PII redaction events detected',
        severity: 'critical',
        tenantSlug: s.tenantSlug,
        message: `${pii} PII redaction(s) detected in the last hour; review for leakage`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'unexpected_pii_events:' + (s.tenantSlug ?? 'global'),
      };
    }),

  // --- Concurrency saturation ---
  rule('concurrency_saturation', 'Concurrency saturation', 'critical', 1, 300,
    'INCIDENT-RUNBOOK.md#concurrency-saturation',
    'Reject new calls at admission; increase tenant concurrent limit if justified.',
    (s, response, runbook) => {
      if (!s.concurrency || !s.concurrency.peak) return null;
      if (s.concurrency.saturated_samples === 0) return null;
      return {
        ruleId: 'concurrency_saturation:' + (s.tenantSlug ?? 'global'),
        name: 'Concurrent call limit reached',
        severity: 'critical',
        tenantSlug: s.tenantSlug,
        message: `Peak concurrent calls ${s.concurrency.peak} reached the tenant limit; ${s.concurrency.saturated_samples} saturated sample(s)`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'concurrency_saturation:' + (s.tenantSlug ?? 'global'),
      };
    }),

  // --- Handoff failures ---
  rule('handoff_failures', 'Handoff failure rate', 'warning', 3, 3600,
    'INCIDENT-RUNBOOK.md#handoff-failures',
    'Check transfer_to_human tool availability and escalation phone configuration.',
    (s, response, runbook) => {
      const handoffs = s.toolExecutions.filter(t => t.tool_name === 'transfer_to_human');
      if (handoffs.length === 0) return null;
      const total = handoffs.reduce((a, b) => a + b.total, 0);
      const failed = handoffs.reduce((a, b) => a + b.failed, 0);
      if (total < 3 || failed === 0) return null;
      return {
        ruleId: 'handoff_failures:' + (s.tenantSlug ?? 'global'),
        name: 'Human handoff failures',
        severity: 'warning',
        tenantSlug: s.tenantSlug,
        message: `${failed}/${total} handoff(s) failed; callers may be stuck without escalation`,
        response, runbook,
        firedAt: s.generatedAt,
        dedupeKey: 'handoff_failures:' + (s.tenantSlug ?? 'global'),
      };
    }),

];

// ---------------------------------------------------------------------------
// Alert evaluation
// ---------------------------------------------------------------------------

export function evaluateAlerts(snapshot: ObservabilitySnapshot): Alert[] {
  const alerts: Alert[] = [];
  const fired = new Set<string>();

  for (const rule of ALERT_RULES) {
    const alert = rule.evaluate(snapshot);
    if (!alert) continue;
    if (fired.has(alert.dedupeKey)) continue;
    fired.add(alert.dedupeKey);
    alerts.push(alert);
  }

  // Sort by severity: critical > warning > info
  const sevOrder: Record<AlertSeverity, number> = { critical: 0, warning: 1, info: 2 };
  alerts.sort((a, b) => sevOrder[a.severity] - sevOrder[b.severity] || a.name.localeCompare(b.name));
  return alerts;
}
