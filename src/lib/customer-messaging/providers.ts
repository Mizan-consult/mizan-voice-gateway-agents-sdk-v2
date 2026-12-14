import { InputError } from '../request-validation';

export const CUSTOMER_PROVIDERS = ['telegram', 'messenger', 'whatsapp'] as const;
export type CustomerProvider = typeof CUSTOMER_PROVIDERS[number];

export interface ChannelProviderEnv {
  MIZAN_CUSTOMER_MESSAGING?: string;
  MIZAN_CUSTOMER_MESSENGER?: string;
  MIZAN_META_CHANNELS?: string;
  MIZAN_META_APP_ID?: string;
  META_APP_SECRET?: string;
  META_GRAPH_VERSION?: string;
  META_VERIFY_TOKEN?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
}

export interface IncomingMessage {
  assetId: string;
  eventId: string;
  sender: string;
  name?: string;
  text: string;
  receivedAt: number;
}

// Durable result of one inbound provider event. "accepted" and "duplicate"
// mean the message is safely stored (a queue retry may still be pending);
// "rejected" is a permanent decision the provider must not retry; "retryable"
// means nothing durable happened and the provider should redeliver.
export type InboundDisposition = 'accepted' | 'duplicate' | 'rejected' | 'retryable';

export const providerIs = (value: unknown): value is CustomerProvider =>
  CUSTOMER_PROVIDERS.some(provider => provider === value);

const ASSET_PATTERN = /^\d{4,25}$/u;
const TOKEN_PATTERN = /^[A-Za-z0-9._|-]{20,2048}$/u;
const BOT_TOKEN = /^\d{4,20}:[A-Za-z0-9_-]{25,100}$/u;

export const telegramToken = (value: unknown) => {
  if (typeof value !== 'string' || !BOT_TOKEN.test(value.trim())) throw new InputError('راجع مفتاح بوت تليجرام.');
  return value.trim();
};

export function enabledChannel(env: ChannelProviderEnv, provider: CustomerProvider) {
  const activation = provider === 'messenger'
    ? env.MIZAN_CUSTOMER_MESSENGER ?? env.MIZAN_CUSTOMER_MESSAGING
    : env.MIZAN_CUSTOMER_MESSAGING;
  if (activation !== 'enabled') return false;
  if (provider === 'telegram') return true;
  const channels = env.MIZAN_META_CHANNELS?.split(',').map(value => value.trim()) ?? [];
  const verify = provider === 'messenger' ? env.META_VERIFY_TOKEN : env.WHATSAPP_VERIFY_TOKEN;
  return channels.includes(provider) && !!verify && !!env.META_APP_SECRET &&
    ASSET_PATTERN.test(env.MIZAN_META_APP_ID ?? '') && /^v\d{1,2}\.\d$/u.test(env.META_GRAPH_VERSION ?? '');
}

export function customerMessagingEnabled(env: ChannelProviderEnv) {
  return CUSTOMER_PROVIDERS.some(provider => enabledChannel(env, provider));
}

const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

class ProviderError extends Error {
  // A plain field assignment, not a TypeScript parameter property: the test
  // runner executes files in Node's strip-only TypeScript mode.
  readonly status: number;
  constructor(status: number) { super('Customer channel provider request failed'); this.status = status; }
}

type MessengerStage = 'debug_token' | 'page_identity' | 'subscribed_apps';
interface MessengerDiagnostic {
  stage: MessengerStage;
  credentials: string[];
}

function messengerFailure(diagnostic: MessengerDiagnostic, reason: string, status?: number, error?: unknown) {
  const graph = fields(error);
  const subcode = graph.error_subcode ?? graph.subcode;
  const trace = graph.fbtrace_id;
  console.warn('messenger_connect_failed', {
    stage: diagnostic.stage,
    reason,
    ...(status !== undefined && { status }),
    ...(Number.isSafeInteger(graph.code) && { code: graph.code }),
    ...(Number.isSafeInteger(subcode) && { error_subcode: subcode }),
    ...(typeof trace === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(trace) &&
      !diagnostic.credentials.some(secret => secret && trace.includes(secret)) && { fbtrace_id: trace }),
  });
}

