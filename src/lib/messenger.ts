import { decryptPII, encryptPII } from './crypto';
import { ensureChannelSchema, addChannelMessage, generateChannelReply } from './channel-chat';
import { classifyMetaFailure, providerErrorDetail } from './meta-outbound';
import type { InboundDisposition, IncomingMessage } from './customer-messaging/providers';
import { tenantEntitled } from './entitlements';
import { InputError, readRequestBytes } from './request-validation';
import { privateVoiceKey } from './voice-access';

interface MessengerEnv {
  DB: D1Database;
  CONTACT_ENC_KEY: string;
  SESSION_SECRET: string;
  META_APP_SECRET?: string;
  META_VERIFY_TOKEN?: string;
  META_GRAPH_VERSION?: string;
  AI?: any;
  PRIMARY_LLM?: string;
  MESSENGER_CONVERSATION_DAILY_LIMIT?: string;
  MESSENGER_TENANT_DAILY_LIMIT?: string;
}
interface MetaEvent {
  sender?: {id?: string};
  recipient?: {id?: string};
  timestamp?: number;
  message?: {mid?: string; text?: string; is_echo?: boolean};
}
interface InboxRow {
  mid: string;
  received_ms: number;
  message_enc: string;
  reply_enc: string | null;
  state: string;
  delivery_id: string | null;
}
const day = 86400000;
const json = (data: unknown, status = 200) => Response.json(data, {status, headers: {'Cache-Control':'no-store'}});

export async function messengerWebhook(req: Request, env: MessengerEnv, ctx?: ExecutionContext,
  dispatch?: (incoming: IncomingMessage) => Promise<InboundDisposition | null>, legacy = true) {
  if (!env.META_APP_SECRET || !env.META_VERIFY_TOKEN) return new Response(null, {status:503});
  if (req.method === 'GET') {
    const q = new URL(req.url).searchParams;
    if (q.get('hub.mode') !== 'subscribe' || q.get('hub.verify_token') !== env.META_VERIFY_TOKEN) return new Response(null, {status:403});
    return new Response(q.get('hub.challenge'), {headers:{'Content-Type':'text/plain','Cache-Control':'no-store'}});
  }
  if (req.method !== 'POST') return new Response(null, {status:405});
  const signature = /^sha256=([a-f0-9]{64})$/.exec(req.headers.get('x-hub-signature-256') || '');
  if (!signature) return new Response(null, {status:403});
  let raw;
  try { raw = await readRequestBytes(req, 256 * 1024); }
  catch (error) { return new Response(null, { status: error instanceof InputError ? error.status : 400 }); }
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.META_APP_SECRET), {name:'HMAC',hash:'SHA-256'}, false, ['verify']);
  const bytes = Uint8Array.from(signature[1].match(/../g)!, part => parseInt(part,16));
  if (!await crypto.subtle.verify('HMAC', key, bytes, raw)) return new Response(null, {status:403});
  let payload: {object?:string; entry?:{id:string;messaging?:MetaEvent[]}[]};
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw)); }
  catch { return new Response(null, {status:400}); }
  if (payload?.object !== 'page' || !Array.isArray(payload.entry)) return new Response(null, {status:400});
  let retryable = false;
  for (const entry of payload.entry || []) {
    for (const event of entry.messaging || []) {
      const msg = event.message;
      const sender = event.sender?.id;
      const time = event.timestamp;
      if (!msg?.mid || msg.is_echo || !msg.text || !sender || event.recipient?.id !== entry.id ||
          !time || !Number.isSafeInteger(time) || time > Date.now() + 60000 || time <= Date.now() - day) {
        // Fixed reason codes only: no message text, sender, page id or timestamp.
        if (msg && !msg.is_echo) console.log('mizan-messenger:ignored', { reason:
          !msg.mid ? 'no_mid' : !msg.text ? 'no_text' : !sender ? 'no_sender' :
          event.recipient?.id !== entry.id ? 'recipient_mismatch' :
          !time || !Number.isSafeInteger(time) ? 'bad_time' :
          time > Date.now() + 60000 ? 'future_time' : 'expired_time' });
        continue;
      }
      const disposition = await dispatch?.({assetId:entry.id,eventId:msg.mid,sender,text:msg.text,receivedAt:Math.floor(time/1000)});
      // Retryable means nothing durable happened; let the provider redeliver.
      if (disposition === 'retryable') { retryable = true; continue; }
      // Accepted, duplicate or permanently rejected: the event was handled.
      if (disposition) continue;
      if (!legacy) { console.log('mizan-messenger:ignored', { reason: 'no_route' }); continue; }
      const encrypted = await encryptPII(JSON.stringify({sender,text:msg.text.slice(0,4000)}),env);
      const inserted = await env.DB.prepare(`INSERT OR IGNORE INTO messenger_inbox(tenant_slug,page_id,mid,received_ms,message_enc)
        SELECT tenant_slug,page_id,?,?,? FROM company_settings WHERE page_id=? AND token_enc IS NOT NULL`)
        .bind(msg.mid,time,encrypted,entry.id).run();
      const fresh = Number(inserted && (inserted as any).meta && (inserted as any).meta.changes) || 0;
      if (fresh > 0) {
        const task = autoReply(env, entry.id, sender, msg.text);
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task); else await task;
      } else console.log('mizan-messenger:ignored', { reason: 'duplicate_or_page_unconfigured' });
    }
  }
  // Meta retries a non-2xx delivery, so only an unrecorded event asks for one.
  return retryable ? new Response('Retry later', {status:503}) : new Response('OK');
}

