import { decryptPII, encryptPII } from './crypto';
import { classifyMetaFailure, providerErrorDetail } from './meta-outbound';
import type { InboundDisposition, IncomingMessage } from './customer-messaging/providers';
import { InputError, readRequestBytes } from './request-validation';

export interface WhatsAppSettings {
  WHATSAPP_TENANT?: string;
  WHATSAPP_PHONE_ID?: string;
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  META_APP_SECRET?: string;
  META_GRAPH_VERSION?: string;
  DEEPGRAM_API_KEY?: string;
}
interface WhatsAppEnv extends WhatsAppSettings {
  DB: D1Database;
  CONTACT_ENC_KEY: string;
}
interface WhatsAppAudio { id?: string; mime_type?: string; voice?: boolean; file_size?: number }
interface WhatsAppChange {
  field?: string;
  value?: {metadata?: {phone_number_id?: string}; messages?: {
    from?: string; id?: string; type?: string; timestamp?: string; text?: {body?: string}; audio?: WhatsAppAudio;
  }[]};
}

// Voice notes arrive as type 'audio' (voice:true means a recorded note). Only
// these container types are accepted, and only up to this size.
const AUDIO_MIME = new Set(['audio/ogg','audio/opus','audio/mpeg','audio/mp4','audio/aac','audio/amr','audio/wav']);
const AUDIO_MAX_BYTES = 10 * 1024 * 1024;
const GRAPH_VERSION = /^v\d{1,2}\.\d$/u;

type Fetcher = typeof fetch;

/**
 * Downloads a WhatsApp audio message and transcribes it with Deepgram.
 * Returns the transcript, or null with `retryable` set when a transient
 * failure means Meta's redelivery could succeed later. Raw audio is never
 * stored: only the transcript continues through the text pipeline.
 */