async function providerJson(url: string, init?: RequestInit, diagnostic?: MessengerDiagnostic) {
  let response: Response | undefined;
  let graphError: unknown;
  try {
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok) {
      if (diagnostic) graphError = fields(await response.json().catch(() => null)).error;
      throw new ProviderError(response.status);
    }
    const body = fields(await response.json());
    if (diagnostic && body.error) {
      graphError = body.error;
      throw new ProviderError(502);
    }
    return body;
  } catch (error) {
    if (diagnostic) messengerFailure(diagnostic, 'request_failed', response?.status, graphError);
    throw error;
  }
}

async function telegram(token: string, method: string, data?: Record<string, unknown>) {
  const result = await providerJson('https://api.telegram.org/bot' + token + '/' + method, data ? {
    method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' },
  } : undefined);
  if (result.ok !== true) throw new ProviderError(502);
  return result.result;
}

export async function botIdentity(token: string) {
  const bot = fields(await telegram(token, 'getMe'));
  if (bot.is_bot !== true || !ASSET_PATTERN.test(String(bot.id)) || typeof bot.username !== 'string' ||
      !/^[a-zA-Z0-9_]{4,64}$/u.test(bot.username)) throw new InputError('تعذّر التحقق من بوت تليجرام.', 422);
  return { externalId: String(bot.id), label: '@' + bot.username, token, parent: '' };
}

export async function attachBot(token: string, callback: string, secret: string) {
  const result = await telegram(token, 'setWebhook', { url: callback, secret_token: secret, allowed_updates: ['message'] });
  if (result !== true) throw new ProviderError(502);
  const info = fields(await telegram(token, 'getWebhookInfo'));
  if (info.url !== callback) throw new ProviderError(502);
}

function meta(env: ChannelProviderEnv, path: string, token: string, data?: Record<string, unknown>, diagnostic?: MessengerDiagnostic) {
  return providerJson('https://graph.facebook.com/' + env.META_GRAPH_VERSION + '/' + path, {
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
  }, diagnostic);
}

export async function metaIdentity(
  env: ChannelProviderEnv, provider: 'messenger' | 'whatsapp',
  input: { token: unknown; assetId: unknown; businessId: unknown },
) {
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  const externalId = typeof input.assetId === 'string' ? input.assetId.trim() : '';
  const parent = provider === 'whatsapp' && typeof input.businessId === 'string' ? input.businessId.trim() : '';
  if (!TOKEN_PATTERN.test(token) || !ASSET_PATTERN.test(externalId) || (provider === 'whatsapp' && !ASSET_PATTERN.test(parent))) {
    throw new InputError('راجع بيانات ربط قناة Meta.');
  }
  const bearer = String(env.MIZAN_META_APP_ID) + '|' + env.META_APP_SECRET;
  const credentials = [bearer, token, env.META_APP_SECRET ?? ''];
  const debugDiagnostic: MessengerDiagnostic | undefined = provider === 'messenger'
    ? { stage: 'debug_token', credentials } : undefined;
  const debug = fields((await meta(env, 'debug_token?' + new URLSearchParams({ input_token: token }), bearer,
    undefined, debugDiagnostic)).data);
  if (debug.is_valid !== true || debug.app_id !== env.MIZAN_META_APP_ID) {
    if (debugDiagnostic) messengerFailure(debugDiagnostic, 'token_invalid_or_app_mismatch', undefined, debug.error);
    throw new InputError('مفتاح الربط لازم يكون صادر لتطبيق ميزان المعتمد.', 403);
  }
  if (provider === 'messenger') {
    const diagnostic: MessengerDiagnostic = { stage: 'page_identity', credentials };
    const page = await meta(env, 'me?fields=id,name', token, undefined, diagnostic);
    if (page.id !== externalId || typeof page.name !== 'string') {
      messengerFailure(diagnostic, 'page_identity_mismatch');
      throw new InputError('المفتاح لا يخص الصفحة المحددة.', 403);
    }
    return { externalId, label: page.name.slice(0, 100), token, parent };
  }
  const numbers = await meta(env, parent + '/phone_numbers?fields=id,display_phone_number&limit=100', token);
  const phone = Array.isArray(numbers.data) && numbers.data.map(fields).find(item => item.id === externalId);
  if (!phone) throw new InputError('الرقم غير متاح في حساب واتساب للأعمال المحدد.', 403);
  return { externalId, label: String(phone.display_phone_number ?? externalId).slice(0, 100), token, parent };
}

