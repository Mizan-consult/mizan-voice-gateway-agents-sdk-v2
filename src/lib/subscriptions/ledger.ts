import { DEFAULT_MIZAN_VOICE_ID } from '../tenant';
import { type AccountEnv } from './accounts';
import {
  CHECKOUT_SECONDS, PERIOD_SECONDS, Paymob, PaymobError, paidTransaction,
  paymobConfig, providerId, providerTimestamp, record, type PaymentMode, type PaymobEnv, type ProviderRecord,
} from './paymob';

export type LedgerEnv = AccountEnv & PaymobEnv;

export interface Checkout {
  id: string;
  email: string;
  tenant_slug: string;
  organization: string;
  password_hash: string | null;
  mode: PaymentMode;
  plan_id: string;
  card_integration: string;
  recurring_integration: string;
  amount_piasters: number;
  voice_seconds: number;
  messages: number;
  concurrency: number;
  state: 'creating' | 'open' | 'uncertain' | 'paid' | 'rejected' | 'expired';
  order_id: string | null;
  checkout_url_enc: string | null;
  created_at: number;
  expires_at: number;
}

export interface Subscription {
  tenant_slug: string;
  provider_id: string;
  checkout_id: string;
  paid_start: number;
  paid_until: number;
  renewal: 'auto' | 'cancel_pending' | 'cancelled';
  renewal_failed: number;
}

export function checkoutByEmail(db: D1Database, email: string) {
  return db.prepare(`SELECT * FROM subscription_checkouts WHERE email=?
    ORDER BY created_at DESC,rowid DESC LIMIT 1`).bind(email).first<Checkout>();
}

export function subscriptionForTenant(db: D1Database, tenant: string) {
  return db.prepare('SELECT * FROM tenant_subscriptions WHERE tenant_slug=?').bind(tenant).first<Subscription>();
}

function matchesPrice(tx: ProviderRecord, checkout: Checkout, integration: string) {
  return tx.currency === 'EGP' && Number(tx.amount_cents) === checkout.amount_piasters &&
    providerId(tx.integration_id) === integration;
}

function matchesSubscription(remote: ProviderRecord, checkout: Checkout) {
  return providerId(remote.plan_id) === checkout.plan_id && providerId(remote.integration) === checkout.recurring_integration &&
    Number(remote.amount_cents) === checkout.amount_piasters && Number(remote.frequency) === 30;
}

export const renewalStopped = (remote: ProviderRecord) => ['canceled', 'cancelled'].includes(String(remote.state).toLowerCase());

async function initialCheckout(env: LedgerEnv, tx: ProviderRecord, mode: PaymentMode) {
  const order = record(tx.order);
  const id = providerId(order.id);
  const reference = order.merchant_order_id;
  if (typeof reference !== 'string' || !/^mz_[a-f0-9-]{36}$/u.test(reference) || !id) return null;
  return env.DB.prepare('SELECT * FROM subscription_checkouts WHERE id=? AND mode=? AND (order_id IS NULL OR order_id=?)')
    .bind(reference, mode, id).first<Checkout>();
}