export async function messengerInbox(env: MessengerEnv, slug: string) {
  const rows = await env.DB.prepare(`SELECT m.mid,m.received_ms,m.message_enc,m.reply_enc,m.state,m.delivery_id
    FROM messenger_inbox m JOIN company_settings s USING(tenant_slug,page_id)
    WHERE m.tenant_slug=? ORDER BY received_ms DESC LIMIT 50`).bind(slug).all<InboxRow>();
  const messages = await Promise.all(rows.results.map(async row => {
    const {sender,text} = JSON.parse(await decryptPII(row.message_enc,env));
    return {mid:row.mid,sender,text,
      // The owner's own approved draft, so a retry does not need retyping.
      reply:row.reply_enc ? await decryptPII(row.reply_enc,env) : null,
      state:row.state,deliveryId:row.delivery_id,expires:row.received_ms+day};
  }));
  return json({messages});
}

// Explicit owner-reply delivery states are documented in meta-outbound.ts.

export async function sendMessengerReply(env: MessengerEnv, slug: string, actor: string, body: Record<string,unknown>, base: string|null) {
  if (!base || typeof body.page_id !== 'string' || typeof body.mid !== 'string' ||
      typeof body.text !== 'string' || !body.text.trim() || body.text.length > 2000) return json({error:'راجع الصفحة ونص الرد'},400);
  const page = await env.DB.prepare('SELECT token_enc FROM company_settings WHERE tenant_slug=? AND page_id=?')
    .bind(slug,body.page_id).first<{token_enc:string}>();
  if (!page?.token_enc) return json({error:'راجع الصفحة المتصلة'},409);
  const token = await decryptPII(page.token_enc,env);
  // A retry re-claims a message whose previous attempt definitely failed.
  // Tenant, page, token, age and the one-attempt CAS still apply, so a retry
  // cannot bypass authorization or send twice. delivery_id holds the claim
  // time until a receipt replaces it, so recovery can tell an in-flight send
  // from a crashed one.
  const claimed = await env.DB.prepare(`UPDATE messenger_inbox SET state='sending',approved_by=?,reply_enc=?,delivery_id='claim:'||?
    WHERE tenant_slug=? AND page_id=? AND mid=? AND state IN ('open','retry') AND received_ms>?
    AND EXISTS(SELECT 1 FROM company_settings WHERE tenant_slug=? AND page_id=? AND token_enc=?) RETURNING message_enc`)
    .bind(actor,await encryptPII(body.text,env),Date.now(),slug,body.page_id,body.mid,Date.now()-day,slug,body.page_id,page.token_enc)
    .first<{message_enc:string}>();
  if (!claimed) return json({error:'الرسالة اتعالجت أو انتهت مهلة الرد'},409);
  const {sender} = JSON.parse(await decryptPII(claimed.message_enc,env));
  let status: number | null = null;
  let receipt: string | undefined;
  try {
    const res = await fetch(base+'/'+body.page_id+'/messages',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({recipient:{id:sender},messaging_type:'RESPONSE',message:{text:body.text}})});
    status = res.status;
    const result = await res.json<{message_id?:string;error?:unknown}>().catch(() => null);
    receipt = res.ok ? result?.message_id : undefined;
    if (!receipt) console.warn('mizan-messenger: delivery failed', {status, ...providerErrorDetail(result)});
  } catch { /* An ambiguous send must be reconciled in the Page inbox. */ }
  const state = receipt ? 'accepted' : classifyMetaFailure(status);
  await env.DB.prepare(`UPDATE messenger_inbox SET state=?,delivery_id=?
    WHERE tenant_slug=? AND page_id=? AND mid=? AND state='sending'`)
    .bind(state,receipt??null,slug,body.page_id,body.mid).run();
  if (receipt) return json({ok:true,state});
  return json({error: state === 'retry' ? 'المزود رفض الإرسال مؤقتًا. جرّب الرد مرة تانية.'
    : state === 'failed' ? 'المزود رفض الرد نهائيًا. راجع نص الرد والصلاحيات.'
    : 'راجع المحادثة في فيسبوك للتحقق من نتيجة الإرسال', state},502);
}

