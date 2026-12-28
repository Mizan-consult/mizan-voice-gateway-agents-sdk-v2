import type { SessionUser } from '../auth';
import { decryptPII, encryptPII } from '../crypto';
import { InputError, readJsonBody } from '../request-validation';
import { accountJson } from '../subscriptions/accounts';
import { customerChannelStatus, customerInboxEnabled, tenantSubscriptionAccess } from './access';
import { privateVoiceKey, UUID } from '../voice-access';
import { timingSafeEqual } from '../secure-compare';
import { channelById, customerInbox, manageCustomerMessage, receiveCustomerMessage, type CustomerEnv } from './messages';
import {
  attachBot, attachMeta, botIdentity, CUSTOMER_PROVIDERS, enabledChannel,
  metaIdentity, providerIs, telegramMessage, telegramToken, type CustomerProvider,
} from './providers';
import { receivePersonalTelegram } from '../telegram-personal';
import { whatsappReadiness } from './whatsapp-readiness';

interface ChannelsEnv extends CustomerEnv { TELEGRAM_BOT_TOKEN?: string }

async function channelAdmin(db: D1Database, user: SessionUser) {
  const row = await db.prepare(`SELECT u.role,t.status FROM portal_users u
    JOIN tenants t ON t.slug=u.tenant_slug WHERE u.id=? AND u.tenant_slug=?`)
    .bind(user.id, user.tenantSlug).first<{ role: string; status: string }>();
  if (!row || !['clinic_admin', 'super_admin'].includes(row.role) || row.status === 'suspended') {
    throw new InputError('إدارة قنوات الرسائل متاحة لمدير مساحة العمل.', 403);
  }
}

async function connectChannel(env: ChannelsEnv, tenant: string, provider: CustomerProvider, body: Record<string, unknown>) {
  if (!enabledChannel(env, provider)) throw new InputError('القناة في انتظار تهيئتها على المنصة.', 409);
  if (body.consent !== true) throw new InputError('وافق على ربط القناة واستقبال الرسائل.');
  const origin = env.MIZAN_ACCOUNT_ORIGIN;
  if (!origin || !origin.startsWith('https://')) throw new InputError('ربط القناة يحتاج عنوان HTTPS معتمد.', 503);

  let asset;
  try {
    if (provider === 'telegram') {
      const token = telegramToken(body.token);
      if (env.TELEGRAM_BOT_TOKEN && token.split(':')[0] === env.TELEGRAM_BOT_TOKEN.split(':')[0]) {
        throw new InputError('استخدم بوت مساحة العمل المخصص لاستقبال العملاء.', 409);
      }
      asset = await botIdentity(token);
    } else if (provider === 'messenger' && body.source === 'company') {
      const existing = await env.DB.prepare('SELECT page_id,token_enc FROM company_settings WHERE tenant_slug=?')
        .bind(tenant).first<{ page_id: string; token_enc: string }>();
      if (!existing?.token_enc || !existing.page_id) throw new InputError('لا توجد صفحة مرتبطة في أدوات تشغيل الفريق.', 409);
      asset = await metaIdentity(env, provider, {
        token: await decryptPII(existing.token_enc, env), assetId: existing.page_id, businessId: null,
      });
    } else {
      asset = await metaIdentity(env, provider, { token: body.token, assetId: body.assetId, businessId: body.businessId });
    }
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('تعذّر التحقق من بيانات القناة لدى المزود.', 502);
  }

  const revision = crypto.randomUUID();
  const secret = crypto.randomUUID() + crypto.randomUUID();
  const secretHash = provider === 'telegram' ? await privateVoiceKey(env.SESSION_SECRET, 'telegram-callback:' + secret) : null;
  let row: { id: string } | null;
  try {
    row = await env.DB.prepare(`INSERT INTO customer_channels
      (id,tenant_slug,provider,external_id,label,credential_enc,webhook_hash,revision,state)
      VALUES (?,?,?,?,?,?,?,?,'connecting')
      ON CONFLICT(tenant_slug,provider) DO UPDATE SET external_id=excluded.external_id,label=excluded.label,
        credential_enc=excluded.credential_enc,webhook_hash=excluded.webhook_hash,revision=excluded.revision,
        state='connecting',updated_at=unixepoch()
      WHERE customer_channels.state<>'connecting' OR customer_channels.updated_at<=unixepoch()-120
      RETURNING id`).bind(crypto.randomUUID(), tenant, provider, asset.externalId, asset.label,
        await encryptPII(JSON.stringify({ token: asset.token }), env), secretHash, revision).first<{ id: string }>();
  } catch (error) {
    if (/UNIQUE constraint failed/iu.test(String(error))) throw new InputError('القناة مرتبطة بمساحة عمل أخرى.', 409);
    throw error;
  }
  if (!row) throw new InputError('القناة قيد الربط. حدّث الصفحة بعد قليل.', 409);

  try {
    if (provider === 'telegram') await attachBot(asset.token, origin + '/webhooks/customer/telegram/' + row.id, secret);
    else await attachMeta(env, provider, asset);
    const result = await env.DB.prepare(`UPDATE customer_channels SET state='connected',updated_at=unixepoch()
      WHERE id=? AND tenant_slug=? AND revision=? AND state='connecting'`).bind(row.id, tenant, revision).run();
    if (!result.meta.changes) throw new InputError('تغيّرت حالة الربط. حدّث الصفحة.', 409);
    return { connected: true, label: asset.label };
  } catch (error) {
    await env.DB.prepare(`UPDATE customer_channels SET state='attention',credential_enc=NULL,webhook_hash=NULL,updated_at=unixepoch()
      WHERE id=? AND tenant_slug=? AND revision=? AND state='connecting'`).bind(row.id, tenant, revision).run();
    if (error instanceof InputError) throw error;
    throw new InputError('المزود ما أكدش الربط. راجع الصلاحيات وحاول مرة تانية.', 502);
  }
}