async function activate(env: LedgerEnv, checkout: Checkout, tx: ProviderRecord, remote: ProviderRecord) {
  const txId = providerId(tx.id), provider = providerId(remote.id), paidAt = providerTimestamp(tx.created_at);
  if (!txId || !provider || !paidAt || paidAt < checkout.created_at - 300 ||
      providerId(remote.initial_transaction) !== txId || !matchesSubscription(remote, checkout) ||
      !paidTransaction(tx) || !matchesPrice(tx, checkout, checkout.card_integration)) return false;
  if (checkout.state === 'paid') return true;

  const operation = crypto.randomUUID();
  const fromCheckout = 'FROM subscription_checkouts WHERE id=? AND activation_id=?';
  const statements = [
    env.DB.prepare(`UPDATE subscription_checkouts SET state='paid',activation_id=?
      WHERE id=? AND state IN ('creating','open','uncertain','expired')
      AND NOT EXISTS(SELECT 1 FROM subscription_receipts WHERE transaction_id=?)
      AND NOT EXISTS(SELECT 1 FROM tenant_subscriptions WHERE provider_id=?)
      AND (? IS NULL OR NOT EXISTS(SELECT 1 FROM portal_users WHERE email=?))
      AND (? IS NOT NULL OR EXISTS(SELECT 1 FROM tenant_subscriptions
        WHERE tenant_slug=subscription_checkouts.tenant_slug AND renewal='cancelled' AND paid_until<=unixepoch()))`)
      .bind(operation, checkout.id, txId, provider, checkout.password_hash, checkout.email, checkout.password_hash),
  ];
  if (checkout.password_hash !== null) {
    statements.push(
      env.DB.prepare(`INSERT INTO tenants(id,slug,name,plan_tier,max_concurrent_sessions)
        SELECT 'c_' || tenant_slug,tenant_slug,organization,'self_serve',concurrency ${fromCheckout}`).bind(checkout.id, operation),
      env.DB.prepare(`INSERT INTO tenant_voice_config(tenant_slug,system_prompt,voice_id)
        SELECT tenant_slug,'',? ${fromCheckout}`).bind(DEFAULT_MIZAN_VOICE_ID, checkout.id, operation),
      env.DB.prepare(`INSERT INTO portal_users(id,tenant_slug,email,password_hash,role)
        SELECT ?,tenant_slug,email,password_hash,'clinic_admin' ${fromCheckout}`).bind(crypto.randomUUID(), checkout.id, operation),
    );
  }
  statements.push(
    env.DB.prepare(`INSERT INTO tenant_subscriptions(tenant_slug,checkout_id,provider_id,paid_start,paid_until,renewal)
      SELECT tenant_slug,id,?,?,?,? ${fromCheckout}
      ON CONFLICT(tenant_slug) DO UPDATE SET checkout_id=excluded.checkout_id,provider_id=excluded.provider_id,
        paid_start=excluded.paid_start,paid_until=excluded.paid_until,renewal=excluded.renewal,renewal_failed=0,checked_at=0`)
      .bind(provider, paidAt, paidAt + PERIOD_SECONDS, renewalStopped(remote) ? 'cancelled' : 'auto', checkout.id, operation),
    env.DB.prepare(`INSERT INTO tenant_billing(tenant_slug,monthly_seconds,max_call_seconds)
      SELECT tenant_slug,voice_seconds,MIN(voice_seconds,300) ${fromCheckout}
      ON CONFLICT(tenant_slug) DO UPDATE SET monthly_seconds=excluded.monthly_seconds,max_call_seconds=excluded.max_call_seconds`)
      .bind(checkout.id, operation),
    env.DB.prepare(`UPDATE tenants SET max_concurrent_sessions=?
      WHERE slug=? AND EXISTS(SELECT 1 ${fromCheckout})`).bind(checkout.concurrency, checkout.tenant_slug, checkout.id, operation),
    env.DB.prepare(`INSERT INTO subscription_receipts(transaction_id,tenant_slug,subscription_id,amount_piasters,paid_at,applied_id)
      SELECT ?,tenant_slug,?,amount_piasters,?,? ${fromCheckout}`)
      .bind(txId, provider, paidAt, operation, checkout.id, operation),
    env.DB.prepare(`UPDATE subscription_checkouts SET password_hash=NULL,checkout_url_enc=NULL
      WHERE id=? AND activation_id=?`).bind(checkout.id, operation),
  );
  const [result] = await env.DB.batch(statements);
  return result.meta.changes === 1;
}

async function applyPayment(env: LedgerEnv, local: Subscription, checkout: Checkout, tx: ProviderRecord, remote: ProviderRecord) {
  const id = providerId(tx.id), paidAt = providerTimestamp(tx.created_at);
  if (!id || !paidAt || !matchesSubscription(remote, checkout)) return;
  const initial = providerId(remote.initial_transaction) === id;
  if (!matchesPrice(tx, checkout, initial ? checkout.card_integration : checkout.recurring_integration)) return;
  if (tx.is_refunded === true || tx.is_voided === true) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE subscription_receipts SET reversed_at=COALESCE(reversed_at,unixepoch())
        WHERE transaction_id=? AND tenant_slug=? AND subscription_id=?`).bind(id, local.tenant_slug, local.provider_id),
      env.DB.prepare(`UPDATE tenant_subscriptions SET paid_until=MIN(paid_until,unixepoch()),renewal_failed=1
        WHERE tenant_slug=? AND provider_id=? AND paid_start=? AND EXISTS(
          SELECT 1 FROM subscription_receipts WHERE transaction_id=? AND subscription_id=? AND reversed_at IS NOT NULL)`)
        .bind(local.tenant_slug, local.provider_id, paidAt, id, local.provider_id),
    ]);
    return;
  }
  if (initial) return; // Late successful payments still belong in the receipt ledger.
  if (!paidTransaction(tx)) {
    if (tx.pending === false && tx.success === false) {
      await env.DB.prepare(`UPDATE tenant_subscriptions SET renewal_failed=1
        WHERE tenant_slug=? AND provider_id=? AND paid_start<?`).bind(local.tenant_slug, local.provider_id, paidAt).run();
    }
    return;
  }

  const operation = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO subscription_receipts
      (transaction_id,tenant_slug,subscription_id,amount_piasters,paid_at,applied_id)
      SELECT ?,tenant_slug,provider_id,?,?,? FROM tenant_subscriptions WHERE tenant_slug=? AND provider_id=?`)
      .bind(id, checkout.amount_piasters, paidAt, operation, local.tenant_slug, local.provider_id),
    env.DB.prepare(`UPDATE tenant_subscriptions SET paid_start=?,paid_until=?,renewal_failed=0
      WHERE tenant_slug=? AND provider_id=? AND paid_start<? AND EXISTS(
        SELECT 1 FROM subscription_receipts WHERE transaction_id=? AND applied_id=?)`)
      .bind(paidAt, paidAt + PERIOD_SECONDS, local.tenant_slug, local.provider_id, paidAt, id, operation),
  ]);
}

