// ============================================================================
// Mizan Voice Gateway — Telegram channel
// ============================================================================
// Tenant routing and operator grants are stored separately.

export interface TelegramUpdate {
  chatId: string;
  text: string;
  privateSender: string | null;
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
  await db.prepare(`CREATE TABLE IF NOT EXISTS telegram_operator_grants (
    chat_id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, portal_user_id TEXT NOT NULL)`).run();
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
  const msg = body && body.message;
  if (!msg) return null;
  const chatId = msg.chat && msg.chat.id;
  if (chatId === undefined || chatId === null) return null;
  const text = typeof msg.text === "string" ? msg.text.trim() : "";
  if (!text) return null;
  const privateSender = msg.chat.type === "private" && !msg.from?.is_bot && String(msg.from?.id) === String(chatId)
    ? String(msg.from.id) : null;
  return { chatId: String(chatId), text, privateSender };
}

export async function tenantForChat(db: any, chatId: string): Promise<string | null> {
  const row = await db.prepare("SELECT tenant_slug FROM telegram_links WHERE chat_id = ?").bind(chatId).first();
  return row && row.tenant_slug ? String(row.tenant_slug) : null;
}

export async function telegramOperator(db: D1Database, slug: string, sender: string) {
  return db.prepare(`SELECT u.id FROM telegram_operator_grants g
    JOIN portal_users u ON u.id = g.portal_user_id AND u.tenant_slug = g.tenant_slug
    JOIN tenants t ON t.slug = g.tenant_slug
    WHERE g.chat_id = ? AND g.tenant_slug = ? AND u.role IN ('clinic_admin', 'super_admin') AND t.status <> 'suspended'`)
    .bind(sender, slug).first<{ id: string }>();
}

export async function linkChat(db: D1Database, chatId: string, slug: string, portalUserId?: string) {
  await db.batch([
    db.prepare("INSERT INTO telegram_links (chat_id, tenant_slug) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET tenant_slug = excluded.tenant_slug")
      .bind(chatId, slug),
    db.prepare("DELETE FROM telegram_operator_grants WHERE chat_id = ?").bind(chatId),
    ...(portalUserId ? [db.prepare("INSERT INTO telegram_operator_grants (chat_id, tenant_slug, portal_user_id) VALUES (?, ?, ?)")
      .bind(chatId, slug, portalUserId)] : []),
  ]);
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
    if (!res.ok) return false;
    const receipt = await res.json<{ ok?: boolean }>();
    return receipt.ok === true;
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