// The assistant answers on the Page. Reply only: it never books or confirms.
// Tenant authorization and per-tenant/per-conversation daily reply quotas are
// checked before any model call, so a legacy Page route cannot be used as an
// unbounded LLM proxy. Only sanitized reason codes are logged.
function messengerLimit(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 10000 ? parsed : fallback;
}
export async function autoReplyAllowed(env: MessengerEnv, slug: string, conversation: string):
  Promise<{ok: true} | {ok: false; reason: string}> {
  const tenant = await env.DB.prepare('SELECT status FROM tenants WHERE slug=?').bind(slug).first<{status: string}>();
  if (!tenant || tenant.status === 'suspended') return {ok: false, reason: 'tenant_unavailable'};
  const counts = await env.DB.prepare(`SELECT
    (SELECT COUNT(*) FROM voice_chat_messages WHERE tenant_slug=? AND conversation_id=? AND channel='messenger' AND role='mizan' AND created_at>unixepoch()-86400) AS conversation,
    (SELECT COUNT(*) FROM voice_chat_messages WHERE tenant_slug=? AND channel='messenger' AND role='mizan' AND created_at>unixepoch()-86400) AS tenant`)
    .bind(slug, conversation, slug).first<{conversation: number; tenant: number}>();
  if ((counts?.conversation ?? 0) >= messengerLimit(env.MESSENGER_CONVERSATION_DAILY_LIMIT, 20)) return {ok: false, reason: 'conversation_quota'};
  if ((counts?.tenant ?? 0) >= messengerLimit(env.MESSENGER_TENANT_DAILY_LIMIT, 100)) return {ok: false, reason: 'tenant_quota'};
  return {ok: true};
}

// Conversation identity is a keyed pseudonym, not the raw PSID: the stored
// history and the model context never need the provider identifier.
export function messengerPeerKey(env: {SESSION_SECRET: string}, pageId: string, sender: string) {
  return privateVoiceKey(env.SESSION_SECRET, JSON.stringify(['company-messenger-peer', pageId, sender])).then(key => 'peer:' + key);
}

async function autoReply(env: MessengerEnv, pageId: string, sender: string, text: string) {
  const version = env.META_GRAPH_VERSION;
  if (!version || !/^v\d{1,2}\.\d$/.test(version)) {
    console.error('mizan-messenger: META_GRAPH_VERSION is not set');
    return;
  }
  const row: any = await env.DB.prepare('SELECT tenant_slug,token_enc FROM company_settings WHERE page_id=? AND token_enc IS NOT NULL').bind(pageId).first();
  if (!row || !row.token_enc) { console.log('mizan-messenger:ignored', { reason: 'page_token_missing' }); return; }
  const slug = String(row.tenant_slug);
  if (!await tenantEntitled(env.DB, slug)) {
    console.log('mizan-messenger:ignored', { reason: 'entitlement_required' });
    return;
  }

  await ensureChannelSchema(env.DB);
  const channelSender = await messengerPeerKey(env, pageId, sender);
  const legacySender = JSON.stringify([pageId, sender]);
  const allowed = await autoReplyAllowed(env, slug, channelSender).catch(() => ({ok: false as const, reason: 'check_unavailable'}));
  if (!allowed.ok) {
    console.warn('mizan-messenger:auto-reply-skipped', {reason: allowed.reason});
    return;
  }
  await addChannelMessage(env.DB, 'messenger', channelSender, slug, 'customer', text.slice(0, 2000));
  const reply = await generateChannelReply(env, slug, 'messenger', channelSender, legacySender);
  if (!reply) return;

  const token = await decryptPII(row.token_enc, env);
  try {
    const res = await fetch('https://graph.facebook.com/' + version + '/' + pageId + '/messages', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: sender }, messaging_type: 'RESPONSE', message: { text: reply.slice(0, 2000) } }),
    });
    const receipt = await res.json<{message_id?: string}>().catch(() => null);
    if (res.ok && receipt?.message_id) await addChannelMessage(env.DB, 'messenger', channelSender, slug, 'mizan', reply);
    else console.error('mizan-messenger: send failed', res.status);
  } catch (e: any) {
    console.error('mizan-messenger: send failed');
  }
}