export async function attachMeta(
  env: ChannelProviderEnv, provider: 'messenger' | 'whatsapp',
  asset: { externalId: string; token: string; parent: string },
) {
  const parent = provider === 'whatsapp' ? asset.parent : asset.externalId;
  const diagnostic: MessengerDiagnostic | undefined = provider === 'messenger'
    ? { stage: 'subscribed_apps', credentials: [asset.token, env.META_APP_SECRET ?? ''] } : undefined;
  const response = await meta(env, parent + '/subscribed_apps', asset.token,
    provider === 'messenger' ? { subscribed_fields: ['messages'] } : {}, diagnostic);
  if (response.success !== true) {
    if (diagnostic) messengerFailure(diagnostic, 'subscription_unconfirmed');
    throw new ProviderError(502);
  }
}

export function telegramMessage(body: Record<string, unknown>, assetId: string): IncomingMessage | null {
  const msg = fields(body.message), chat = fields(msg.chat), from = fields(msg.from);
  if (chat.type !== 'private' || from.is_bot === true || typeof msg.text !== 'string' ||
      !Number.isSafeInteger(body.update_id) || !ASSET_PATTERN.test(String(chat.id))) return null;
  return {
    assetId, eventId: String(body.update_id), sender: String(chat.id),
    name: typeof from.first_name === 'string' ? from.first_name.slice(0, 80) : undefined,
    text: msg.text.trim(), receivedAt: Number(msg.date),
  };
}

export async function deliverCustomerReply(env: ChannelProviderEnv, provider: CustomerProvider, args: {
  token: string; assetId: string; eventId: string; sender: string; text: string; quote?: boolean;
}) {
  const { token, assetId, eventId, sender, text } = args;
  try {
    let receipt: unknown;
    if (provider === 'telegram') {
      receipt = fields(await telegram(token, 'sendMessage', { chat_id: sender, text })).message_id;
    } else if (provider === 'messenger') {
      const response = await meta(env, assetId + '/messages', token, {
        recipient: { id: sender }, messaging_type: 'RESPONSE', message: { text },
      });
      receipt = response.message_id;
    } else {
      const response = await meta(env, assetId + '/messages', token, {
        messaging_product: 'whatsapp', type: 'text', to: sender,
        ...(args.quote === false ? {} : { context: { message_id: eventId } }), text: { body: text },
      });
      receipt = Array.isArray(response.messages) ? fields(response.messages[0]).id : null;
    }
    return receipt ? { state: 'accepted' as const, receipt: String(receipt).slice(0, 200) }
      : { state: 'uncertain' as const, receipt: null };
  } catch (error) {
    // The provider explicitly rejected these requests. For a timeout, a server error, or an
    // incomplete response retain delivery uncertainty and do not send a duplicate.
    if (error instanceof ProviderError && [400, 401, 403, 404, 429].includes(error.status)) {
      return { state: 'review' as const, receipt: null };
    }
    return { state: 'uncertain' as const, receipt: null };
  }
}
