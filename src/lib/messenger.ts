import { decryptPII, encryptPII } from './crypto';
import { generateText } from 'ai';
import { createAI, type CloudflareLanguageModelId } from 'agents/models/ai-sdk';
import { renderOwnerChatPrompt, type AccountFacts } from './mizan-persona';

interface MessengerEnv {
  DB: D1Database;
  CONTACT_ENC_KEY: string;
  META_APP_SECRET?: string;
  META_VERIFY_TOKEN?: string;
  META_GRAPH_VERSION?: string;
  AI?: any;
  PRIMARY_LLM?: string;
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
  state: string;
  delivery_id: string | null;
}
const day = 86400000;
const CHANNEL_SCHEMA_KEY = 'mizan_channel_schema_v1';
let channelSchemaReady = false;
const json = (data: unknown, status = 200) => Response.json(data, {status, headers: {'Cache-Control':'no-store'}});

async function ensureChannelSchema(db: D1Database): Promise<void> {
  if (channelSchemaReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS channel_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NOT NULL,
    external_id TEXT NOT NULL,
    tenant_slug TEXT NOT NULL,
    role TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_channel_messages_thread
    ON channel_messages(tenant_slug, channel, external_id, id)`).run();
  channelSchemaReady = true;
}

async function addChannelMessage(db: D1Database, channel: string, externalId: string, slug: string, role: 'customer'|'mizan', body: string): Promise<void> {
  await db.prepare(`INSERT INTO channel_messages(channel, external_id, tenant_slug, role, body)
    VALUES(?,?,?,?,?)`).bind(channel, externalId, slug, role, body).run();
}

async function generateChannelReply(env: MessengerEnv, slug: string, channel: string, externalId: string): Promise<string | null> {
  const rows = await env.DB.prepare(`SELECT role, body FROM channel_messages
    WHERE tenant_slug=? AND channel=? AND external_id=?
    ORDER BY id DESC LIMIT 12`).bind(slug, channel, externalId).all();
  const history = ((rows.results as any[]) || []).reverse();
  if (!env.AI) return null;

  let businessName = 'النشاط';
  let status = 'active';
  const knowledge: string[] = [];
  try {
    const tenant = await env.DB.prepare('SELECT name,status FROM tenants WHERE slug=?').bind(slug).first();
    if (tenant?.name) businessName = String(tenant.name);
    if (tenant?.status) status = String(tenant.status);
    const rows = await env.DB.prepare('SELECT category,faq_text FROM tenant_knowledge WHERE tenant_slug=? ORDER BY updated_at DESC LIMIT 20').bind(slug).all();
    for (const row of ((rows.results as any[]) || [])) knowledge.push(`[${String(row.category)}] ${String(row.faq_text).slice(0,600)}`);
  } catch {}

  const account: AccountFacts = {businessName, status, knowledge};
  const transcript = history.map((m: any) => (m.role === 'customer' ? 'العميل: ' : 'ميزان: ') + String(m.body)).join('\n');
  try {
    const result = await generateText({
      model: createAI({binding: env.AI})(env.PRIMARY_LLM as CloudflareLanguageModelId),
      system: renderOwnerChatPrompt(account, 'ESCALATE:'),
      prompt: transcript,
      maxOutputTokens: 500,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(20000),
    });
    const reply = String(result.text || '').trim();
    return reply ? reply.replace(/^ESCALATE:\s*/i, 'مش قادر أرد دلوقتي. هسأل ميزان وأرجع لك.').slice(0,2000) : null;
  } catch (error) {
    console.error('mizan-messenger: AI reply failed', error instanceof Error ? error.message : String(error));
    return null;
  }
}

export async function messengerWebhook(req: Request, env: MessengerEnv, ctx?: ExecutionContext) {
  if (!env.META_APP_SECRET || !env.META_VERIFY_TOKEN) return new Response(null, {status:503});
  if (req.method === 'GET') {
    const q = new URL(req.url).searchParams;
    if (q.get('hub.mode') !== 'subscribe' || q.get('hub.verify_token') !== env.META_VERIFY_TOKEN) return new Response(null, {status:403});
    return new Response(q.get('hub.challenge'), {headers:{'Content-Type':'text/plain','Cache-Control':'no-store'}});
  }
  if (req.method !== 'POST') return new Response(null, {status:405});
  const signature = /^sha256=([a-f0-9]{64})$/.exec(req.headers.get('x-hub-signature-256') || '');
  if (!signature) return new Response(null, {status:403});
  const raw = await req.arrayBuffer();
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.META_APP_SECRET), {name:'HMAC',hash:'SHA-256'}, false, ['verify']);
  const bytes = Uint8Array.from(signature[1].match(/../g)!, part => parseInt(part,16));
  if (!await crypto.subtle.verify('HMAC', key, bytes, raw)) return new Response(null, {status:403});
  const payload = JSON.parse(new TextDecoder().decode(raw)) as {object?:string; entry?:{id:string;messaging?:MetaEvent[]}[]};
  if (payload.object !== 'page') return new Response(null, {status:400});
  for (const entry of payload.entry || []) {
    for (const event of entry.messaging || []) {
      const msg = event.message;
      const sender = event.sender?.id;
      const time = event.timestamp;
      if (!msg?.mid || msg.is_echo || !msg.text || !sender || event.recipient?.id !== entry.id ||
          !time || !Number.isSafeInteger(time) || time > Date.now() + 60000 || time <= Date.now() - day) continue;
      const encrypted = await encryptPII(JSON.stringify({sender,text:msg.text.slice(0,4000)}),env);
      const inserted = await env.DB.prepare(`INSERT OR IGNORE INTO messenger_inbox(tenant_slug,page_id,mid,received_ms,message_enc)
        SELECT tenant_slug,page_id,?,?,? FROM company_settings WHERE page_id=? AND token_enc IS NOT NULL`)
        .bind(msg.mid,time,encrypted,entry.id).run();
      const fresh = Number(inserted && (inserted as any).meta && (inserted as any).meta.changes) || 0;
      if (fresh > 0) {
        const task = autoReply(env, entry.id, sender, msg.text);
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task); else await task;
      }
    }
  }
  return new Response('OK');
}

export async function messengerInbox(env: MessengerEnv, slug: string) {
  const rows = await env.DB.prepare(`SELECT m.mid,m.received_ms,m.message_enc,m.state,m.delivery_id
    FROM messenger_inbox m JOIN company_settings s USING(tenant_slug,page_id)
    WHERE m.tenant_slug=? ORDER BY received_ms DESC LIMIT 50`).bind(slug).all<InboxRow>();
  const messages = await Promise.all(rows.results.map(async row => {
    const {sender,text} = JSON.parse(await decryptPII(row.message_enc,env));
    return {mid:row.mid,sender,text,state:row.state,deliveryId:row.delivery_id,expires:row.received_ms+day};
  }));
  return json({messages});
}

export async function sendMessengerReply(env: MessengerEnv, slug: string, actor: string, body: Record<string,unknown>, base: string|null) {
  if (!base || typeof body.page_id !== 'string' || typeof body.mid !== 'string' ||
      typeof body.text !== 'string' || !body.text.trim() || body.text.length > 2000) return json({error:'راجع الصفحة ونص الرد'},400);
  const page = await env.DB.prepare('SELECT token_enc FROM company_settings WHERE tenant_slug=? AND page_id=?').bind(slug,body.page_id).first<{token_enc:string}>();
  if (!page?.token_enc) return json({error:'راجع الصفحة المتصلة'},409);
  const token = await decryptPII(page.token_enc,env);
  const claimed = await env.DB.prepare(`UPDATE messenger_inbox SET state='check_delivery',approved_by=?,reply_enc=?
    WHERE tenant_slug=? AND page_id=? AND mid=? AND state='open' AND received_ms>?
    AND EXISTS(SELECT 1 FROM company_settings WHERE tenant_slug=? AND page_id=? AND token_enc=?) RETURNING message_enc`)
    .bind(actor,await encryptPII(body.text,env),slug,body.page_id,body.mid,Date.now()-day,slug,body.page_id,page.token_enc)
    .first<{message_enc:string}>();
  if (!claimed) return json({error:'الرسالة اتعالجت أو انتهت مهلة الرد'},409);
  const {sender} = JSON.parse(await decryptPII(claimed.message_enc,env));
  try {
    const res = await fetch(base+'/'+body.page_id+'/messages',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({recipient:{id:sender},messaging_type:'RESPONSE',message:{text:body.text}})});
    const result = await res.json<{message_id?:string}>();
    if (res.ok && result.message_id) {
      await env.DB.prepare("UPDATE messenger_inbox SET state='accepted',delivery_id=? WHERE tenant_slug=? AND page_id=? AND mid=?").bind(result.message_id,slug,body.page_id,body.mid).run();
      return json({ok:true});
    }
  } catch {}
  return json({error:'راجع المحادثة في فيسبوك للتحقق من نتيجة الإرسال'},502);
}

async function autoReply(env: MessengerEnv, pageId: string, sender: string, text: string) {
  const version = env.META_GRAPH_VERSION;
  if (!version || !/^v\d{1,2}\.\d$/.test(version)) return;
  const row: any = await env.DB.prepare('SELECT tenant_slug,token_enc FROM company_settings WHERE page_id=? AND token_enc IS NOT NULL').bind(pageId).first();
  if (!row || !row.token_enc) return;
  const slug = String(row.tenant_slug);
  await ensureChannelSchema(env.DB);
  await addChannelMessage(env.DB, 'messenger', sender, slug, 'customer', text.slice(0, 2000));
  const reply = await generateChannelReply(env, slug, 'messenger', sender);
  if (!reply) return;
  await addChannelMessage(env.DB, 'messenger', sender, slug, 'mizan', reply);
  const token = await decryptPII(row.token_enc, env);
  try {
    const res = await fetch('https://graph.facebook.com/' + version + '/' + pageId + '/messages', {method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({recipient:{id:sender},messaging_type:'RESPONSE',message:{text:reply.slice(0,2000)}})});
    if (!res.ok) console.error('mizan-messenger: send failed', res.status);
  } catch (e: any) { console.error('mizan-messenger: send threw', String((e && e.message) || e).slice(0,200)); }
}
