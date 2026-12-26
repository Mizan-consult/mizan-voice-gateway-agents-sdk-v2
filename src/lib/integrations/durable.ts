// Durable external-action lifecycle and reconciliation.
//
// This is not a second job engine. Each operation keeps its authoritative row
// in an existing ledger (integration_actions for generic provider actions,
// booking_operations for calendar writes); this module adds leases, an
// append-only attempt history, crash recovery, explicit resolution and a
// receipt projection on top of them.
//
// Rules enforced here:
//  - A claim is persisted before the provider request (the adapters do that).
//  - A stale claim becomes "uncertain", never a new attempt.
//  - An ambiguous outcome is resolved by a provider reference or by an
//    explicit, evidenced human resolution; it is never blindly replayed.
//  - Every read and write is scoped by the tenant passed by the authenticated
//    caller, never by a client-supplied tenant id inside the action.
import { getConnection, getIntegrationAction } from './store';
import { getTenantAdapter } from './adapters';
import {
  BOOKING_STALE_SECONDS, actionActor, actionEvidence, actionProviderRef, actionState, actionTenant,
  externalActionRef, listExternalAttempts, recordExternalAttempt,
  type ExternalActionAttempt, type ExternalActionRef, type ExternalActionSource, type ExternalActionState,
} from './attempts';
import { IntegrationError } from './types';
import type { AdapterEnv } from './adapters/types';

export type DurableEnv = AdapterEnv;

export type ExternalActionResolution = Extract<ExternalActionState, 'confirmed' | 'failed' | 'cancelled' | 'refunded'>;
export const EXTERNAL_ACTION_RESOLUTIONS: readonly ExternalActionResolution[] = ['confirmed', 'failed', 'cancelled', 'refunded'];
const TERMINAL = new Set<string>(['confirmed', 'failed', 'cancelled', 'refunded']);
const INTEGRATION_SOURCE_STATES = new Set<string>(['pending', 'confirmed', 'failed', 'uncertain', 'cancelled', 'refunded']);

export interface ExternalActionReceipt {
  version: 'mizan.external-action.v1';
  tenant: string;
  source: ExternalActionSource;
  provider: string;
  operation: string;
  key: string;
  /** The first durable record is always the request; later states refine it. */
  requested_state: 'requested';
  state: ExternalActionState;
  provider_reference: string | null;
  requested_at: number;
  updated_at: number;
  finalized_at: number | null;
  failure: { code: string; at: number } | null;
  verification_evidence: string | null;
  resolved_by: string | null;
  attempts: ExternalActionAttempt[];
  /** No provider here guarantees exactly-once execution. */
  exactly_once: false;
  semantics: string;
}

export interface ReconcileOutcome {
  status: ExternalActionState | 'in_flight';
  resolution_required: boolean;
  provider_query: 'confirmed' | 'failed' | 'uncertain' | 'unavailable';
  receipt: ExternalActionReceipt;
}

export interface ResolveInput {
  ref: ExternalActionRef;
  resolution: ExternalActionResolution;
  providerRef?: string | null;
  evidence?: string | null;
  actor: string;
}

export interface ListExternalActionsOptions {
  source?: ExternalActionSource;
  state?: ExternalActionState;
  limit?: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(Math.trunc(value), min), max);

function semanticsFor(state: ExternalActionState): string {
  switch (state) {
    case 'pending':
      return 'The action was claimed before the provider request. No final provider outcome is recorded; do not resend.';
    case 'uncertain':
      return 'The provider outcome is unknown. Verify with the provider before any retry.';
    case 'confirmed':
      return 'A provider reference was recorded. It proves the provider accepted the operation, not that the recipient acted on it.';
    case 'failed':
      return 'Terminal failure with no recorded provider result.';
    case 'cancelled':
      return 'A verified resolution says the action was withdrawn; no external effect is asserted.';
    case 'refunded':
      return 'A verified resolution says the external effect was reversed.';
    default:
      return 'The first durable record of the request.';
  }
}

function bookingState(status: string): ExternalActionState {
  switch (status) {
    case 'pending': return 'pending';
    case 'confirmed': return 'confirmed';
    case 'failed': return 'failed';
    case 'cancelled': return 'cancelled';
    default: return 'uncertain';
  }
}

interface IntegrationReceiptRow {
  provider: string; operation: string; idempotency_key: string; state: string; external_id: string | null;
  error_code: string | null; created_at: number; updated_at: number; finalized_at: number | null;
  resolved_by: string | null; resolution_evidence: string | null;
}
interface BookingReceiptRow {
  idempotency_key: string; status: string; external_id: string | null; created_at: number;
  updated_at: number; resolved_by: string | null; resolution_evidence: string | null;
}

