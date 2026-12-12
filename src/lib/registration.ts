import { hashPassword } from './auth';
import { validAddress, type Mailer } from './mail/types';
import { InputError } from './request-validation';
import {
  accountJson, accountMailerConfigured, accountOrigin, consumeAccountRate, newPassword, normalizeEmail,
  type AccountEnv,
} from './subscriptions/accounts';
import { privateVoiceKey } from './voice-access';

const TOKEN_TTL = 1800;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/u;
const randomKey = () => crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');

function optionalText(value: unknown, maximum: number) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new InputError('راجع البيانات المدخلة. (Check the submitted details.)');
  const text = value.trim();
  if (text.length > maximum || /[\x00-\x1f\x7f]/u.test(text)) {
    throw new InputError('راجع البيانات المدخلة. (Check the submitted details.)');
  }
  return text || null;
}

async function registrationHash(env: AccountEnv, value: unknown) {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) {
    throw new InputError('الرابط غير صالح أو انتهت صلاحيته. (Invalid or expired link.)');
  }
  return privateVoiceKey(env.SESSION_SECRET, 'account-register:' + value);
}

/**
 * Start a free email registration. The response is always the same generic 202
 * so the endpoint cannot be used to discover whether an email already exists.
 */
export async function registerAccount(
  env: AccountEnv, request: Request, body: Record<string, unknown>, mailer: Mailer,
) {
  const origin = accountOrigin(env);
  if (!origin || !accountMailerConfigured(env)) {
    throw new InputError('التسجيل غير متاح حاليًا. (Registration is unavailable right now.)', 503);
  }
  const email = normalizeEmail(body.email);
  const password = newPassword(body.password);
  const displayName = optionalText(body.name, 100);
  const organization = optionalText(body.organization, 120);
  await consumeAccountRate(env, 'register', request.headers.get('CF-Connecting-IP') ?? 'unknown', email);

  if (await env.DB.prepare('SELECT id FROM portal_users WHERE email=?').bind(email).first()) {
    return accountJson({ accepted: true }, 202);
  }
  const pendingCheckout = await env.DB.prepare(`SELECT id FROM subscription_checkouts
    WHERE email=? AND state IN ('creating','open','uncertain') LIMIT 1`).bind(email).first();
  if (pendingCheckout) {
    await mailer.send({
      to: email,
      subject: 'عملية اشتراك قيد المعالجة في ميزان | Mizan subscription in progress',
      text: 'لديك عملية اشتراك قيد المعالجة بالفعل. أكملها من صفحة الاشتراك، أو استخدم «استعادة كلمة المرور» بعد تفعيل الحساب.\n\n' +
        'A subscription checkout is already in progress for this email. Complete it from the signup page, or use password reset once the account is active.',
    });
    return accountJson({ accepted: true }, 202);
  }

  const code = randomKey();
  const hash = await privateVoiceKey(env.SESSION_SECRET, 'account-register:' + code);
  await env.DB.prepare(`INSERT INTO account_registrations(token_hash,email,password_hash,display_name,organization,expires_at)
    VALUES (?,?,?,?,?,unixepoch()+?)
    ON CONFLICT(email) DO UPDATE SET token_hash=excluded.token_hash,password_hash=excluded.password_hash,
      display_name=excluded.display_name,organization=excluded.organization,expires_at=excluded.expires_at,consumed_at=NULL`)
    .bind(hash, email, await hashPassword(password), displayName, organization, TOKEN_TTL).run();
  const sent = await mailer.send({
    to: email,
    subject: 'أكّد بريدك في ميزان | Verify your Mizan email',
    text: 'أكّد بريدك لتفعيل حسابك في ميزان:\n' + origin + '/register#verify=' + code +
      '\n\nالرابط صالح لمدة 30 دقيقة ويُستخدم مرة واحدة.\n' +
      'Verify your email to activate your Mizan account. The link is valid for 30 minutes and can be used once.',
  });
  if (!sent.ok) {
    await env.DB.prepare('DELETE FROM account_registrations WHERE token_hash=?').bind(hash).run();
    console.warn('Mizan registration mail was unavailable', { code: sent.code });
  }
  return accountJson({ accepted: true }, 202);
}

/**
 * Verify the emailed link and create the account. A new tenant is created on a
 * self-serve plan with no subscription, API key, billing row or usage grant.
 */
export async function verifyRegistration(env: AccountEnv, body: Record<string, unknown>) {
  const hash = await registrationHash(env, body.code);
  const row = await env.DB.prepare(`SELECT email,password_hash,display_name,organization FROM account_registrations
    WHERE token_hash=? AND consumed_at IS NULL AND expires_at>unixepoch()`)
    .bind(hash).first<{ email: string; password_hash: string; display_name: string | null; organization: string | null }>();
  if (!row || !validAddress(row.email)) {
    throw new InputError('الرابط غير صالح أو انتهت صلاحيته. (Invalid or expired link.)');
  }
  const existing = await env.DB.prepare('SELECT id FROM portal_users WHERE email=?').bind(row.email).first<{ id: string }>();
  if (existing) {
    await env.DB.prepare('UPDATE account_registrations SET consumed_at=unixepoch() WHERE token_hash=? AND consumed_at IS NULL')
      .bind(hash).run();
    return accountJson({ verified: true, existing: true });
  }

  const slug = 'mizan-' + crypto.randomUUID().replaceAll('-', '').slice(0, 20);
  const organization = row.organization?.trim() || (row.display_name?.trim() ? 'منشأة ' + row.display_name.trim() : 'حساب ' + row.email);
  const [, userResult] = await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO tenants(id,slug,name,status,plan_tier,max_concurrent_sessions)
      VALUES (?,?,?,?,?,1)`).bind('c_' + slug, slug, organization, 'trial', 'self_serve'),
    env.DB.prepare(`INSERT OR IGNORE INTO portal_users(id,tenant_slug,email,password_hash,role)
      SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM tenants WHERE slug=?)
        AND NOT EXISTS(SELECT 1 FROM portal_users WHERE email=?)`)
      .bind(crypto.randomUUID(), slug, row.email, row.password_hash, 'clinic_admin', slug, row.email),
  ]);
  if (!userResult.meta.changes) {
    await env.DB.prepare('DELETE FROM tenants WHERE slug=? AND NOT EXISTS(SELECT 1 FROM portal_users WHERE tenant_slug=?)')
      .bind(slug, slug).run();
    await env.DB.prepare('UPDATE account_registrations SET consumed_at=unixepoch() WHERE token_hash=? AND consumed_at IS NULL')
      .bind(hash).run();
    return accountJson({ verified: true, existing: true });
  }
  await env.DB.prepare('UPDATE account_registrations SET consumed_at=unixepoch() WHERE token_hash=? AND consumed_at IS NULL')
    .bind(hash).run();
  return accountJson({ verified: true });
}

export function cleanRegistrations(db: D1Database) {
  return db.prepare(`DELETE FROM account_registrations
    WHERE expires_at<unixepoch() OR (consumed_at IS NOT NULL AND consumed_at<unixepoch()-86400)`).run();
}
