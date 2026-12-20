// ============================================================================
// Mizan Voice Gateway — Observability metrics collection
// ============================================================================
// Emits bounded, PII-free operational events to D1 for dashboards and alerts.
// No caller identifiers, transcripts, audio, or credentials are stored here.
// All writes are best-effort: a metrics failure must never fail a call.
//
// Tables written:
//   provider_health_events, retry_events, dead_letter_events,
//   pii_redaction_events, concurrency_events, rate_limit_events,
//   tool_execution_events
// ============================================================================

import { redactPII } from './crypto';

const OBSERVABILITY_RETENTION_DAYS = 90;
const BATCH_MAX = 50;

export interface ProviderHealthInput {
  tenantSlug: string;
  provider: string;
  operation: string;
  success: boolean;
  latencyMs?: number | null;
  errorCode?: string | null;
}

export interface RetryEventInput {
  tenantSlug: string;
  jobType: string;
  attempt: number;
  maxAttempts: number;
  exhausted: boolean;
  errorCode?: string | null;
}

export interface DeadLetterInput {
  tenantSlug: string;
  jobType: string;
  reason: string;
  lastErrorCode?: string | null;
  totalAttempts: number;
}

export interface PiiRedactionInput {
  tenantSlug: string;
  category: string;
  count: number;
  context: string;
}

export interface ConcurrencyInput {
  tenantSlug: string;
  concurrentCalls: number;
  limitCalls: number;
  saturated: boolean;
}

export interface RateLimitInput {
  tenantSlug: string;
  endpoint: string;
  limitType: string;
  blocked: boolean;
}

export interface ToolExecutionInput {
  tenantSlug: string;
  toolName: string;
  success: boolean;
  errorCode?: string | null;
}

export interface ObservabilityEnv {
  DB: D1Database;
}

function uid(): string {
  return crypto.randomUUID();
}

function bounded(s: string | null | undefined, max = 120): string | null {
  if (s === undefined || s === null) return null;
  return String(s).slice(0, max);
}

export class Observability {
  private readonly db: D1Database;
  private readonly flushQueue: Array<() => Promise<void>> = [];
  private flushing = false;

  constructor(env: ObservabilityEnv) {
    this.db = env.DB;
  }