const INTEGRATION_RECEIPT_COLUMNS = `provider,operation,idempotency_key,state,external_id,error_code,
  created_at,updated_at,finalized_at,resolved_by,resolution_evidence`;
const BOOKING_RECEIPT_COLUMNS = `idempotency_key,status,external_id,created_at,updated_at,resolved_by,resolution_evidence`;

function integrationReceipt(
  tenant: string, row: IntegrationReceiptRow, attempts: ExternalActionAttempt[],
): ExternalActionReceipt {
  const state = (INTEGRATION_SOURCE_STATES.has(row.state) ? row.state : 'uncertain') as ExternalActionState;
  return {
    version: 'mizan.external-action.v1', tenant, source: 'integration',
    provider: row.provider, operation: row.operation, key: row.idempotency_key,
    requested_state: 'requested', state, provider_reference: row.external_id,
    requested_at: row.created_at, updated_at: row.updated_at, finalized_at: row.finalized_at,
    failure: row.error_code && !['confirmed', 'refunded', 'cancelled'].includes(state)
      ? { code: row.error_code, at: row.updated_at } : null,
    verification_evidence: row.resolution_evidence, resolved_by: row.resolved_by,
    attempts, exactly_once: false, semantics: semanticsFor(state),
  };
}

function bookingReceipt(
  tenant: string, row: BookingReceiptRow, attempts: ExternalActionAttempt[],
): ExternalActionReceipt {
  const state = bookingState(row.status);
  return {
    version: 'mizan.external-action.v1', tenant, source: 'booking',
    provider: 'calendar', operation: 'booking.create', key: row.idempotency_key,
    requested_state: 'requested', state, provider_reference: row.external_id,
    requested_at: row.created_at, updated_at: row.updated_at,
    finalized_at: state === 'pending' ? null : row.updated_at,
    failure: state === 'uncertain' ? { code: 'provider_outcome_unknown', at: row.updated_at }
      : state === 'failed' ? { code: 'booking_failed', at: row.updated_at } : null,
    verification_evidence: row.resolution_evidence, resolved_by: row.resolved_by,
    attempts, exactly_once: false, semantics: semanticsFor(state),
  };
}

/**
 * One traceable receipt for an external action: source row plus every attempt.
 * Returns null when the action does not exist in the caller's tenant.
 */
export async function externalActionReceipt(
  env: DurableEnv, refInput: ExternalActionRef,
): Promise<ExternalActionReceipt | null> {
  const ref = externalActionRef(refInput);
  const attempts = await listExternalAttempts(env, ref);
  if (ref.source === 'integration') {
    const row = await env.DB.prepare(`SELECT ${INTEGRATION_RECEIPT_COLUMNS}
      FROM integration_actions WHERE tenant_slug=? AND provider=? AND idempotency_key=?`)
      .bind(ref.tenantSlug, ref.provider, ref.key).first<IntegrationReceiptRow>();
    return row ? integrationReceipt(ref.tenantSlug, row, attempts) : null;
  }
  const row = await env.DB.prepare(`SELECT ${BOOKING_RECEIPT_COLUMNS}
    FROM booking_operations WHERE tenant_slug=? AND idempotency_key=?`)
    .bind(ref.tenantSlug, ref.key).first<BookingReceiptRow>();
  return row ? bookingReceipt(ref.tenantSlug, row, attempts) : null;
}

/**
 * Crash recovery. A claim whose lease expired is marked uncertain with an
 * attempt entry; nothing is sent again. Exhausted rows stay inspectable.
 */
