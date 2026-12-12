/**
 * Server-side commercial entitlement check.
 *
 * Tenants on an explicitly approved plan (pilots, existing customers) keep
 * their current access. Self-serve tenants need a paid subscription that is
 * still active: creating an account must never grant free service usage.
 */
export async function tenantEntitled(db: D1Database, tenantSlug: string): Promise<boolean> {
  const tenant = await db.prepare('SELECT plan_tier FROM tenants WHERE slug=?')
    .bind(tenantSlug).first<{ plan_tier: string }>();
  if (!tenant) return false;
  if (tenant.plan_tier !== 'self_serve') return true;
  const subscription = await db.prepare('SELECT 1 AS ok FROM tenant_subscriptions WHERE tenant_slug=? AND paid_until>unixepoch()')
    .bind(tenantSlug).first();
  return !!subscription;
}
