import { hashPassword, type SessionUser } from '../auth';
import { decryptPII, encryptPII } from '../crypto';
import type { Mailer } from '../mail/types';
import { registerAccount, verifyRegistration } from '../registration';
import { InputError } from '../request-validation';
import {
  accountJson, accountMailerConfigured, accountOrigin, enrollmentEmail, newPassword, normalizeEmail,
  resetAccountPassword, sendAccountLink, verifySignup,
} from './accounts';
import {
  checkoutByEmail, reconcileSubscription, reconcileTransaction, renewalStopped, subscriptionForTenant,
  type Checkout, type LedgerEnv,
} from './ledger';
import { CHECKOUT_SECONDS, Paymob, PaymobError, paymobConfig, paymobNotification, type PaymentMode } from './paymob';
import { xpayPortalApi, type XPayEnv } from './xpay';

export interface CommerceEnv extends LedgerEnv, XPayEnv {
  MIZAN_SIGNUP_MODE?: string;
  MIZAN_SIGNUP_TEST_EMAIL?: string;
}

const TERMS_VERSION = '2026-12-self-service';
const envInteger = (value: string | undefined, max: number) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= max ? number : null;
};

function signupOffer(env: CommerceEnv, origin: string) {
  const mode = env.MIZAN_SIGNUP_MODE;
  if (mode !== 'sandbox' && mode !== 'live') return null;
  const account = accountOrigin(env);
  if (!account || origin !== account || (mode === 'live' && !account.startsWith('https:')) || !accountMailerConfigured(env)) return null;
  if (mode === 'sandbox' && !env.MIZAN_SIGNUP_TEST_EMAIL?.trim()) return null;
  const config = paymobConfig(env, mode);
  const price = envInteger(env.MIZAN_PLAN_AMOUNT_PIASTERS, 10_000_000);
  const minutes = envInteger(env.MIZAN_PLAN_VOICE_MINUTES, 100_000);
  const messages = envInteger(env.MIZAN_PLAN_MESSAGES, 100_000);
  const concurrency = envInteger(env.MIZAN_PLAN_CONCURRENT_CALLS, 20);
  if (!config || !price || !minutes || !messages || !concurrency) return null;
  return { config, mode, account, plan: { title: 'ميزان للأعمال', price, minutes, messages, concurrency, currency: 'EGP', days: 30,
    termsVersion: TERMS_VERSION } } as const;
}
type Offer = NonNullable<ReturnType<typeof signupOffer>>;

function allowedEmail(env: CommerceEnv, offer: Offer, email: string) {
  return offer.mode === 'live' || email === env.MIZAN_SIGNUP_TEST_EMAIL?.trim().toLowerCase();
}

export function publicAccountConfig(env: CommerceEnv, origin: string) {
  const offer = signupOffer(env, origin);
  return accountJson({
    plan: offer?.plan ?? null,
    mode: offer?.mode ?? 'closed',
    resetAvailable: accountOrigin(env) === origin && accountMailerConfigured(env),
  });
}

function getText(input: unknown, maximum = 120) {
  const value = typeof input === 'string' ? input.trim() : '';
  if (value.length < 2 || value.length > maximum || /[\x00-\x1f\x7f]/u.test(value)) throw new InputError('راجع بيانات الاشتراك.');
  return value;
}

function workspaceName(input: unknown, ownerName: string) {
  if (input === undefined || input === null || input === '') return `مساحة عمل ${ownerName}`;
  if (typeof input !== 'string') throw new InputError('راجع بيانات الاشتراك.');
  const value = input.trim();
  if (value.length === 1 || value.length > 120 || /[\x00-\x1f\x7f]/u.test(value)) throw new InputError('راجع بيانات الاشتراك.');
  return value || `مساحة عمل ${ownerName}`;
}

function checkoutState(order: Checkout | null) {
  if (!order) return 'ready';
  if (order.state === 'uncertain' || order.state === 'creating') return 'checking';
  if (order.state === 'open' && order.expires_at <= Date.now() / 1000) return 'checking';
  return order.state;
}

async function checkoutResponse(env: CommerceEnv, order: Checkout | null, exposeLink = true) {
  const state = checkoutState(order);
  const url = exposeLink && state === 'open' && order?.checkout_url_enc
    ? await decryptPII(order.checkout_url_enc, env) : null;
  return accountJson({ state, checkoutUrl: url }, state === 'checking' ? 202 : 200);
}

