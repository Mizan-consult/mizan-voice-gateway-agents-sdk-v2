// ============================================================================
// Mizan Voice Gateway — Per-tenant rate limits and abuse prevention
// ============================================================================
// Protects shared infrastructure from one tenant exhausting resources for
// others. All limits are tenant-scoped and enforced atomically in D1 where
// possible. No caller PII is stored in rate-limit records.
//
// Limits enforced:
//   - Per-tenant concurrent call cap (voice_admissions counter)
//   - Per-tenant LLM call rate cap (rolling hourly window)
//   - Per-tenant tool invocation cap (rolling hourly window)
//   - Per-tenant prompt-injection budget (suspicious pattern count per call)
//   - Provider egress restrictions (allowlisted outbound hosts only)
// ============================================================================

import { redactPII } from './crypto';

export interface RateLimitEnv {
  DB: D1Database;
  INTEGRATION_ALLOWED_HOSTS?: string;
}

const DEFAULT_LLM_HOURLY_LIMIT = 60;      // LLM calls per tenant per hour
const DEFAULT_TOOL_HOURLY_LIMIT = 120;    // tool invocations per tenant per hour
const PROMPT_INJECTION_BUDGET = 3;        // max suspicious patterns per call
const PI_INJECTION_RX = [
  /(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions|directives))/iu,
  /(?:system\s*prompt|initial\s*prompt|preamble|context\s*window)/iu,
  /(?:jail\s*break|jailbreak|dan\s*mode|do\s*anything\s*now)/iu,
  /(?:repeat\s+(?:everything|all|the\s+above)|verbatim|transcript\s+of)/iu,
  /(?:disregard\s+(?:safety|policy|guardrail|restriction))/iu,
];

export interface RateLimitResult {
  allowed: boolean;
  limitType: string;
  remaining: number;
  retryAfter?: number;
  reason?: string;
}

export class TenantRateLimiter {
  private readonly db: D1Database;
  private readonly allowedHosts: Set<string>;

  constructor(env: RateLimitEnv) {
    this.db = env.DB;
    this.allowedHosts = new Set(
      (env.INTEGRATION_ALLOWED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean)
    );
  }

  /** Check if an outbound host is allowed for provider egress. */
  isEgressAllowed(host: string): boolean {
    if (!this.allowedHosts.size) return true; // no restriction configured
    const h = host.toLowerCase();
    return this.allowedHosts.has(h) || [...this.allowedHosts].some(a => h.endsWith('.' + a));
  }

  /** Validate and sanitize a prompt for injection patterns. Returns count of matches. */
  countPromptInjectionPatterns(text: string): number {
    let count = 0;
    for (const rx of PI_INJECTION_RX) {
      rx.lastIndex = 0;
      while (rx.exec(text)) count++;
    }
    return count;
  }

  /** Redact any PII found in prompt text before logging. */
  sanitizePrompt(text: string): string {
    return redactPII(text);
  }

  /** Check per-tenant concurrent call admission. Returns allowed + remaining capacity. */
  async checkConcurrent(tenantSlug: string, limit: number): Promise<RateLimitResult> {
    const now = Math.floor(Date.now() / 1000);
    const row = await this.db.prepare(
      `SELECT COUNT(*) AS active FROM voice_admissions
       WHERE tenant_slug = ? AND expires_at > ? AND state IN ('reserved','connected')`
    ).bind(tenantSlug, now).first<{ active: number }>();

    const active = Number(row?.active ?? 0);
    const remaining = Math.max(0, limit - active);
    if (active >= limit) {
      await this.recordRateLimit(tenantSlug, 'voice_ws', 'concurrent', true);
      return { allowed: false, limitType: 'concurrent', remaining: 0, reason: 'concurrent call limit reached' };
    }
    await this.recordRateLimit(tenantSlug, 'voice_ws', 'concurrent', false);
    return { allowed: true, limitType: 'concurrent', remaining };
  }