export async function transcribeWhatsAppAudio(env: WhatsAppEnv, audio: WhatsAppAudio, fetcher: Fetcher = fetch
): Promise<{text: string} | {text: null; retryable: boolean}> {
  const version = env.META_GRAPH_VERSION || '';
  if (!audio.id || !env.WHATSAPP_ACCESS_TOKEN || !env.DEEPGRAM_API_KEY || !GRAPH_VERSION.test(version)) {
    return {text: null, retryable: true}; // configuration is missing; a later retry may succeed
  }
  if (typeof audio.file_size === 'number' && audio.file_size > AUDIO_MAX_BYTES) return {text: null, retryable: false};
  if (audio.mime_type && !AUDIO_MIME.has(audio.mime_type.split(';')[0].trim())) return {text: null, retryable: false};
  const auth = {Authorization: 'Bearer ' + env.WHATSAPP_ACCESS_TOKEN};
  try {
    const meta = await fetcher('https://graph.facebook.com/' + version + '/' + encodeURIComponent(audio.id), {headers: auth, redirect: 'error', signal: AbortSignal.timeout(10000)});
    if (!meta.ok) return {text: null, retryable: meta.status >= 500 || meta.status === 429};
    const media = await meta.json<{url?: string; mime_type?: string; file_size?: number}>();
    if (!media.url || !/^https:\/\//u.test(media.url)) return {text: null, retryable: false};
    const mime = (audio.mime_type || media.mime_type || '').split(';')[0].trim();
    if (!AUDIO_MIME.has(mime) || (media.file_size ?? 0) > AUDIO_MAX_BYTES) return {text: null, retryable: false};
    const file = await fetcher(media.url, {headers: auth, redirect: 'error', signal: AbortSignal.timeout(15000)});
    if (!file.ok) return {text: null, retryable: file.status >= 500 || file.status === 429};
    const body = await file.arrayBuffer();
    if (body.byteLength === 0 || body.byteLength > AUDIO_MAX_BYTES) return {text: null, retryable: false};
    const stt = await fetcher('https://api.deepgram.com/v1/listen?model=nova-3&language=ar-EG&smart_format=true&punctuate=true',
      {method: 'POST', headers: {Authorization: 'Token ' + env.DEEPGRAM_API_KEY, 'Content-Type': mime}, body, signal: AbortSignal.timeout(30000)});
    if (!stt.ok) return {text: null, retryable: stt.status >= 500 || stt.status === 429};
    const result = await stt.json<{results?: {channels?: {alternatives?: {transcript?: string}[]}[]}}>();
    const text = (result.results?.channels?.[0]?.alternatives?.[0]?.transcript || '').trim().slice(0, 4096);
    return text ? {text} : {text: null, retryable: false};
  } catch {
    return {text: null, retryable: true}; // network/timeout: let Meta redeliver
  }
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

export async function whatsappWebhook(req: Request, env: WhatsAppEnv,
  dispatch?: (incoming: IncomingMessage) => Promise<InboundDisposition | null>, legacy = true,
  fetcher: Fetcher = fetch) {
  if ((!dispatch && (!env.WHATSAPP_TENANT || !env.WHATSAPP_PHONE_ID)) || !env.WHATSAPP_VERIFY_TOKEN) return new Response(null, {status:503});
  if (req.method === 'GET') {
    const q = new URL(req.url).searchParams;
    if (q.get('hub.mode') !== 'subscribe' || q.get('hub.verify_token') !== env.WHATSAPP_VERIFY_TOKEN) return new Response(null, {status:403});
    return new Response(q.get('hub.challenge'), {headers:{'Content-Type':'text/plain','Cache-Control':'no-store'}});
  }
  if (req.method !== 'POST') return new Response(null, {status:405});
  if (!env.META_APP_SECRET) return new Response(null, {status:503});
  const signature = /^sha256=([a-f0-9]{64})$/.exec(req.headers.get('x-hub-signature-256') || '');
  if (!signature) return new Response(null, {status:403});
  let raw;
  try { raw = await readRequestBytes(req, 256 * 1024); }
  catch (error) { return new Response(null, { status: error instanceof InputError ? error.status : 400 }); }
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.META_APP_SECRET), {name:'HMAC',hash:'SHA-256'}, false, ['verify']);
  const bytes = Uint8Array.from(signature[1].match(/../g)!, part => parseInt(part,16));
  if (!await crypto.subtle.verify('HMAC', key, bytes, raw)) return new Response(null, {status:403});
  let payload: {object?: string; entry?: {changes?: WhatsAppChange[]}[]};
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw)); }
  catch { return new Response(null,{status:400}); }
  if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return new Response(null,{status:400});
  let retryable = false;
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value;
      const phoneId = value?.metadata?.phone_number_id;
      if (change.field !== 'messages' || !value || typeof phoneId !== 'string') continue;
      for (const msg of value.messages || []) {
        const time = Number(msg.timestamp)*1000;
        const isText = msg.type === 'text' && !!msg.text?.body;
        const isAudio = msg.type === 'audio' && !!msg.audio?.id;
        if ((!isText && !isAudio) || !msg.id || !msg.from || !/^\d{5,20}$/.test(msg.from) ||
            !Number.isSafeInteger(time) || time > Date.now()+60000 || time <= Date.now()-day) continue;
        // A voice note becomes text before anything downstream sees it.
        let text = msg.text?.body ?? '';
        if (isAudio) {
          const audio = await transcribeWhatsAppAudio(env, msg.audio!, fetcher);
          if (audio.text === null) { retryable ||= audio.retryable; continue; }
          text = audio.text;
        }
        const disposition = await dispatch?.({assetId:phoneId,eventId:msg.id,sender:msg.from,text,receivedAt:time/1000});
        if (disposition === 'retryable') { retryable = true; continue; }
        if (disposition) continue;
        if (!legacy || phoneId !== env.WHATSAPP_PHONE_ID || !env.WHATSAPP_TENANT) continue;
        const encrypted = await encryptPII(JSON.stringify({sender:msg.from,text:text.slice(0,4096)}),env);
        await env.DB.prepare(`INSERT OR IGNORE INTO whatsapp_inbox(tenant_slug,phone_id,mid,received_ms,message_enc)
          VALUES(?,?,?,?,?)`).bind(env.WHATSAPP_TENANT,env.WHATSAPP_PHONE_ID,msg.id,time,encrypted).run();
      }
    }
  }
  // Meta retries a non-2xx delivery, so only an unrecorded event asks for one.
  return retryable ? new Response('Retry later', {status:503}) : new Response('OK');
}