async function beginCheckout(
  env: CommerceEnv, offer: Offer, email: string, body: Record<string, unknown>, existingTenant?: string,
) {
  if (!allowedEmail(env, offer, email)) throw new InputError('الاشتراك غير متاح لهذا الحساب.', 403);
  if (body.consent !== true || body.termsVersion !== TERMS_VERSION || body.price !== offer.plan.price) {
    throw new InputError('راجع السعر ودورة التجديد وشروط الاشتراك قبل المتابعة.', 409);
  }

  const pending = await checkoutByEmail(env.DB, email);
  const state = checkoutState(pending);
  if (state === 'open' || state === 'checking') {
    if (pending?.mode !== offer.mode || (existingTenant && pending.tenant_slug !== existingTenant)) {
      throw new InputError('يوجد طلب دفع سابق قيد المراجعة.', 409);
    }
    return checkoutResponse(env, pending);
  }

  const name = getText(body.name, 100);
  const phone = typeof body.phone === 'string' ? body.phone.trim().replace(/[ ()-]/gu, '') : '';
  if (!/^\+[1-9]\d{7,14}$/u.test(phone)) throw new InputError('اكتب رقم الموبايل بصيغة دولية مثل ‎+20.');
  const organization = existingTenant ? '' : workspaceName(body.organization, name);
  const password = existingTenant ? null : await hashPassword(newPassword(body.password));
  if (!existingTenant && await env.DB.prepare('SELECT 1 FROM portal_users WHERE email=?').bind(email).first()) {
    throw new InputError('سجّل الدخول إلى حسابك لتتابع.', 409);
  }
  const provider = new Paymob(offer.config);
  try {
    if (!await provider.checkPlan(offer.plan.price)) throw new PaymobError(422);
  } catch {
    throw new InputError('تعذّر التحقق من باقة الدفع. جرّب بعد قليل أو اطلب المساعدة.', 503);
  }
  const id = 'mz_' + crypto.randomUUID();
  const tenant = existingTenant ?? ('mizan-' + crypto.randomUUID().replaceAll('-', '').slice(0, 20));
  const created = await env.DB.prepare(`INSERT OR IGNORE INTO subscription_checkouts
    (id,email,tenant_slug,organization,password_hash,mode,plan_id,card_integration,recurring_integration,
      amount_piasters,voice_seconds,messages,concurrency,state,terms_version,expires_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,'creating',?,unixepoch()+?
    WHERE (? IS NOT NULL AND EXISTS(SELECT 1 FROM tenant_subscriptions WHERE tenant_slug=? AND renewal='cancelled' AND paid_until<=unixepoch()))
       OR (? IS NULL AND NOT EXISTS(SELECT 1 FROM portal_users WHERE email=?))`)
    .bind(id, email, tenant, organization, password, offer.mode, offer.config.plan, offer.config.card, offer.config.recurring,
      offer.plan.price, offer.plan.minutes * 60, offer.plan.messages, offer.plan.concurrency, TERMS_VERSION,
      CHECKOUT_SECONDS, existingTenant ?? null, tenant, existingTenant ?? null, email).run();
  if (!created.meta.changes) return checkoutResponse(env, await checkoutByEmail(env.DB, email));
  try {
    const checkout = await provider.openCheckout({
      id, amount: offer.plan.price, title: offer.plan.title, email, name, phone, origin: offer.account, mode: offer.mode,
    });
    await env.DB.prepare(`UPDATE subscription_checkouts SET state='open',order_id=?,checkout_url_enc=?
      WHERE id=? AND state='creating'`).bind(checkout.orderId, await encryptPII(checkout.url, env), id).run();
  } catch (error) {
    const rejected = error instanceof PaymobError && [400, 401, 403, 404, 422].includes(error.status);
    await env.DB.prepare(`UPDATE subscription_checkouts SET state=?,password_hash=CASE WHEN ? THEN NULL ELSE password_hash END
      WHERE id=? AND state='creating'`).bind(rejected ? 'rejected' : 'uncertain', rejected ? 1 : 0, id).run();
  }
  return checkoutResponse(env, await checkoutByEmail(env.DB, email));
}