export async function recoverExternalActions(
  env: DurableEnv, limit = 25,
): Promise<{ integrations: number; bookings: number }> {
  const bounded = clamp(limit, 1, 100);
  const now = Math.floor(Date.now() / 1000);
  const stale = (await env.DB.prepare(`SELECT tenant_slug,provider,idempotency_key FROM integration_actions
    WHERE state='pending' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?
    ORDER BY lease_expires_at LIMIT ?`).bind(now, bounded)
    .all<{ tenant_slug: string; provider: string; idempotency_key: string }>()).results;
  let integrations = 0;
  for (const row of stale) {
    const changed = await env.DB.prepare(`UPDATE integration_actions
      SET state='uncertain',error_code='lease_expired',lease_expires_at=NULL,updated_at=?
      WHERE tenant_slug=? AND provider=? AND idempotency_key=?
        AND state='pending' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?`)
      .bind(now, row.tenant_slug, row.provider, row.idempotency_key, now).run();
    if (!changed.meta.changes) continue;
    integrations += 1;
    await recordExternalAttempt(env, {
      tenantSlug: row.tenant_slug, source: 'integration', provider: row.provider, key: row.idempotency_key,
      state: 'uncertain', errorCode: 'lease_expired',
      evidence: 'worker claim expired without a recorded provider outcome; no automatic replay',
    });
  }
  const staleBookings = (await env.DB.prepare(`SELECT tenant_slug,idempotency_key FROM booking_operations
    WHERE status='pending' AND last_attempt_at IS NOT NULL AND last_attempt_at<=?
    ORDER BY last_attempt_at LIMIT ?`).bind(now - BOOKING_STALE_SECONDS, bounded)
    .all<{ tenant_slug: string; idempotency_key: string }>()).results;
  let bookings = 0;
  for (const row of staleBookings) {
    const changed = await env.DB.prepare(`UPDATE booking_operations SET status='uncertain',updated_at=?
      WHERE tenant_slug=? AND idempotency_key=? AND status='pending'
        AND last_attempt_at IS NOT NULL AND last_attempt_at<=?`)
      .bind(now, row.tenant_slug, row.idempotency_key, now - BOOKING_STALE_SECONDS).run();
    if (!changed.meta.changes) continue;
    bookings += 1;
    await recordExternalAttempt(env, {
      tenantSlug: row.tenant_slug, source: 'booking', provider: 'calendar', key: row.idempotency_key,
      state: 'uncertain', errorCode: 'provider_outcome_unknown',
      evidence: 'booking attempt exceeded its window without provider confirmation; no automatic replay',
    });
  }
  return { integrations, bookings };
}

async function expireIntegrationLease(
  env: DurableEnv, tenant: string, provider: string, key: string, now: number,
): Promise<boolean> {
  const changed = await env.DB.prepare(`UPDATE integration_actions
    SET state='uncertain',error_code='lease_expired',lease_expires_at=NULL,updated_at=?
    WHERE tenant_slug=? AND provider=? AND idempotency_key=?
      AND state='pending' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?`)
    .bind(now, tenant, provider, key, now).run();
  if (!changed.meta.changes) return false;
  await recordExternalAttempt(env, {
    tenantSlug: tenant, source: 'integration', provider, key,
    state: 'uncertain', errorCode: 'lease_expired',
    evidence: 'worker claim expired without a recorded provider outcome; no automatic replay',
  });
  return true;
}

/**
 * Read-only reconciliation. Queries the provider only through an adapter that
 * implements `reconcile` (never a write); otherwise reports that an explicit
 * resolution is required.
 */
export async function reconcileExternalAction(
  env: DurableEnv, refInput: ExternalActionRef, options: { actor: string; fetcher?: typeof fetch },
): Promise<ReconcileOutcome> {
  const ref = externalActionRef(refInput);
  const actor = actionActor(options.actor);
  if (!actor) throw new IntegrationError('actor_required', 400);
  if (ref.source === 'booking') {
    const receipt = await externalActionReceipt(env, ref);
    if (!receipt) throw new IntegrationError('action_not_found', 404);
    return {
      status: receipt.state, resolution_required: !['confirmed', 'failed', 'cancelled'].includes(receipt.state),
      provider_query: 'unavailable', receipt,
    };
  }
  let action = await getIntegrationAction(env, ref.tenantSlug, ref.provider, ref.key);
  if (!action) throw new IntegrationError('action_not_found', 404);
  const now = Math.floor(Date.now() / 1000);
  if (action.state === 'pending' && action.lease_expires_at !== null && action.lease_expires_at > now) {
    return {
      status: 'in_flight', resolution_required: false, provider_query: 'unavailable',
      receipt: (await externalActionReceipt(env, ref))!,
    };
  }
  if (action.state === 'pending') {
    await expireIntegrationLease(env, ref.tenantSlug, ref.provider, ref.key, now);
    action = (await getIntegrationAction(env, ref.tenantSlug, ref.provider, ref.key)) ?? action;
  }
  if (TERMINAL.has(action.state)) {
    return {
      status: action.state as ExternalActionState, resolution_required: false, provider_query: 'unavailable',
      receipt: (await externalActionReceipt(env, ref))!,
    };
  }

  let query: ReconcileOutcome['provider_query'] = 'unavailable';
  try {
    const adapter = getTenantAdapter(action.provider);
    if (adapter.reconcile) {
      const connection = await getConnection(env, ref.tenantSlug, action.provider);
      if (!connection) throw new IntegrationError('not_connected', 404);
      const result = await adapter.reconcile(env, connection, action, options.fetcher);
      if (result.state === 'confirmed' || result.state === 'failed') {
        const receipt = await resolveExternalAction(env, {
          ref, resolution: result.state, providerRef: result.externalId ?? null,
          evidence: result.evidence, actor,
        });
        return { status: result.state, resolution_required: false, provider_query: result.state, receipt };
      }
      await recordExternalAttempt(env, {
        ...ref, state: 'uncertain', errorCode: result.errorCode, evidence: result.evidence, actor,
      });
      query = 'uncertain';
    }
  } catch (error) {
    if (error instanceof IntegrationError && error.code === 'not_connected') throw error;
    // A failed provider query must never become a write retry.
    await recordExternalAttempt(env, {
      ...ref, state: 'uncertain', errorCode: 'provider_query_failed',
      evidence: 'provider reconciliation query failed; outcome still unknown', actor,
    });
    query = 'uncertain';
  }
  const receipt = (await externalActionReceipt(env, ref))!;
  return { status: 'uncertain', resolution_required: true, provider_query: query, receipt };
}

