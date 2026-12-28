// ============================================================================
// XPay payments for manual monthly renewal.
// ============================================================================
// XPay does not currently offer recurring charges or saved cards, so every
// renewal is an invoice paid through XPay hosted checkout. Access is extended
// only after a signature-verified webhook, never from the return redirect.
// Card data never reaches this worker: the customer pays on XPay's page.
//
// Official reference: https://docs.xpay.app/en
import { decryptPII, encryptPII } from '../crypto';
import type { Mailer } from '../mail/types';
import { InputError } from '../request-validation';
import { accountJson, accountOrigin, type AccountEnv } from './accounts';
import { PERIOD_SECONDS } from './paymob';

export const XPAY_GRACE_SECONDS = 3 * 86400;
export const XPAY_PLAN_ID = 'mizan-business';
const CHECKOUT_SECONDS = 86400;
const MAX_WEBHOOK_BYTES = 64_000;
const SIGNATURE_TOLERANCE = 300;
const DEFAULT_BASE = 'https://api.xpay.app';

export interface XPayEnv extends AccountEnv {
  CONTACT_ENC_KEY: string;
  XPAY_SECRET_KEY?: string;
  XPAY_WEBHOOK_SECRET?: string;
  XPAY_BASE_URL?: string;
  MIZAN_PLAN_AMOUNT_PIASTERS?: string;
  MIZAN_PLAN_VOICE_MINUTES?: string;
  MIZAN_PLAN_MESSAGES?: string;
  MIZAN_PLAN_CONCURRENT_CALLS?: string;
}

export interface XPayPlan {
  id: string;
  title: string;
  amount: number;
  minutes: number;
  messages: number;
  concurrency: number;
  days: number;
}

interface XPayConfig {
  secretKey: string;
  webhookSecret: string;
  base: string;
  mode: 'sandbox' | 'live';
}

interface XPayInvoice {
  id: string;
  tenant_slug: string;
  plan_id: string;
  amount_piasters: number;
  currency: string;
  voice_seconds: number;
  messages: number;
  concurrency: number;
  period_start: number;
  period_end: number;
  status: 'pending' | 'paid' | 'failed' | 'expired';
  checkout_session_id: string | null;
  checkout_url_enc: string | null;
  payment_intent_id: string | null;
  paid_at: number | null;
  created_at: number;
  expires_at: number;
}

interface XPaySubscription {
  tenant_slug: string;
  provider_id: string;
  checkout_id: string;
  paid_start: number;
  paid_until: number;
  renewal: string;
}

const envInteger = (value: string | undefined, max: number) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= max ? number : null;
};

/** The same server-side plan catalog the paid signup uses. */
export function xpayPlan(env: XPayEnv): XPayPlan | null {
  const amount = envInteger(env.MIZAN_PLAN_AMOUNT_PIASTERS, 10_000_000);
  const minutes = envInteger(env.MIZAN_PLAN_VOICE_MINUTES, 100_000);
  const messages = envInteger(env.MIZAN_PLAN_MESSAGES, 100_000);
  const concurrency = envInteger(env.MIZAN_PLAN_CONCURRENT_CALLS, 20);
  if (!amount || !minutes || !messages || !concurrency) return null;
  return { id: XPAY_PLAN_ID, title: 'ميزان للأعمال', amount, minutes, messages, concurrency, days: 30 };
}

export function xpayConfig(env: XPayEnv): XPayConfig | null {
  const secretKey = env.XPAY_SECRET_KEY?.trim();
  const webhookSecret = env.XPAY_WEBHOOK_SECRET?.trim();
  if (!secretKey?.startsWith('sk_') || !webhookSecret?.startsWith('whsec_')) return null;
  const base = (env.XPAY_BASE_URL?.trim() || DEFAULT_BASE).replace(/\/+$/u, '');
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  } catch { return null; }
  return { secretKey, webhookSecret, base, mode: secretKey.startsWith('sk_test_') ? 'sandbox' : 'live' };
}

// ----------------------------------------------------------------------------
// Webhook signatures: XPay-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">
// Constant-time comparison, five-minute replay window.
// ----------------------------------------------------------------------------