export async function whatsappInbox(env: WhatsAppEnv, slug: string) {
  if (slug !== env.WHATSAPP_TENANT || !env.WHATSAPP_PHONE_ID) return json({error:'رقم الاختبار غير مربوط بمساحة العمل دي'},409);
  const rows = await env.DB.prepare(`SELECT m.mid,m.received_ms,m.message_enc,m.reply_enc,m.state,m.delivery_id
    FROM whatsapp_inbox m
    WHERE m.tenant_slug=? AND phone_id=? ORDER BY received_ms DESC LIMIT 50`).bind(slug,env.WHATSAPP_PHONE_ID).all<InboxRow>();
  const messages = await Promise.all(rows.results.map(async row => {
    const {sender,text} = JSON.parse(await decryptPII(row.message_enc,env));
    return {mid:row.mid,sender,text,
      // The owner's own approved draft, so a retry does not need retyping.
      reply:row.reply_enc ? await decryptPII(row.reply_enc,env) : null,
      state:row.state,deliveryId:row.delivery_id,expires:row.received_ms+day};
  }));
  return json({phoneId:env.WHATSAPP_PHONE_ID,messages});
}

export async function sendWhatsAppReply(env: WhatsAppEnv, slug: string, actor: string, body: Record<string,unknown>, base: string|null) {
  if (!base || typeof body.phone_id !== 'string' || typeof body.mid !== 'string' ||
      typeof body.text !== 'string' || !body.text.trim() || body.text.length > 2000) return json({error:'راجع الرقم ونص الرد'},400);
  if (slug !== env.WHATSAPP_TENANT || body.phone_id !== env.WHATSAPP_PHONE_ID || !env.WHATSAPP_ACCESS_TOKEN) return json({error:'راجع ربط رقم واتساب'},409);
  const token = env.WHATSAPP_ACCESS_TOKEN;
  const claimed = await env.DB.prepare(`UPDATE whatsapp_inbox SET state='sending',approved_by=?,reply_enc=?,delivery_id='claim:'||?
    WHERE tenant_slug=? AND phone_id=? AND mid=? AND state IN ('open','retry') AND received_ms>?
    RETURNING message_enc`)
    .bind(actor,await encryptPII(body.text,env),Date.now(),slug,body.phone_id,body.mid,Date.now()-day)
    .first<{message_enc:string}>();
  if (!claimed) return json({error:'الرسالة اتعالجت أو انتهت مهلة الرد'},409);
  const {sender} = JSON.parse(await decryptPII(claimed.message_enc,env));
  let status: number | null = null;
  let id: string | undefined;
  try {
    const res = await fetch(base+'/'+body.phone_id+'/messages',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({messaging_product:'whatsapp',to:sender,type:'text',context:{message_id:body.mid},text:{body:body.text}})});
    status = res.status;
    const result = await res.json<{messages?:{id?:string}[];error?:unknown}>().catch(() => null);
    id = res.ok ? result?.messages?.[0]?.id : undefined;
    if (!id) console.warn('mizan-whatsapp: delivery failed', {status, ...providerErrorDetail(result)});
  } catch { /* An ambiguous send must be reconciled in the WhatsApp inbox. */ }
  const state = id ? 'accepted' : classifyMetaFailure(status);
  await env.DB.prepare(`UPDATE whatsapp_inbox SET state=?,delivery_id=?
    WHERE tenant_slug=? AND phone_id=? AND mid=? AND state='sending'`)
    .bind(state,id??null,slug,body.phone_id,body.mid).run();
  if (id) return json({ok:true,state});
  return json({error: state === 'retry' ? 'المزود رفض الإرسال مؤقتًا. جرّب الرد مرة تانية.'
    : state === 'failed' ? 'المزود رفض الرد نهائيًا. راجع نص الرد والصلاحيات.'
    : 'راجع المحادثة في واتساب للتحقق من نتيجة الإرسال', state},502);
}