/**
 * Explicit, evidenced resolution of an ambiguous or in-doubt action.
 * A confirmed resolution requires a provider reference; every other
 * resolution requires written evidence. Nothing is sent to the provider.
 */
export async function resolveExternalAction(env: DurableEnv, input: ResolveInput): Promise<ExternalActionReceipt> {
  if (!input || typeof input !== 'object') throw new IntegrationError('invalid_resolution', 400);
  const ref = externalActionRef(input.ref);
  if (!EXTERNAL_ACTION_RESOLUTIONS.includes(input.resolution)) throw new IntegrationError('invalid_resolution', 400);
  const actor = actionActor(input.actor);
  if (!actor) throw new IntegrationError('actor_required', 400);
  const providerRef = actionProviderRef(input.providerRef);
  const evidence = actionEvidence(input.evidence);
  if (input.resolution === 'confirmed' && !providerRef) throw new IntegrationError('provider_reference_required', 400);
  if (input.resolution !== 'confirmed' && !evidence) throw new IntegrationError('evidence_required', 400);
  const now = Math.floor(Date.now() / 1000);

  if (ref.source === 'integration') {
    const row = await getIntegrationAction(env, ref.tenantSlug, ref.provider, ref.key);
    if (!row) throw new IntegrationError('action_not_found', 404);
    if (row.state === input.resolution) return (await externalActionReceipt(env, ref))!;
    let changed: { meta: { changes: number } };
    if (input.resolution === 'refunded') {
      changed = await env.DB.prepare(`UPDATE integration_actions
        SET state='refunded',finalized_at=?,resolved_by=?,resolution_evidence=COALESCE(?,resolution_evidence),updated_at=?
        WHERE tenant_slug=? AND provider=? AND idempotency_key=? AND state='confirmed'`)
        .bind(now, actor, evidence, now, ref.tenantSlug, ref.provider, ref.key).run();
    } else {
      // A live lease means a provider request may still be in flight.
      changed = await env.DB.prepare(`UPDATE integration_actions
        SET state=?,external_id=COALESCE(?,external_id),finalized_at=?,resolved_by=?,
            resolution_evidence=COALESCE(?,resolution_evidence),lease_expires_at=NULL,updated_at=?
        WHERE tenant_slug=? AND provider=? AND idempotency_key=? AND state IN ('pending','uncertain')
          AND (state='uncertain' OR lease_expires_at IS NULL OR lease_expires_at<=?)`)
        .bind(input.resolution, providerRef, now, actor, evidence, now, ref.tenantSlug, ref.provider, ref.key, now).run();
    }
    if (!changed.meta.changes) {
      const current = await getIntegrationAction(env, ref.tenantSlug, ref.provider, ref.key);
      if (!current) throw new IntegrationError('action_not_found', 404);
      if (current.state === input.resolution) return (await externalActionReceipt(env, ref))!;
      throw new IntegrationError(current.state === 'pending' ? 'action_in_flight' : 'action_state_conflict', 409);
    }
    await recordExternalAttempt(env, {
      ...ref, state: input.resolution, providerRef: providerRef ?? row.external_id, evidence, actor,
    });
    return (await externalActionReceipt(env, ref))!;
  }

  if (input.resolution === 'refunded') throw new IntegrationError('unsupported_resolution', 400);
  const row = await env.DB.prepare('SELECT status,external_id FROM booking_operations WHERE tenant_slug=? AND idempotency_key=?')
    .bind(ref.tenantSlug, ref.key).first<{ status: string; external_id: string | null }>();
  if (!row) throw new IntegrationError('action_not_found', 404);
  const status = input.resolution === 'confirmed' ? 'confirmed' : input.resolution === 'cancelled' ? 'cancelled' : 'failed';
  if (row.status === status) return (await externalActionReceipt(env, ref))!;
  const changed = await env.DB.prepare(`UPDATE booking_operations
    SET status=?,external_id=COALESCE(?,external_id),updated_at=?,resolved_by=?,resolution_evidence=COALESCE(?,resolution_evidence)
    WHERE tenant_slug=? AND idempotency_key=? AND status IN ('pending','uncertain')`)
    .bind(status, providerRef, now, actor, evidence, ref.tenantSlug, ref.key).run();
  if (!changed.meta.changes) throw new IntegrationError('action_state_conflict', 409);
  await recordExternalAttempt(env, { ...ref, state: input.resolution, providerRef, evidence, actor });
  return (await externalActionReceipt(env, ref))!;
}