export async function verifyXPaySignature(
  rawBody: string, header: string | null | undefined, secret: string,
  now = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header) return false;
  let timestamp = '', signature = '';
  for (const part of header.split(',')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim(), value = part.slice(index + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') signature = value;
  }
  if (!/^\d{1,12}$/u.test(timestamp) || !/^[a-f0-9]{64}$/iu.test(signature)) return false;
  if (Math.abs(now - Number(timestamp)) > SIGNATURE_TOLERANCE) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key,
    new TextEncoder().encode(timestamp + '.' + rawBody)));
  const provided = signature.toLowerCase().match(/../gu)!.map(pair => parseInt(pair, 16));
  let difference = 0;
  for (let index = 0; index < digest.length; index += 1) difference |= digest[index] ^ provided[index];
  return difference === 0;
}

// ----------------------------------------------------------------------------
// Hosted checkout client
// ----------------------------------------------------------------------------

export class XPayError extends Error {
  constructor(readonly status: number) { super('XPay request failed'); }
}

export class XPay {
  constructor(readonly config: XPayConfig, private readonly fetcher: typeof fetch = fetch) {}

  async createCheckoutSession(order: {
    invoiceId: string; amount: number; title: string; origin: string;
    metadata: Record<string, string>;
  }) {
    const response = await this.fetcher(this.config.base + '/checkout/sessions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: 'Bearer ' + this.config.secretKey,
        'Content-Type': 'application/json',
        'Idempotency-Key': order.invoiceId,
      },
      body: JSON.stringify({
        afterCompletion: { type: 'redirect', redirect: { url: order.origin + '/client' } },
        lineItems: [{
          priceData: { currency: 'EGP', unitAmount: order.amount, productData: { name: order.title } },
          quantity: 1,
        }],
        metadata: order.metadata,
      }),
    });
    if (!response.ok) throw new XPayError(response.status);
    const session = await response.json() as Record<string, unknown>;
    const id = typeof session.id === 'string' && /^cs_[A-Za-z0-9_]{3,120}$/u.test(session.id) ? session.id : null;
    let url: string | null = null;
    try {
      const parsed = new URL(String(session.url));
      if (parsed.protocol === 'https:' && parsed.hostname === 'checkout.xpay.app') url = parsed.href;
    } catch { /* invalid URL */ }
    if (!id || !url) throw new XPayError(502);
    return { id, url };
  }
}

// ----------------------------------------------------------------------------
// Invoices
// ----------------------------------------------------------------------------

async function markExpired(db: D1Database, tenant: string) {
  await db.prepare(`UPDATE xpay_invoices SET status='expired'
    WHERE tenant_slug=? AND status='pending' AND expires_at<=unixepoch()`).bind(tenant).run();
}

export async function createXPayInvoice(env: XPayEnv, tenant: string, now = Math.floor(Date.now() / 1000)) {
  const config = xpayConfig(env), plan = xpayPlan(env), origin = accountOrigin(env);
  if (!config || !plan || !origin) {
    throw new InputError('الدفع عبر XPay غير متاح حاليًا. (XPay payments are not configured.)', 503);
  }
  const subscription = await env.DB.prepare('SELECT * FROM tenant_subscriptions WHERE tenant_slug=?')
    .bind(tenant).first<XPaySubscription>();
  const ours = subscription?.provider_id.startsWith('xpay:') ?? false;
  if (subscription && !ours && !(subscription.renewal === 'cancelled' && subscription.paid_until <= now)) {
    throw new InputError('الاشتراك الحالي يتجدد تلقائيًا. أوقف التجديد أولًا قبل الدفع عبر XPay.', 409);
  }

  await markExpired(env.DB, tenant);
  const periodStart = subscription ? Math.max(subscription.paid_until, now - XPAY_GRACE_SECONDS) : now;
  const periodEnd = periodStart + PERIOD_SECONDS;
  const pending = await env.DB.prepare(`SELECT * FROM xpay_invoices
    WHERE tenant_slug=? AND period_start=? AND status='pending' AND expires_at>unixepoch()
    ORDER BY created_at DESC LIMIT 1`).bind(tenant, periodStart).first<XPayInvoice>();
  if (pending?.checkout_url_enc) {
    return { url: await decryptPII(pending.checkout_url_enc, env), invoice: pending };
  }

  const id = 'xpi_' + crypto.randomUUID();
  const session = await new XPay(config).createCheckoutSession({
    invoiceId: id, amount: plan.amount, title: plan.title, origin,
    metadata: { invoice_id: id, tenant_slug: tenant, plan_id: plan.id },
  });
  const encrypted = await encryptPII(session.url, env);
  await env.DB.prepare(`INSERT INTO xpay_invoices
    (id,tenant_slug,plan_id,amount_piasters,currency,voice_seconds,messages,concurrency,
      period_start,period_end,status,checkout_session_id,checkout_url_enc,expires_at)
    VALUES (?,?,?,?,'EGP',?,?,?,?,?,'pending',?,?,?)`)
    .bind(id, tenant, plan.id, plan.amount, plan.minutes * 60, plan.messages, plan.concurrency,
      periodStart, periodEnd, session.id, encrypted, now + CHECKOUT_SECONDS).run();
  const invoice = await env.DB.prepare('SELECT * FROM xpay_invoices WHERE id=?').bind(id).first<XPayInvoice>();
  return { url: session.url, invoice: invoice! };
}