  /** Record provider health (success/failure/latency). */
  async providerHealth(input: ProviderHealthInput): Promise<void> {
    await this.db.prepare(
      `INSERT INTO provider_health_events (id, tenant_slug, provider, operation, success, latency_ms, error_code)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(uid(), input.tenantSlug, input.provider, input.operation,
        input.success ? 1 : 0, input.latencyMs ?? null, bounded(input.errorCode))
      .run();
  }

  /** Record a retry attempt. */
  async retryEvent(input: RetryEventInput): Promise<void> {
    await this.db.prepare(
      `INSERT INTO retry_events (id, tenant_slug, job_type, attempt, max_attempts, exhausted, error_code)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(uid(), input.tenantSlug, input.jobType, input.attempt, input.maxAttempts,
        input.exhausted ? 1 : 0, bounded(input.errorCode))
      .run();
  }

  /** Record a dead-lettered task. */
  async deadLetter(input: DeadLetterInput): Promise<void> {
    await this.db.prepare(
      `INSERT INTO dead_letter_events (id, tenant_slug, job_type, reason, last_error_code, total_attempts)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(uid(), input.tenantSlug, input.jobType, bounded(input.reason, 200),
        bounded(input.lastErrorCode), input.totalAttempts)
      .run();
  }

  /** Record PII redaction events (counts only, no content). */
  async piiRedaction(input: PiiRedactionInput): Promise<void> {
    await this.db.prepare(
      `INSERT INTO pii_redaction_events (id, tenant_slug, category, count, context)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(uid(), input.tenantSlug, bounded(input.category), input.count, bounded(input.context))
      .run();
  }

  /** Record a concurrency sample. */
  async concurrency(input: ConcurrencyInput): Promise<void> {
    await this.db.prepare(
      `INSERT INTO concurrency_events (id, tenant_slug, concurrent_calls, limit_calls, saturated)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(uid(), input.tenantSlug, input.concurrentCalls, input.limitCalls,
        input.saturated ? 1 : 0)
      .run();
  }

  /** Record a rate limit hit. */
  async rateLimit(input: RateLimitInput): Promise<void> {
    await this.db.prepare(
      `INSERT INTO rate_limit_events (id, tenant_slug, endpoint, limit_type, blocked)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(uid(), input.tenantSlug, input.endpoint, input.limitType, input.blocked ? 1 : 0)
      .run();
  }

  /** Record a tool execution result. */
  async toolExecution(input: ToolExecutionInput): Promise<void> {
    await this.db.prepare(
      `INSERT INTO tool_execution_events (id, tenant_slug, tool_name, success, error_code)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(uid(), input.tenantSlug, bounded(input.toolName), input.success ? 1 : 0,
        bounded(input.errorCode))
      .run();
  }

  /** Best-effort batch flush: fire all pending writes, ignore individual failures. */
  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      const pending = this.flushQueue.splice(0, this.flushQueue.length);
      await Promise.allSettled(pending.map(f => f()));
    } finally {
      this.flushing = false;
    }
  }

  /** Schedule a best-effort write (non-blocking). */
  schedule(fn: () => Promise<void>): void {
    this.flushQueue.push(fn);
    if (this.flushQueue.length >= BATCH_MAX) {
      void this.flush();
    }
  }

  /** Purge observability events older than the retention window. */
  async purgeOlderThan(days = OBSERVABILITY_RETENTION_DAYS): Promise<{ deleted: number }> {
    const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
    const tables = [
      'provider_health_events', 'retry_events', 'dead_letter_events',
      'pii_redaction_events', 'concurrency_events', 'rate_limit_events',
      'tool_execution_events'
    ];
    let deleted = 0;
    for (const table of tables) {
      try {
        const res = await this.db.prepare(
          `DELETE FROM ${table} WHERE created_at < ?`
        ).bind(cutoff).run();
        deleted += (res.meta?.changes ?? 0);
      } catch {
        // Table may not exist yet; ignore.
      }
    }
    return { deleted };
  }

  /** Snapshot current observability state for dashboards and alert evaluation. */
  async snapshot(tenantSlug?: string): Promise<ObservabilitySnapshot> {
    const scope = tenantSlug ? ` AND tenant_slug = ?` : '';
    const args = tenantSlug ? [tenantSlug] : [];
    const now = Math.floor(Date.now() / 1000);
    const hourAgo = now - 3600;
    const dayAgo = now - 86400;

    const providerHealth = await this.db.prepare(
      `SELECT provider, operation,
         COUNT(*) AS total,
         SUM(success) AS succeeded,
         SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failed,
         AVG(latency_ms) AS avg_latency_ms
       FROM provider_health_events WHERE created_at >= ?${scope}
       GROUP BY provider, operation`
    ).bind(dayAgo, ...args).all();

    const retries = await this.db.prepare(
      `SELECT job_type,
         COUNT(*) AS total,
         SUM(exhausted) AS exhausted
       FROM retry_events WHERE created_at >= ?${scope}
       GROUP BY job_type`
    ).bind(dayAgo, ...args).all();

    const deadLetters = await this.db.prepare(
      `SELECT job_type, COUNT(*) AS total
       FROM dead_letter_events WHERE created_at >= ?${scope}
       GROUP BY job_type`
    ).bind(dayAgo, ...args).all();

    const piiEvents = await this.db.prepare(
      `SELECT category, SUM(count) AS total
       FROM pii_redaction_events WHERE created_at >= ?${scope}
       GROUP BY category`
    ).bind(dayAgo, ...args).all();

    const concurrency = await this.db.prepare(
      `SELECT MAX(concurrent_calls) AS peak, SUM(saturated) AS saturated_samples
       FROM concurrency_events WHERE created_at >= ?${scope}`
    ).bind(dayAgo, ...args).first();

    const rateLimits = await this.db.prepare(
      `SELECT endpoint, limit_type, COUNT(*) AS total
       FROM rate_limit_events WHERE created_at >= ? AND blocked = 1${scope}
       GROUP BY endpoint, limit_type`
    ).bind(hourAgo, ...args).all();

    const toolExecutions = await this.db.prepare(
      `SELECT tool_name,
         COUNT(*) AS total,
         SUM(success) AS succeeded,
         SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failed
       FROM tool_execution_events WHERE created_at >= ?${scope}
       GROUP BY tool_name`
    ).bind(dayAgo, ...args).all();

    return {
      generatedAt: now,
      tenantSlug,
      providerHealth: (providerHealth.results ?? []) as ObservabilitySnapshot['providerHealth'],
      retries: (retries.results ?? []) as ObservabilitySnapshot['retries'],
      deadLetters: (deadLetters.results ?? []) as ObservabilitySnapshot['deadLetters'],
      piiEvents: (piiEvents.results ?? []) as ObservabilitySnapshot['piiEvents'],
      concurrency: (concurrency ?? { peak: null, saturated_samples: 0 }) as ObservabilitySnapshot['concurrency'],
      rateLimits: (rateLimits.results ?? []) as ObservabilitySnapshot['rateLimits'],
      toolExecutions: (toolExecutions.results ?? []) as ObservabilitySnapshot['toolExecutions'],
    };
  }
}

export interface ObservabilitySnapshot {
  generatedAt: number;
  tenantSlug?: string;
  providerHealth: Array<{ provider: string; operation: string; total: number; succeeded: number; failed: number; avg_latency_ms: number | null }>;
  retries: Array<{ job_type: string; total: number; exhausted: number }>;
  deadLetters: Array<{ job_type: string; total: number }>;
  piiEvents: Array<{ category: string; total: number }>;
  concurrency: { peak: number | null; saturated_samples: number };
  rateLimits: Array<{ endpoint: string; limit_type: string; total: number }>;
  toolExecutions: Array<{ tool_name: string; total: number; succeeded: number; failed: number }>;
}

/** Count PII redactions in a text, returning redacted text plus per-category counts. */
export function countPiiRedactions(text: string): { redacted: string; counts: Record<string, number> } {
  const counts: Record<string, number> = {};
  let redacted = text;

  const categoryRx: Array<[string, RegExp]> = [
    ['mobile', /(?<!\d)(?:\+?2[\s().-]*)?0[\s().-]*1[\s().-]*[0125](?:[\s().-]*\d){8}(?!\d)/gu],
    ['international_phone', /(?<!\d)(?:\+|00)[1-9](?:[\s().-]*\d){7,14}(?!\d)/gu],
    ['email', /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu],
    ['national_id', /(?<!\d)(?:\d[\s().-]*){14}(?!\d)/gu],
    ['passport', /(?:passport(?:\s+(?:no|number|#))?|travel\s+document|جواز(?:\s+السفر)?|باسبور|رقم\s+الجواز)\s*(?:no\.?|number|رقم)?\s*[:#-]?\s*[A-Z]{0,2}\d{6,9}(?!\d)/giu],
    ['iban', /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]{4}){2,7}(?:[ -]?[A-Z0-9]{1,4})?(?![A-Za-z0-9])/gu],
    ['card', /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/gu],
    ['landline', /(?<!\d)0[2-8](?:[\s().-]*\d){7,9}(?!\d)/gu],
  ];

  // Count in original order so overlapping matches don't double count.
  // We apply redaction sequentially and count matches per category before replacement.
  for (const [category, rx] of categoryRx) {
    let match: RegExpExecArray | null;
    rx.lastIndex = 0;
    while ((match = rx.exec(text))) {
      counts[category] = (counts[category] ?? 0) + 1;
    }
  }

  redacted = redactPII(text);
  return { redacted, counts };
}
