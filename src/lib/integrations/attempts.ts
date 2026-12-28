// Append-only attempt and receipt log for external actions.
//
// The authoritative state stays in each source ledger (integration_actions or
// booking_operations). This module only records what was requested, what came
// back and who resolved an ambiguous outcome. It never dispatches a request.
import { redactPII } from '../crypto';
import { IntegrationError } from './types';

export const EXTERNAL_ACTION_SOURCES = ['integration', 'booking'] as const;
export type ExternalActionSource = typeof EXTERNAL_ACTION_SOURCES[number];

export const EXTERNAL_ACTION_STATES = [
  'requested', 'pending', 'confirmed', 'failed', 'uncertain', 'cancelled', 'refunded',
] as const;
export type ExternalActionState = typeof EXTERNAL_ACTION_STATES[number];

/** How long one worker claim is allowed to stay "in flight" before recovery. */
export const ACTION_LEASE_SECONDS = 120;
/** A booking attempt older than this without a provider result is uncertain. */
export const BOOKING_STALE_SECONDS = 120;

export interface ExternalActionRef {
  tenantSlug: string;
  source: ExternalActionSource;
  provider: string;
  key: string;
}

export interface ExternalActionAttempt {
  attempt: number;
  state: ExternalActionState;
  provider_ref: string | null;
  error_code: string | null;
  evidence: string | null;
  actor: string | null;
  created_at: number;
}

export interface AttemptInput extends ExternalActionRef {
  state: ExternalActionState;
  providerRef?: string | null;
  errorCode?: string | null;
  evidence?: string | null;
  actor?: string | null;
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const PROVIDER = /^[a-z][a-z0-9_]{1,40}$/u;
const KEY = /^[A-Za-z0-9_.:-]{1,128}$/u;
const PROVIDER_REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/u;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,59}$/u;
// Identity of whoever resolved an action: a user id, email or system label.
// No whitespace or control characters, bounded length.
const ACTOR = /^[^\s\u0000-\u001f\u007f]{1,100}$/u;
const EVIDENCE_MAX = 400;

export function actionTenant(value: unknown): string {
  if (typeof value !== 'string' || !SLUG.test(value)) throw new IntegrationError('invalid_tenant', 400);
  return value;
}

export function externalActionRef(value: ExternalActionRef): ExternalActionRef {
  if (!value || typeof value !== 'object') throw new IntegrationError('invalid_action_reference', 400);
  const tenantSlug = actionTenant(value.tenantSlug);
  const { source, provider, key } = value;
  if (!(EXTERNAL_ACTION_SOURCES as readonly string[]).includes(source)) {
    throw new IntegrationError('invalid_action_source', 400);
  }
  if (typeof provider !== 'string' || !PROVIDER.test(provider)) throw new IntegrationError('invalid_provider', 400);
  // Bookings have no provider column of their own; they share one namespace.
  if (source === 'booking' && provider !== 'calendar') throw new IntegrationError('invalid_provider', 400);
  if (typeof key !== 'string' || !KEY.test(key)) throw new IntegrationError('invalid_action_key', 400);
  return { tenantSlug, source, provider, key };
}

export function actionState(value: unknown): ExternalActionState {
  if (typeof value !== 'string' || !(EXTERNAL_ACTION_STATES as readonly string[]).includes(value)) {
    throw new IntegrationError('invalid_action_state', 400);
  }
  return value as ExternalActionState;
}

/**
 * Bounded, redacted evidence text. Callers must never pass payloads,
 * credentials or provider response bodies; this is the last line of defense.
 */
export function actionEvidence(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new IntegrationError('invalid_evidence', 400);
  const cleaned = redactPII(value.replace(/[\u0000-\u001f\u007f]/gu, ' ')).replace(/\s+/gu, ' ').trim();
  return cleaned ? cleaned.slice(0, EVIDENCE_MAX) : null;
}

export function actionProviderRef(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !PROVIDER_REF.test(value)) {
    throw new IntegrationError('invalid_provider_reference', 400);
  }
  return value;
}

export function actionErrorCode(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && ERROR_CODE.test(value) ? value : 'unknown_error';
}

export function actionActor(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !ACTOR.test(value)) throw new IntegrationError('invalid_actor', 400);
  return value;
}

/**
 * Append one attempt with the next sequence number. The primary key makes a
 * concurrent double append impossible; a collision is retried, never merged.
 */
export async function recordExternalAttempt(env: { DB: D1Database }, input: AttemptInput): Promise<number> {
  const ref = externalActionRef(input);
  const state = actionState(input.state);
  const providerRef = actionProviderRef(input.providerRef);
  const errorCode = actionErrorCode(input.errorCode);
  const evidence = actionEvidence(input.evidence);
  const actor = actionActor(input.actor);
  for (let tries = 0; tries < 3; tries += 1) {
    try {
      const row = await env.DB.prepare(`INSERT INTO external_action_attempts(
          tenant_slug,source,provider,operation_key,attempt,state,provider_ref,error_code,evidence,actor)
        SELECT ?,?,?,?,COALESCE(MAX(attempt),0)+1,?,?,?,?,?
        FROM external_action_attempts
        WHERE tenant_slug=? AND source=? AND provider=? AND operation_key=?
        RETURNING attempt`)
        .bind(ref.tenantSlug, ref.source, ref.provider, ref.key, state, providerRef, errorCode, evidence, actor,
          ref.tenantSlug, ref.source, ref.provider, ref.key).first<{ attempt: number }>();
      if (row) return row.attempt;
    } catch (error) {
      if (!/UNIQUE constraint failed/iu.test(String((error as Error)?.message ?? error))) throw error;
    }
  }
  throw new IntegrationError('attempt_record_failed', 503);
}

export async function listExternalAttempts(
  env: { DB: D1Database }, refInput: ExternalActionRef, limit = 50,
): Promise<ExternalActionAttempt[]> {
  const ref = externalActionRef(refInput);
  const bounded = Math.min(Math.max(Math.trunc(limit), 1), 100);
  const { results } = await env.DB.prepare(`SELECT attempt,state,provider_ref,error_code,evidence,actor,created_at
    FROM external_action_attempts
    WHERE tenant_slug=? AND source=? AND provider=? AND operation_key=?
    ORDER BY attempt LIMIT ?`)
    .bind(ref.tenantSlug, ref.source, ref.provider, ref.key, bounded).all<ExternalActionAttempt>();
  return results;
}
