/**
 * Learning policy: which tenant may have calls observed, whether reviewed
 * rules may be applied to it, and how much evidence a suggestion needs.
 *
 * The policy row (migration-049) wins when it exists. Before that migration,
 * or for a tenant without a row, the deployment-wide environment scope is the
 * fallback, so an existing single-tenant experiment keeps working unchanged.
 */
export const DEFAULT_MIN_EVIDENCE = 3;

export interface LearningPolicy {
  observation: boolean;
  application: boolean;
  minEvidence: number;
}

export interface LearningPolicyEnv {
  DB: D1Database;
  LEARNING_OBSERVATION_TENANT?: string;
  LEARNING_APPLICATION_TENANT?: string;
}

type PolicyRow = { observation_enabled: number; application_enabled: number; min_evidence: number };

export async function resolveLearningPolicy(env: LearningPolicyEnv, tenantSlug: string): Promise<LearningPolicy> {
  let row: PolicyRow | null = null;
  if (tenantSlug) {
    try {
      row = await env.DB.prepare(`SELECT observation_enabled,application_enabled,min_evidence
        FROM tenant_learning_policy WHERE tenant_slug=?`).bind(tenantSlug).first<PolicyRow>();
    } catch {
      // The table arrives with migration-049; before it, the env scope is the only switch.
      row = null;
    }
  }
  const envScoped = (value?: string) => Boolean(tenantSlug) && value?.trim() === tenantSlug;
  const minEvidence = row && Number.isInteger(row.min_evidence) && row.min_evidence >= 1
    ? Math.min(100, row.min_evidence)
    : DEFAULT_MIN_EVIDENCE;
  return {
    observation: row ? row.observation_enabled === 1 : envScoped(env.LEARNING_OBSERVATION_TENANT),
    application: row ? row.application_enabled === 1 : envScoped(env.LEARNING_APPLICATION_TENANT),
    minEvidence,
  };
}