/** All attempts for the listed keys in one query, grouped by provider and key. */
async function attemptsFor(
  env: DurableEnv, tenant: string, source: ExternalActionSource, keys: readonly string[],
): Promise<Map<string, ExternalActionAttempt[]>> {
  const grouped = new Map<string, ExternalActionAttempt[]>();
  const unique = [...new Set(keys)];
  if (!unique.length) return grouped;
  const { results } = await env.DB.prepare(`SELECT provider,operation_key,attempt,state,provider_ref,error_code,evidence,actor,created_at
    FROM external_action_attempts
    WHERE tenant_slug=? AND source=? AND operation_key IN (${unique.map(() => '?').join(',')})
    ORDER BY attempt`)
    .bind(tenant, source, ...unique).all<ExternalActionAttempt & { provider: string; operation_key: string }>();
  for (const row of results) {
    const groupKey = row.provider + '\u0000' + row.operation_key;
    const list = grouped.get(groupKey) ?? [];
    list.push({
      attempt: row.attempt, state: row.state, provider_ref: row.provider_ref,
      error_code: row.error_code, evidence: row.evidence, actor: row.actor, created_at: row.created_at,
    });
    grouped.set(groupKey, list);
  }
  return grouped;
}

/** Tenant-scoped list of actionable receipts across both existing ledgers. */
export async function listExternalActions(
  env: DurableEnv, tenantSlug: string, options: ListExternalActionsOptions = {},
): Promise<ExternalActionReceipt[]> {
  const tenant = actionTenant(tenantSlug);
  const limit = clamp(options.limit ?? 25, 1, 25);
  const state = options.state === undefined ? null : actionState(options.state);
  const source = options.source;
  if (source !== undefined && source !== 'integration' && source !== 'booking') {
    throw new IntegrationError('invalid_action_source', 400);
  }
  const receipts: ExternalActionReceipt[] = [];
  if (source !== 'booking') {
    const { results } = await env.DB.prepare(`SELECT ${INTEGRATION_RECEIPT_COLUMNS} FROM integration_actions
      WHERE tenant_slug=? AND (? IS NULL OR state=?)
      ORDER BY updated_at DESC,provider,idempotency_key LIMIT ?`)
      .bind(tenant, state, state, limit).all<IntegrationReceiptRow>();
    const grouped = await attemptsFor(env, tenant, 'integration', results.map(row => row.idempotency_key));
    for (const row of results) {
      receipts.push(integrationReceipt(tenant, row, grouped.get(row.provider + '\u0000' + row.idempotency_key) ?? []));
    }
  }
  if (source !== 'integration') {
    const { results } = await env.DB.prepare(`SELECT ${BOOKING_RECEIPT_COLUMNS} FROM booking_operations
      WHERE tenant_slug=? AND (? IS NULL OR status=?)
      ORDER BY updated_at DESC,idempotency_key LIMIT ?`)
      .bind(tenant, state, state, limit).all<BookingReceiptRow>();
    const grouped = await attemptsFor(env, tenant, 'booking', results.map(row => row.idempotency_key));
    for (const row of results) {
      receipts.push(bookingReceipt(tenant, row, grouped.get('calendar\u0000' + row.idempotency_key) ?? []));
    }
  }
  return receipts.sort((a, b) => b.updated_at - a.updated_at || a.key.localeCompare(b.key)).slice(0, limit);
}