export async function reconcileSubscription(
  env: LedgerEnv, provider: Paymob, mode: PaymentMode, remote: ProviderRecord, notified?: ProviderRecord,
) {
  const id = providerId(remote.id), first = providerId(remote.initial_transaction);
  if (!id || !first) return false;
  let local = await env.DB.prepare('SELECT * FROM tenant_subscriptions WHERE provider_id=?').bind(id).first<Subscription>();
  if (!local) {
    const tx = providerId(notified?.id) === first ? notified! : await provider.transaction(first);
    const order = await initialCheckout(env, tx, mode);
    if (!order || !await activate(env, order, tx, remote)) return false;
    local = await subscriptionForTenant(env.DB, order.tenant_slug);
  }
  if (!local || local.provider_id !== id) return false;
  const order = await env.DB.prepare('SELECT * FROM subscription_checkouts WHERE id=? AND mode=?')
    .bind(local.checkout_id, mode).first<Checkout>();
  if (!order || !matchesSubscription(remote, order)) return false;

  const tx = notified ?? await provider.lastPayment(id);
  await applyPayment(env, local, order, tx, remote);
  await env.DB.prepare(`UPDATE tenant_subscriptions SET checked_at=unixepoch(),
    renewal=CASE WHEN ? THEN 'cancelled' ELSE renewal END WHERE tenant_slug=? AND provider_id=?`)
    .bind(renewalStopped(remote) ? 1 : 0, local.tenant_slug, id).run();
  return true;
}

export async function reconcileTransaction(env: LedgerEnv, provider: Paymob, mode: PaymentMode, tx: ProviderRecord) {
  const id = providerId(tx.id);
  if (!id || tx.pending === true) return false;
  const remote = await provider.subscriptionForTransaction(id);
  return remote ? reconcileSubscription(env, provider, mode, remote, tx) : false;
}

export async function reconcileCommerce(env: LedgerEnv) {
  const modes = ['sandbox', 'live'] as const;
  await Promise.all(modes.map(async mode => {
    const config = paymobConfig(env, mode);
    if (!config) return;
    const provider = new Paymob(config);
    const checkoutBatch = await env.DB.prepare(`SELECT * FROM subscription_checkouts WHERE mode=?
      AND state IN ('open','uncertain','creating') AND checked_at<unixepoch()-180
      ORDER BY checked_at LIMIT 5`).bind(mode).all<Checkout>();
    const subscriptionBatch = await env.DB.prepare(`SELECT s.* FROM tenant_subscriptions s
      JOIN subscription_checkouts c ON c.id=s.checkout_id WHERE c.mode=? AND s.checked_at<unixepoch()-180
      AND (s.renewal='cancel_pending' OR (s.renewal='auto' AND s.paid_until<unixepoch()+86400))
      ORDER BY s.checked_at LIMIT 5`).bind(mode).all<Subscription>();

    await Promise.all(checkoutBatch.results.map(async order => {
      await env.DB.prepare('UPDATE subscription_checkouts SET checked_at=unixepoch() WHERE id=?').bind(order.id).run();
      try {
        const tx = await provider.transactionForReference(order.id, order.order_id);
        if (tx && (await reconcileTransaction(env, provider, mode, tx) || tx.pending === true)) return;
        if (tx?.success !== false) return;
      } catch (error) {
        if (!(error instanceof PaymobError) || error.status !== 404) return;
      }
      if (order.expires_at + CHECKOUT_SECONDS < Date.now() / 1000) {
        await env.DB.prepare(`UPDATE subscription_checkouts SET state='expired',checkout_url_enc=NULL
          WHERE id=? AND state IN ('creating','open','uncertain')`).bind(order.id).run();
      }
    }));
    await Promise.all(subscriptionBatch.results.map(async local => {
      await env.DB.prepare('UPDATE tenant_subscriptions SET checked_at=unixepoch() WHERE tenant_slug=? AND provider_id=?')
        .bind(local.tenant_slug, local.provider_id).run();
      try {
        let remote = await provider.subscription(local.provider_id);
        if (local.renewal === 'cancel_pending' && !renewalStopped(remote)) {
          await provider.cancel(local.provider_id);
          remote = await provider.subscription(local.provider_id);
        }
        await reconcileSubscription(env, provider, mode, remote);
      } catch { console.warn('Mizan could not reconcile a subscription', { mode }); }
    }));
  }));
}
