// ============================================================================
// Mizan Voice Gateway — Telegram channel
// ============================================================================
// One bot. Each chat is linked to one tenant. A message from a linked chat goes
// into that tenant's existing account thread, so the persona, the knowledge and
// the history are the same ones the web chat uses.

export interface TelegramUpdate {
  chatId: string;
  text: string;
}

let schemaReady = false;

export async function ensureTelegramSchema(db: any): Promise<void> {
  if (schemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS telegram_links (" +
      "chat_id TEXT PRIMARY KEY, " +
      "tenant_slug TEXT NOT NULL, " +
      "linked_at INTEGER NOT NULL DEFAULT (unixepoch()))"
  ).run();
  schemaReady = true;
}

// Telegram only accepts A-Z a-z 0-9 _ - in a secret token, so the value is
// normalised once here and the same normalised value is registered and checked.
export function telegramSecret(env: any): string {
  const raw = String((env && (env.TELEGRAM_WEBHOOK_SECRET || env.TELEGRAM_VERIFY_TOKEN)) || "");
  return raw.replace(/[^A-Za-z0-9_-]/g, "");
}

export function telegramSecretOk(request: Request, env: any): boolean {
  const expected = telegramSecret(env);
  if (!expected) return false;
  const got = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  return got === expected;
}

export function parseTelegramUpdate(body: any): TelegramUpdate | null {
  const msg = body && (body.message || body.edited_message);
  if (!msg) return null;
  const chatId = msg.chat && msg.chat.id;
  if (chatId === undefined || chatId === null) return null;
  const text = typeof msg.text === "string" ? msg.text.trim() : "";
  if (!text) return null;
  return { chatId: String(chatId), text };
}

export async function tenantForChat(db: any, chatId: string): Promise<string | null> {
  const row = await db.prepare("SELECT tenant_slug FROM telegram_links WHERE chat_id = ?").bind(chatId).first();
  return row && row.tenant_slug ? String(row.tenant_slug) : null;
}

export async function linkChat(db: any, chatId: string, slug: string): Promise<void> {
  await db
    .prepare("INSERT INTO telegram_links (chat_id, tenant_slug) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET tenant_slug = excluded.tenant_slug")
    .bind(chatId, slug)
    .run();
}

export async function sendTelegramMessage(env: any, chatId: string, text: string): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return false;
  try {
    const res = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function setTelegramWebhook(env: any, url: string): Promise<{ ok: boolean; detail: string }> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return { ok: false, detail: "TELEGRAM_BOT_TOKEN is not set." };
  const secret = telegramSecret(env);
  if (!secret) return { ok: false, detail: "TELEGRAM_WEBHOOK_SECRET (or TELEGRAM_VERIFY_TOKEN) is empty after removing characters Telegram rejects. Use letters, digits, _ and - only." };
  try {
    const res = await fetch("https://api.telegram.org/bot" + token + "/setWebhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url,
        secret_token: telegramSecret(env),
        allowed_updates: ["message", "edited_message"],
      }),
    });
    const data: any = await res.json().catch(() => null);
    return { ok: Boolean(data && data.ok), detail: JSON.stringify(data).slice(0, 400) };
  } catch (e: any) {
    return { ok: false, detail: String((e && e.message) || e).slice(0, 200) };
  }
}