export async function customerMessagingApi(request: Request, env: ChannelsEnv, url: URL, user: SessionUser) {
  const pathname = url.pathname;
  if (pathname !== '/api/client/channels' && !pathname.startsWith('/api/client/channels/') &&
      pathname !== '/api/client/inbox' && !pathname.startsWith('/api/client/inbox/')) return null;
  const readinessRequest = pathname === '/api/client/channels/whatsapp/readiness' && request.method === 'GET';
  if (!customerInboxEnabled(env) && !readinessRequest) {
    if (request.method === 'GET' && pathname === '/api/client/channels') {
      return accountJson({ channels: CUSTOMER_PROVIDERS.map(provider => ({ provider, enabled: false, state: 'disconnected' })) });
    }
    throw new InputError('صندوق الرسائل في انتظار تهيئة القنوات.', 503);
  }

  await channelAdmin(env.DB, user);
  const tenant = user.tenantSlug;
  if (readinessRequest) {
    const channels = await customerChannelStatus(env, tenant);
    const whatsapp = channels.find(channel => channel.provider === 'whatsapp');
    const subscription = await tenantSubscriptionAccess(env.DB, tenant);
    return accountJson(whatsappReadiness({
      platformEnabled: enabledChannel(env, 'whatsapp'),
      webhookOrigin: env.MIZAN_ACCOUNT_ORIGIN,
      verifyTokenConfigured: !!env.WHATSAPP_VERIFY_TOKEN,
      subscriptionAllowed: subscription.customerMessagingAllowed,
      channel: whatsapp ? {
        state: whatsapp.state, hasCredential: whatsapp.hasCredential,
        tested: whatsapp.tested, label: whatsapp.label,
      } : null,
    }));
  }
  if (pathname === '/api/client/channels' && request.method === 'GET') return accountJson({ channels: (await customerChannelStatus(env, tenant)).map(({ hasCredential, ...channel }) => channel) });
  if (pathname === '/api/client/inbox' && request.method === 'GET') return accountJson({ messages: await customerInbox(env, tenant, url) });

  if (request.method !== 'POST') throw new InputError('طريقة الطلب غير مدعومة.', 405);
  const channel = /^\/api\/client\/channels\/([^/]+)\/(connect|disconnect)$/u.exec(pathname);
  if (channel && providerIs(channel[1])) {
    const provider = channel[1];
    if (channel[2] === 'disconnect') {
      await env.DB.prepare(`UPDATE customer_channels SET state='disconnected',credential_enc=NULL,webhook_hash=NULL,
        revision=?,updated_at=unixepoch() WHERE tenant_slug=? AND provider=?`).bind(crypto.randomUUID(), tenant, provider).run();
      return accountJson({ disconnected: true });
    }
    if (!(await tenantSubscriptionAccess(env.DB, tenant)).customerMessagingAllowed) {
      throw new InputError('جدّد الاشتراك لتشغيل القناة.', 402);
    }
    return accountJson(await connectChannel(env, tenant, provider, await request.json<Record<string, unknown>>()));
  }
  const message = /^\/api\/client\/inbox\/([^/]+)$/u.exec(pathname);
  if (message) return accountJson(await manageCustomerMessage(env, tenant, message[1], await request.json<Record<string, unknown>>()));
  throw new InputError('المسار غير متاح.', 404);
}

export async function customerTelegramWebhook(request: Request, env: CustomerEnv, id: string) {
  if (request.method !== 'POST') return accountJson({ error: 'Method not allowed' }, 405);
  if (!UUID.test(id) || !enabledChannel(env, 'telegram')) return accountJson({ error: 'Channel not available' }, 404);
  const channel = await channelById(env.DB, id);
  if (!channel || channel.provider !== 'telegram') return accountJson({ error: 'Channel not available' }, 404);
  // Not stored, so do not claim success: Telegram retries a non-2xx delivery
  // while the channel is being reconnected.
  if (channel.state !== 'connected') return accountJson({ received: false, retryable: true }, 503);
  const token = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (!token || token.length > 256 || !timingSafeEqual(await privateVoiceKey(env.SESSION_SECRET, 'telegram-callback:' + token), channel.webhook_hash ?? '')) {
    return accountJson({ error: 'Invalid channel notification' }, 403);
  }
  try {
    const incoming = telegramMessage(await readJsonBody(request), channel.external_id);
    if (incoming && await receivePersonalTelegram(env, channel, incoming)) return accountJson({ received: true });
    const result = incoming ? await receiveCustomerMessage(env, channel, incoming) : null;
    if (result?.outcome === 'retryable') return accountJson({ received: false, retryable: true }, 503);
    return accountJson({ received: true });
  } catch (error) {
    if (error instanceof InputError) return accountJson({ error: 'Invalid channel notification' }, error.status);
    return accountJson({ error: 'Could not record message' }, 503);
  }
}
