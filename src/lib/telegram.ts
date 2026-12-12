// ============================================================================
// Mizan Voice Gateway — Telegram channel
// ============================================================================
// Tenant routing and operator grants are stored separately.

import { InputError, readRequestBytes } from './request-validation';
import { timingSafeEqual } from './secure-compare';

export interface TelegramUpdate {
  chatId: string;
  text: string;
  privateSender: string | null;
}
export const TELEGRAM_UPDATE_LIMIT = 64 * 1024;
const CHAT_ID = /^-?\d{1,25}$/u;
const MAX_TEXT = 4096;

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
  if (got.length > 256) return false;
  return timingSafeEqual(got, expected);
}

// Bounded, validated webhook input. Telegram retries non-2xx responses, so a
// structurally invalid update is a client error while a valid non-message
// update is simply ignored (null).
export async function readTelegramUpdate(request: Request, limit = TELEGRAM_UPDATE_LIMIT): Promise<TelegramUpdate | null> {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declared) && declared > limit) throw new InputError('Telegram update too large', 413);
  const bytes = await readRequestBytes(request, limit);
  let body: any;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { throw new InputError('Invalid Telegram update payload', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Number.isSafeInteger(body.update_id)) {
    throw new InputError('Invalid Telegram update payload', 400);
  }
  return parseTelegramUpdate(body);
}

export function parseTelegramUpdate(body: any): TelegramUpdate | null {
  const msg = body && typeof body === 'object' ? body.message : null;
  if (!msg || typeof msg !== 'object') return null;
  const chat = msg.chat;
  const chatId = chat && (typeof chat.id === 'number' || typeof chat.id === 'string') ? String(chat.id) : '';
  if (!CHAT_ID.test(chatId)) return null;
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!text || text.length > MAX_TEXT) return null;
  const fromId = msg.from && (typeof msg.from.id === 'number' || typeof msg.from.id === 'string') ? String(msg.from.id) : '';
  const privateSender = chat.type === 'private' && msg.from?.is_bot !== true && fromId === chatId ? fromId : null;
  return { chatId, text, privateSender };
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