// ----------------------------------------------------------------------------
// Webhook fulfillment (idempotent by event.id)
// ----------------------------------------------------------------------------

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;

async function applyXPayPayment(
  env: XPayEnv, invoice: XPayInvoice, eventId: string, paidAt: number,
  paymentIntent: string, mode: 'sandbox' | 'live',
) {
  const tenant = invoice.tenant_slug;
  const provider = 'xpay:' + tenant;
  const checkoutId = 'xpay_' + tenant;
  const marker = `EXISTS(SELECT 1 FROM xpay_events WHERE event_id=? AND received_at=?)`;
  const operation = crypto.randomUUID();
  const results = await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO xpay_events(event_id,type,received_at) VALUES (?,?,?)')
      .bind(eventId, 'payment', paidAt),
    env.DB.prepare(`UPDATE xpay_invoices SET status='paid',paid_at=?,payment_intent_id=?
      WHERE id=? AND status='pending' AND ${marker}`)
      .bind(paidAt, paymentIntent, invoice.id, eventId, paidAt),
    env.DB.prepare(`INSERT INTO subscription_checkouts
      (id,email,tenant_slug,organization,password_hash,mode,plan_id,card_integration,recurring_integration,
        amount_piasters,voice_seconds,messages,concurrency,terms_version,state,activation_id,created_at,expires_at)
      SELECT ?,COALESCE((SELECT email FROM portal_users WHERE tenant_slug=x.tenant_slug LIMIT 1),'billing@mizan.invalid'),
        x.tenant_slug,COALESCE((SELECT name FROM tenants WHERE slug=x.tenant_slug),'Mizan'),NULL,?,
        'xpay_manual','xpay','xpay',x.amount_piasters,x.voice_seconds,x.messages,x.concurrency,
        'xpay-manual-2026','paid',?,unixepoch(),unixepoch()
      FROM xpay_invoices x WHERE x.id=? AND x.status='paid' AND x.paid_at=? AND ${marker}
      ON CONFLICT(id) DO UPDATE SET amount_piasters=excluded.amount_piasters,
        voice_seconds=excluded.voice_seconds,messages=excluded.messages,concurrency=excluded.concurrency`)
      .bind(checkoutId, mode, operation, invoice.id, paidAt, eventId, paidAt),
    env.DB.prepare(`INSERT INTO tenant_subscriptions(tenant_slug,checkout_id,provider_id,paid_start,paid_until,renewal)
      SELECT x.tenant_slug,?,?,x.period_start,x.period_end,'cancelled'
      FROM xpay_invoices x WHERE x.id=? AND x.status='paid' AND x.paid_at=? AND ${marker}
      ON CONFLICT(tenant_slug) DO UPDATE SET checkout_id=excluded.checkout_id,provider_id=excluded.provider_id,
        paid_start=excluded.paid_start,paid_until=excluded.paid_until,renewal='cancelled',renewal_failed=0,checked_at=0
      WHERE tenant_subscriptions.provider_id LIKE 'xpay:%'
        OR (tenant_subscriptions.renewal='cancelled' AND tenant_subscriptions.paid_until<=unixepoch())`)
      .bind(checkoutId, provider, invoice.id, paidAt, eventId, paidAt),
    env.DB.prepare(`INSERT OR IGNORE INTO subscription_receipts
      (transaction_id,tenant_slug,subscription_id,amount_piasters,paid_at,applied_id)
      SELECT ?,x.tenant_slug,?,x.amount_piasters,x.paid_at,?
      FROM xpay_invoices x WHERE x.id=? AND x.status='paid' AND x.paid_at=? AND ${marker}`)
      .bind(paymentIntent, provider, operation, invoice.id, paidAt, eventId, paidAt),
    env.DB.prepare(`INSERT INTO tenant_billing(tenant_slug,monthly_seconds,max_call_seconds)
      SELECT tenant_slug,voice_seconds,MIN(voice_seconds,300) FROM xpay_invoices
      WHERE id=? AND status='paid' AND paid_at=? AND ${marker}
      ON CONFLICT(tenant_slug) DO UPDATE SET monthly_seconds=excluded.monthly_seconds,
        max_call_seconds=excluded.max_call_seconds`)
      .bind(invoice.id, paidAt, eventId, paidAt),
    env.DB.prepare(`UPDATE tenants SET max_concurrent_sessions=(
        SELECT concurrency FROM xpay_invoices WHERE id=? AND status='paid' AND paid_at=? AND ${marker})
      WHERE slug=(SELECT tenant_slug FROM xpay_invoices WHERE id=?)`)
      .bind(invoice.id, paidAt, eventId, paidAt, invoice.id),
  ]);
  return results[1].meta.changes === 1;
}

