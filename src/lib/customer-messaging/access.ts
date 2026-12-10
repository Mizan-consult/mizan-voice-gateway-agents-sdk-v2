import { CUSTOMER_PROVIDERS, customerMessagingEnabled, enabledChannel, type ChannelProviderEnv, type CustomerProvider } from './providers';

// Shared with the atomic inbound and reply claims. Managed plans keep their
// existing policy; self-service plans require a currently paid period.
export const CUSTOMER_ENTITLED = `t.status<>'suspended' AND (t.plan_tier<>'self_serve' OR EXISTS(
  SELECT 1 FROM tenant_subscriptions s WHERE s.tenant_slug=t.slug AND s.paid_until>unixepoch()))`;

export interface TenantSubscriptionAccess {
  paymentRequired: boolean | null;
  status: 'active' | 'expired' | 'unknown';
  customerMessagingAllowed: boolean;
}

export async function tenantSubscriptionAccess(db: D1Database, slug: string): Promise<TenantSubscriptionAccess> {
  const unavailable: TenantSubscriptionAccess = { paymentRequired: null, status: 'unknown', customerMessagingAllowed: false };
  const tenant = await Promise.resolve().then(() => db.prepare('SELECT status,plan_tier FROM tenants WHERE slug=?').bind(slug)
    .first<{ status: string; plan_tier: string }>()).catch(() => null);
  if (!tenant || !tenant.plan_tier) return unavailable;
  const paymentRequired = tenant.plan_tier === 'self_serve';
  const subscription = await Promise.resolve().then(() => db.prepare('SELECT paid_until>unixepoch() AS active FROM tenant_subscriptions WHERE tenant_slug=?')
    .bind(slug).first<{ active: number }>()).catch(() => null);
  const status = subscription?.active === 1 ? 'active' : subscription?.active === 0 ? 'expired' : 'unknown';
  return { paymentRequired, status, customerMessagingAllowed: tenant.status !== 'suspended' && (!paymentRequired || status === 'active') };
}

export interface CustomerChannelAccessEnv extends ChannelProviderEnv {
  DB: D1Database;
  MIZAN_ACCOUNT_ORIGIN?: string;
}

export function customerInboxEnabled(env: CustomerChannelAccessEnv) {
  return !!env.MIZAN_ACCOUNT_ORIGIN && customerMessagingEnabled(env);
}

export async function customerChannelStatus(env: CustomerChannelAccessEnv, tenant: string) {
  const stored = await env.DB.prepare(`SELECT c.provider,c.label,c.state,
    c.credential_enc IS NOT NULL AND length(c.credential_enc)>0 AS has_credential,
    EXISTS(SELECT 1 FROM customer_messages m WHERE m.channel_id=c.id AND m.tenant_slug=c.tenant_slug
      AND m.channel_revision=c.revision AND m.state='accepted' AND length(trim(m.receipt_id))>0) AS verified_reply
    FROM customer_channels c WHERE c.tenant_slug=?`)
    .bind(tenant).all<{ provider: CustomerProvider; label: string; state: 'connecting' | 'connected' | 'attention' | 'disconnected';
      has_credential: number; verified_reply: number }>();
  return CUSTOMER_PROVIDERS.map(provider => {
    const row = stored.results.find(item => item.provider === provider);
    return { provider, enabled: enabledChannel(env, provider), state: row?.state ?? 'disconnected',
      label: row?.label ?? null, hasCredential: !!row?.has_credential, tested: !!row?.verified_reply };
  });
}
