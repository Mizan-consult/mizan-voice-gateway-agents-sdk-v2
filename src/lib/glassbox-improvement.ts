// Read-only improvement evidence projection.
//
// Learning observations, candidates and reviews are authoritative source rows.
// This module exposes only counts, evaluator/version codes and timestamps:
// candidate rule text, signal payloads, fingerprints, session IDs and reviewer
// identities never leave the database. No table tracks whether an approved
// learning was applied to live calls, so that state is explicitly reported as
// not_recorded rather than inferred.

import type { SessionUser } from './auth';
import { glassboxTenantScope } from './glassbox-execution';

export const IMPROVEMENT_SCHEMA_VERSION = 'glassbox.improvement.v1' as const;
export type ImprovementSourceState = 'available' | 'unavailable';

export interface ImprovementEvidence {
  schema_version: typeof IMPROVEMENT_SCHEMA_VERSION;
  tenant_scope: string;
  generated_at: string;
  source_status: {
    observations: ImprovementSourceState;
    candidates: ImprovementSourceState;
    reviews: ImprovementSourceState;
  };
  observations: {
    total: number;
    processed: number;
    pending: number;
    latest_at: number | null;
    evaluator_versions: string[];
  } | null;
  candidates: {
    total: number;
    latest_seen_at: number | null;
    categories: Array<{ category: string; count: number }>;
  } | null;
  reviews: {
    total: number;
    latest_reviewed_at: number | null;
    states: Array<{ state: 'pending' | 'approved' | 'rejected'; count: number }>;
  } | null;
  applied: 'not_recorded';
}

const CODE = /^[a-z][a-z0-9_.-]{0,40}$/;
const REVIEW_STATES = new Set(['pending', 'approved', 'rejected']);

function safeCode(value: unknown): string {
  return typeof value === 'string' && CODE.test(value) ? value : 'custom';
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function epoch(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export async function improvementEvidence(
  env: { DB: D1Database },
  user: SessionUser,
  admin: boolean,
  requestedTenant: string | null,
): Promise<ImprovementEvidence | null> {
  const tenant = await glassboxTenantScope(env.DB, user, admin, requestedTenant);
  if (!tenant) return null;

  const source_status: ImprovementEvidence['source_status'] = {
    observations: 'unavailable',
    candidates: 'unavailable',
    reviews: 'unavailable',
  };

  let observations: ImprovementEvidence['observations'] = null;
  try {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN processed_at IS NULL THEN 1 ELSE 0 END),0) AS pending,
      COALESCE(SUM(CASE WHEN processed_at IS NOT NULL THEN 1 ELSE 0 END),0) AS processed,
      MAX(created_at) AS latest_at
      FROM learning_observation_events WHERE tenant_slug=?`).bind(tenant).first<Record<string, unknown>>();
    const versions = await env.DB.prepare(`SELECT DISTINCT evaluator_version FROM learning_observation_events
      WHERE tenant_slug=? ORDER BY evaluator_version LIMIT 32`).bind(tenant).all<{ evaluator_version: string }>();
    observations = {
      total: count(row?.total),
      pending: count(row?.pending),
      processed: count(row?.processed),
      latest_at: epoch(row?.latest_at),
      evaluator_versions: versions.results.map(item => safeCode(item.evaluator_version)),
    };
    source_status.observations = 'available';
  } catch { /* unavailable is not zero */ }

  let candidates: ImprovementEvidence['candidates'] = null;
  try {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS total, MAX(last_seen_at) AS latest_seen_at
      FROM learning_observation_candidates WHERE tenant_slug=?`).bind(tenant).first<Record<string, unknown>>();
    const categories = await env.DB.prepare(`SELECT category, COUNT(*) AS count
      FROM learning_observation_candidates WHERE tenant_slug=? GROUP BY category ORDER BY category LIMIT 64`).bind(tenant)
      .all<{ category: string; count: number }>();
    candidates = {
      total: count(row?.total),
      latest_seen_at: epoch(row?.latest_seen_at),
      categories: categories.results.map(item => ({ category: safeCode(item.category), count: count(item.count) })),
    };
    source_status.candidates = 'available';
  } catch { /* unavailable is not zero */ }

  let reviews: ImprovementEvidence['reviews'] = null;
  try {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS total, MAX(reviewed_at) AS latest_reviewed_at
      FROM learning_observation_reviews WHERE tenant_slug=?`).bind(tenant).first<Record<string, unknown>>();
    const states = await env.DB.prepare(`SELECT state, COUNT(*) AS count
      FROM learning_observation_reviews WHERE tenant_slug=? GROUP BY state ORDER BY state LIMIT 16`).bind(tenant)
      .all<{ state: string; count: number }>();
    reviews = {
      total: count(row?.total),
      latest_reviewed_at: epoch(row?.latest_reviewed_at),
      states: states.results
        .filter(item => REVIEW_STATES.has(String(item.state)))
        .map(item => ({ state: item.state as 'pending' | 'approved' | 'rejected', count: count(item.count) })),
    };
    source_status.reviews = 'available';
  } catch { /* unavailable is not zero */ }

  return {
    schema_version: IMPROVEMENT_SCHEMA_VERSION,
    tenant_scope: tenant,
    generated_at: new Date().toISOString(),
    source_status,
    observations,
    candidates,
    reviews,
    applied: 'not_recorded',
  };
}