export async function xpayWebhook(request: Request, env: XPayEnv): Promise<Response> {
  const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const config = xpayConfig(env);
  if (!config) return json({ error: 'Payment notifications unavailable' }, 503);
  const raw = await request.text();
  if (raw.length > MAX_WEBHOOK_BYTES) return json({ error: 'Payload too large' }, 413);
  if (!await verifyXPaySignature(raw, request.headers.get('XPay-Signature'), config.webhookSecret)) {
    return json({ error: 'Invalid signature' }, 400);
  }
  let event: { id?: unknown; type?: unknown; data?: { object?: Record<string, unknown> } };
  try { event = JSON.parse(raw); } catch { return json({ error: 'Invalid payload' }, 400); }
  const eventId = text(event.id, 200), type = text(event.type, 80);
  if (!eventId || !type) return json({ error: 'Invalid event' }, 400);

  try {
    const object = event.data?.object;
    const sessionId = text(object?.id, 200);
    if (type === 'checkout.session.expired' && sessionId) {
      const inserted = await env.DB.prepare('INSERT OR IGNORE INTO xpay_events(event_id,type) VALUES (?,?)')
        .bind(eventId, type).run();
      if (inserted.meta.changes) {
        await env.DB.prepare(`UPDATE xpay_invoices SET status='expired'
          WHERE checkout_session_id=? AND status='pending'`).bind(sessionId).run();
      }
      return json({ received: true });
    }
    if (type !== 'checkout.session.completed' && type !== 'checkout.session.async_payment_succeeded') {
      return json({ received: true });
    }
    if (!object || !sessionId || object.paymentStatus !== 'paid' || object.currency !== 'EGP') {
      return json({ received: true });
    }
    const metadata = object.metadata as Record<string, unknown> | undefined;
    const invoiceId = text(metadata?.invoice_id, 100);
    const amount = Number(object.amountTotal);
    if (!invoiceId || !Number.isSafeInteger(amount) || amount <= 0) return json({ received: true });
    const invoice = await env.DB.prepare('SELECT * FROM xpay_invoices WHERE id=? AND checkout_session_id=?')
      .bind(invoiceId, sessionId).first<XPayInvoice>();
    if (!invoice || invoice.status !== 'pending' || invoice.amount_piasters !== amount) {
      return json({ received: true });
    }
    const paymentIntent = text((object.paymentIntent as Record<string, unknown> | undefined)?.id, 200) ?? sessionId;
    await applyXPayPayment(env, invoice, eventId, Math.floor(Date.now() / 1000), paymentIntent, config.mode);
    return json({ received: true });
  } catch {
    return json({ error: 'Payment status temporarily unavailable' }, 503);
  }
}