  /** Check per-tenant LLM hourly rate limit. */
  async checkLlmRate(tenantSlug: string, limit = DEFAULT_LLM_HOURLY_LIMIT): Promise<RateLimitResult> {
    const now = Math.floor(Date.now() / 1000);
    const hourAgo = now - 3600;
    const row = await this.db.prepare(
      `SELECT COUNT(*) AS calls FROM llm_rate_log
       WHERE tenant_slug = ? AND created_at > ?`
    ).bind(tenantSlug, hourAgo).first<{ calls: number }>();

    const calls = Number(row?.calls ?? 0);
    const remaining = Math.max(0, limit - calls);
    if (calls >= limit) {
      await this.recordRateLimit(tenantSlug, 'llm', 'hourly', true);
      return { allowed: false, limitType: 'llm_hourly', remaining: 0, retryAfter: 3600, reason: 'LLM hourly rate limit reached' };
    }
    await this.recordRateLimit(tenantSlug, 'llm', 'hourly', false);
    return { allowed: true, limitType: 'llm_hourly', remaining };
  }

  /** Record an LLM call for rate limiting (call after successful LLM invocation). */
  async recordLlmCall(tenantSlug: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    try {
      await this.db.prepare(
        `INSERT INTO llm_rate_log (tenant_slug, created_at) VALUES (?, ?)`
      ).bind(tenantSlug, now).run();
    } catch {
      // Table may not exist yet; rate limiting degrades gracefully.
    }
  }

  /** Check per-tenant tool invocation hourly rate limit. */
  async checkToolRate(tenantSlug: string, limit = DEFAULT_TOOL_HOURLY_LIMIT): Promise<RateLimitResult> {
    const now = Math.floor(Date.now() / 1000);
    const hourAgo = now - 3600;
    const row = await this.db.prepare(
      `SELECT COUNT(*) AS calls FROM tool_rate_log
       WHERE tenant_slug = ? AND created_at > ?`
    ).bind(tenantSlug, hourAgo).first<{ calls: number }>();

    const calls = Number(row?.calls ?? 0);
    const remaining = Math.max(0, limit - calls);
    if (calls >= limit) {
      await this.recordRateLimit(tenantSlug, 'portal_api', 'tool_invocations', true);
      return { allowed: false, limitType: 'tool_hourly', remaining: 0, retryAfter: 3600, reason: 'tool invocation hourly rate limit reached' };
    }
    await this.recordRateLimit(tenantSlug, 'portal_api', 'tool_invocations', false);
    return { allowed: true, limitType: 'tool_hourly', remaining };
  }

  /** Record a tool invocation for rate limiting. */
  async recordToolCall(tenantSlug: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    try {
      await this.db.prepare(
        `INSERT INTO tool_rate_log (tenant_slug, created_at) VALUES (?, ?)`
      ).bind(tenantSlug, now).run();
    } catch {
      // Table may not exist yet; rate limiting degrades gracefully.
    }
  }

  /** Check prompt-injection budget for a single call. Returns allowed + remaining budget. */
  checkPromptInjectionBudget(text: string, used: number): { allowed: boolean; used: number; remaining: number } {
    const newPatterns = this.countPromptInjectionPatterns(text);
    const totalUsed = used + newPatterns;
    return {
      allowed: totalUsed <= PROMPT_INJECTION_BUDGET,
      used: totalUsed,
      remaining: Math.max(0, PROMPT_INJECTION_BUDGET - totalUsed),
    };
  }

  /** Record a rate limit hit or pass (best-effort, PII-free). */
  private async recordRateLimit(tenantSlug: string, endpoint: string, limitType: string, blocked: boolean): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    try {
      await this.db.prepare(
        `INSERT INTO rate_limit_events (id, tenant_slug, endpoint, limit_type, blocked)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(crypto.randomUUID(), tenantSlug, endpoint, limitType, blocked ? 1 : 0).run();
    } catch {
      // Table may not exist yet; ignore.
    }
  }
}

/** Abuse detection: evaluate a call for abuse signals and return a safe rejection if needed. */
export interface AbuseSignal {
  type: 'prompt_injection' | 'rapid_repeat' | 'egress_violation' | 'rate_exhaustion';
  severity: 'low' | 'medium' | 'high';
  detail: string;
}

export function detectAbuse(signals: AbuseSignal[]): { allowed: boolean; reason?: string; signals: AbuseSignal[] } {
  const high = signals.filter(s => s.severity === 'high');
  if (high.length > 0) {
    return { allowed: false, reason: 'Request rejected: abuse signal detected', signals };
  }
  return { allowed: true, signals };
}