export async function publicAccountApi(request: Request, env: CommerceEnv, url: URL, mailer: () => Mailer) {
  const path = url.pathname;
  if (path === '/api/public/plans' && request.method === 'GET') return publicAccountConfig(env, url.origin);
  if (path === '/api/public/signup/status' && request.method === 'GET') {
    if (!accountOrigin(env)) throw new InputError('التسجيل غير متاح حاليًا.', 503);
    const email = await enrollmentEmail(env, request);
    return checkoutResponse(env, await checkoutByEmail(env.DB, email), !!signupOffer(env, url.origin));
  }
  if (path === '/api/public/register' || path === '/api/public/register/verify') {
    if (request.method !== 'POST') throw new InputError('طريقة الطلب غير مدعومة. (Method not allowed.)', 405);
    if (accountOrigin(env) !== url.origin) throw new InputError('خدمة الحساب غير متاحة على هذا الرابط. (Account service unavailable on this origin.)', 503);
    const body = await request.json<Record<string, unknown>>();
    return path.endsWith('/verify') ? verifyRegistration(env, body) : registerAccount(env, request, body, mailer());
  }
  if (!path.startsWith('/api/public/signup') && !path.startsWith('/api/public/password-reset')) return null;
  if (request.method !== 'POST') throw new InputError('طريقة الطلب غير مدعومة.', 405);
  if (accountOrigin(env) !== url.origin) throw new InputError('خدمة الحساب غير متاحة على هذا الرابط.', 503);
  const body = await request.json<Record<string, unknown>>();
  if (path === '/api/public/password-reset') return sendAccountLink(env, request, body, 'reset', mailer());
  if (path === '/api/public/password-reset/complete') return resetAccountPassword(env, body);
  if (path === '/api/public/signup/verify') return verifySignup(env, body);
  const offer = signupOffer(env, url.origin);
  if (!offer) throw new InputError('الاشتراك الذاتي غير متاح حاليًا.', 503);
  if (path === '/api/public/signup') {
    if (!allowedEmail(env, offer, normalizeEmail(body.email))) return accountJson({ accepted: true }, 202);
    return sendAccountLink(env, request, body, 'signup', mailer());
  }
  if (path === '/api/public/signup/checkout') return beginCheckout(env, offer, await enrollmentEmail(env, request), body);
  return null;
}

async function billingMember(env: CommerceEnv, user: SessionUser) {
  const member = await env.DB.prepare(`SELECT u.email,u.role,t.status FROM portal_users u
    JOIN tenants t ON t.slug=u.tenant_slug WHERE u.id=? AND u.tenant_slug=?`)
    .bind(user.id, user.tenantSlug).first<{ email: string; role: string; status: string }>();
  if (!member || !['clinic_admin', 'super_admin'].includes(member.role) || member.status === 'suspended') {
    throw new InputError('إدارة الاشتراك متاحة لمدير مساحة العمل.', 403);
  }
  return member;
}