// ----------------------------------------------------------------------------
// Portal API (authenticated by the caller)
// ----------------------------------------------------------------------------

export async function xpayPortalApi(
  request: Request, env: XPayEnv, url: URL, tenant: string,
): Promise<Response | null> {
  if (url.pathname !== '/api/client/subscription/xpay' && !url.pathname.startsWith('/api/client/subscription/xpay/')) {
    return null;
  }
  if (url.origin !== accountOrigin(env)) {
    throw new InputError('خدمة الحساب غير متاحة على هذا الرابط. (Account service unavailable on this origin.)', 503);
  }
  const subscription = await env.DB.prepare('SELECT * FROM tenant_subscriptions WHERE tenant_slug=?')
    .bind(tenant).first<XPaySubscription>();
  const ours = subscription?.provider_id.startsWith('xpay:') ? subscription : null;
  if (url.pathname === '/api/client/subscription/xpay' && request.method === 'GET') {
    const invoices = await env.DB.prepare(`SELECT id,period_start,period_end,amount_piasters,status,
      created_at,expires_at,paid_at FROM xpay_invoices WHERE tenant_slug=? ORDER BY created_at DESC LIMIT 12`)
      .bind(tenant).all();
    const plan = xpayPlan(env);
    return accountJson({
      available: !!(xpayConfig(env) && plan),
      plan: plan && { price: plan.amount, days: plan.days },
      paidUntil: ours?.paid_until ?? null,
      graceUntil: ours ? ours.paid_until + XPAY_GRACE_SECONDS : null,
      invoices: invoices.results,
    });
  }
  if (url.pathname === '/api/client/subscription/xpay/checkout' && request.method === 'POST') {
    const { url: checkoutUrl } = await createXPayInvoice(env, tenant);
    return accountJson({ checkoutUrl });
  }
  throw new InputError('المسار غير متاح.', 404);
}

// ----------------------------------------------------------------------------
// Renewal reminders (scheduled)
// ----------------------------------------------------------------------------

export async function runXPayRenewals(env: XPayEnv, mailer: Mailer, now = Math.floor(Date.now() / 1000)) {
  const config = xpayConfig(env), plan = xpayPlan(env), origin = accountOrigin(env);
  if (!config || !plan || !origin) return;
  await env.DB.prepare('DELETE FROM xpay_events WHERE received_at<unixepoch()-2592000').run();
  const due = await env.DB.prepare(`SELECT s.tenant_slug,s.paid_until FROM tenant_subscriptions s
    WHERE s.provider_id LIKE 'xpay:%' AND s.paid_until BETWEEN ?-? AND ?+?
      AND NOT EXISTS(SELECT 1 FROM xpay_invoices i
        WHERE i.tenant_slug=s.tenant_slug AND i.created_at>?-21600)
    ORDER BY s.paid_until LIMIT 10`)
    .bind(now, XPAY_GRACE_SECONDS, now, 7 * 86400, now).all<{ tenant_slug: string; paid_until: number }>();
  for (const row of due.results) {
    try {
      const { url, invoice } = await createXPayInvoice(env, row.tenant_slug, now);
      const sent = await mailer.send({
        to: await env.DB.prepare('SELECT email FROM portal_users WHERE tenant_slug=? LIMIT 1')
          .bind(row.tenant_slug).first<{ email: string }>().then(user => user?.email ?? ''),
        subject: 'تجديد اشتراك ميزان',
        text: `ينتهي اشتراك مساحة عملك في ${new Date(row.paid_until * 1000).toISOString().slice(0, 10)}.\n` +
          `مبلغ التجديد: ${(invoice.amount_piasters / 100).toFixed(2)} ج.م لكل 30 يومًا.\n` +
          `جدد الآن: ${url}\nالرابط صالح لمدة 24 ساعة.`,
      });
      if (!sent.ok) console.warn('Mizan XPay renewal mail was unavailable', { code: sent.code });
    } catch {
      console.warn('Mizan XPay renewal could not be prepared');
    }
  }
}