export async function subscriptionApi(request: Request, env: CommerceEnv, url: URL, user: SessionUser) {
  const tenant = user.tenantSlug;
  if (!accountOrigin(env)) {
    if (request.method === 'GET' && url.pathname === '/api/client/subscription') return accountJson({ subscription: null });
    throw new InputError('خدمة الاشتراكات غير متاحة.', 503);
  }
  const member = await billingMember(env, user);
  const xpayResponse = await xpayPortalApi(request, env, url, tenant);
  if (xpayResponse) return xpayResponse;
  const subscription = await subscriptionForTenant(env.DB, tenant);
  const now = Math.floor(Date.now() / 1000);
  if (url.pathname === '/api/client/subscription' && request.method === 'GET') {
    if (!subscription) return accountJson({ subscription: null });
    const [results, receipts] = await env.DB.batch<Record<string, string | number | null>>([
      env.DB.prepare(`SELECT c.amount_piasters,c.voice_seconds,c.messages,
        COALESCE((SELECT SUM(COALESCE(used_seconds,reserved_seconds)) FROM usage_reservations
          WHERE tenant_slug=? AND period=? AND (started_at IS NOT NULL OR expires_at>unixepoch())),0) AS seconds_used,
        (SELECT COUNT(*) FROM customer_messages WHERE tenant_slug=? AND period_start=?) AS messages_used
        FROM subscription_checkouts c WHERE c.id=?`)
        .bind(tenant, 'paid:' + subscription.paid_start, tenant, subscription.paid_start, subscription.checkout_id),
      env.DB.prepare(`SELECT transaction_id,amount_piasters,paid_at,reversed_at FROM subscription_receipts
        WHERE tenant_slug=? ORDER BY paid_at DESC LIMIT 24`).bind(tenant),
    ]);
    const latest = await checkoutByEmail(env.DB, member.email);
    return accountJson({ subscription: {
      active: subscription.paid_until > now, paidUntil: subscription.paid_until, paidStart: subscription.paid_start,
      renewal: subscription.renewal, renewalFailed: !!subscription.renewal_failed, ...results.results[0],
    }, receipts: receipts.results, checkout: latest?.tenant_slug === tenant ? checkoutState(latest) : null,
    offer: signupOffer(env, url.origin)?.plan ?? null });
  }
  if (!subscription) throw new InputError('لا يوجد اشتراك ذاتي لمساحة العمل دي.', 404);
  if (request.method !== 'POST') throw new InputError('طريقة الطلب غير مدعومة.', 405);
  if (url.pathname === '/api/client/subscription/checkout') {
    if (subscription.paid_until > now || subscription.renewal !== 'cancelled') {
      throw new InputError('أوقف التجديد الحالي وانتظر نهاية الفترة المدفوعة قبل بدء اشتراك جديد.', 409);
    }
    const offer = signupOffer(env, url.origin);
    if (!offer) throw new InputError('الاشتراك الذاتي غير متاح حاليًا.', 503);
    const order = await env.DB.prepare('SELECT mode FROM subscription_checkouts WHERE id=?').bind(subscription.checkout_id)
      .first<{ mode: PaymentMode }>();
    if (order?.mode !== offer.mode) throw new InputError('لا يمكن تجديد هذا الاشتراك من وضع الدفع الحالي.', 409);
    return beginCheckout(env, offer, member.email, await request.json<Record<string, unknown>>(), tenant);
  }

  if (url.pathname !== '/api/client/subscription/cancel') throw new InputError('المسار غير متاح.', 404);
  if (subscription.renewal === 'cancelled') return accountJson({ renewal: 'cancelled', paidUntil: subscription.paid_until });
  const order = await env.DB.prepare('SELECT mode FROM subscription_checkouts WHERE id=?').bind(subscription.checkout_id)
    .first<{ mode: PaymentMode }>();
  const config = order && paymobConfig(env, order.mode);
  if (!config) throw new InputError('بوابة الدفع غير متاحة حاليًا. اطلب مساعدة الدعم.', 503);
  const claim = await env.DB.prepare(`UPDATE tenant_subscriptions SET renewal='cancel_pending',checked_at=unixepoch()
    WHERE tenant_slug=? AND provider_id=? AND renewal='auto'`).bind(tenant, subscription.provider_id).run();
  if (claim.meta.changes === 1) {
    try {
      const response = await new Paymob(config).cancel(subscription.provider_id);
      if (renewalStopped(response)) {
        await env.DB.prepare(`UPDATE tenant_subscriptions SET renewal='cancelled' WHERE tenant_slug=? AND provider_id=?`)
          .bind(tenant, subscription.provider_id).run();
        return accountJson({ renewal: 'cancelled', paidUntil: subscription.paid_until });
      }
    } catch { console.warn('Mizan renewal cancellation awaits reconciliation'); }
  }
  return accountJson({ renewal: 'cancel_pending', paidUntil: subscription.paid_until }, 202);
}

export async function paymobWebhook(request: Request, env: CommerceEnv, mode: PaymentMode, kind: string) {
  if (request.method !== 'POST') return accountJson({ error: 'Method not allowed' }, 405);
  const config = paymobConfig(env, mode);
  if (!config) return accountJson({ error: 'Payment notifications unavailable' }, 503);
  try {
    const id = await paymobNotification(request, kind, config.hmac);
    if (!id) return accountJson({ received: true });
    const provider = new Paymob(config);
    if (kind === 'transaction') await reconcileTransaction(env, provider, mode, await provider.transaction(id));
    else await reconcileSubscription(env, provider, mode, await provider.subscription(id));
    return accountJson({ received: true });
  } catch (error) {
    if (error instanceof InputError || error instanceof SyntaxError) {
      return accountJson({ error: 'Invalid payment notification' }, error instanceof InputError ? error.status : 400);
    }
    console.warn('Mizan payment notification awaits reconciliation', { mode, kind });
    return accountJson({ error: 'Payment status temporarily unavailable' }, 503);
  }
}
