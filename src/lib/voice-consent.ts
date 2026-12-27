/**
 * Consent receipts for voice calls (migration-040).
 *
 * The call page shows the privacy notice and requires an explicit checkbox
 * before it asks for a microphone or a call ticket. When the caller accepts,
 * the ticket request carries that fact and this module records what was
 * accepted: the notice version, a SHA-256 of the exact notice text, the
 * locale and the channel. It deliberately stores no caller content, IP
 * address, phone number or user agent.
 *
 * A receipt is evidence, not authorization: it never decides whether a call
 * is admitted. The admission counters in voice-access.ts do that. Receipts
 * are kept as long as the processing they document is challenged or audited
 * (see docs/COMPLIANCE-LIFECYCLE.md); they are not part of message-content
 * retention and contain no content to delete.
 */
import { MIZAN_PROFILE } from "./mizan-profile";
import { CENTRAL_LEGAL } from "./central-legal";

/** Bump when the notice text or the consent flow materially changes. */
export const VOICE_NOTICE_VERSION = "voice-notice-2026-12-19";

export const VOICE_CONSENT_SOURCES = ["web_call", "embed", "telephony", "other"] as const;
export type VoiceConsentSource = (typeof VOICE_CONSENT_SOURCES)[number];

const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const LOCALE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/u;
const RECEIPT_ID = /^vc_[0-9a-f-]{36}$/u;

export interface VoiceConsentInput {
  tenantSlug: string;
  sessionId: string;
  locale?: string | null;
  source?: string | null;
  acceptedAt?: number;
  /** Override only for tests or a rendered notice that differs from the profile. */
  noticeText?: string;
}

export interface VoiceConsentReceipt {
  id: string;
  tenant_slug: string;
  session_id: string;
  notice_version: string;
  notice_sha256: string;
  locale: string;
  source: VoiceConsentSource;
  accepted_at: number;
  privacy_url: string;
  terms_url: string;
}

interface ReceiptRow {
  id: string;
  tenant_slug: string;
  session_id: string;
  notice_version: string;
  notice_sha256: string;
  locale: string;
  source: VoiceConsentSource;
  accepted_at: number;
  privacy_url: string | null;
  terms_url: string | null;
}

const COLUMNS = `id,tenant_slug,session_id,notice_version,notice_sha256,locale,source,accepted_at,privacy_url,terms_url`;

function view(row: ReceiptRow): VoiceConsentReceipt {
  return {
    id: row.id, tenant_slug: row.tenant_slug, session_id: row.session_id,
    notice_version: row.notice_version, notice_sha256: row.notice_sha256,
    locale: row.locale, source: row.source, accepted_at: row.accepted_at,
    privacy_url: row.privacy_url ?? CENTRAL_LEGAL.privacy,
    terms_url: row.terms_url ?? CENTRAL_LEGAL.terms,
  };
}

/** The notice the call page shows. One source, so the hash means something. */
export function voiceNoticeText(): string {
  return MIZAN_PROFILE.privacyNotice;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function voiceNoticeHash(): Promise<string> {
  return sha256Hex(voiceNoticeText());
}

function normalizeSource(source: string | null | undefined): VoiceConsentSource {
  return VOICE_CONSENT_SOURCES.includes(source as VoiceConsentSource) ? source as VoiceConsentSource : "web_call";
}

/**
 * Record one acceptance. Idempotent per (tenant, session): a retried request
 * returns the receipt already stored instead of writing a second one.
 */
export async function recordVoiceConsent(db: D1Database, input: VoiceConsentInput): Promise<VoiceConsentReceipt> {
  if (!TENANT_SLUG.test(input.tenantSlug)) throw new Error("Invalid consent tenant");
  if (!SESSION_ID.test(input.sessionId)) throw new Error("Invalid consent session");
  const locale = typeof input.locale === "string" && LOCALE.test(input.locale) ? input.locale : "ar";
  const source = normalizeSource(input.source);
  const notice = input.noticeText ?? voiceNoticeText();
  const receipt: VoiceConsentReceipt = {
    id: "vc_" + crypto.randomUUID(),
    tenant_slug: input.tenantSlug,
    session_id: input.sessionId,
    notice_version: VOICE_NOTICE_VERSION,
    notice_sha256: await sha256Hex(notice),
    locale,
    source,
    accepted_at: input.acceptedAt ?? Math.floor(Date.now() / 1000),
    privacy_url: CENTRAL_LEGAL.privacy,
    terms_url: CENTRAL_LEGAL.terms,
  };
  const inserted = await db.prepare(`INSERT INTO voice_consent_receipts
    (${COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(tenant_slug, session_id) DO NOTHING`)
    .bind(receipt.id, receipt.tenant_slug, receipt.session_id, receipt.notice_version, receipt.notice_sha256,
      receipt.locale, receipt.source, receipt.accepted_at, receipt.privacy_url, receipt.terms_url).run();
  if (inserted.meta.changes === 1) return receipt;
  const existing = await db.prepare(`SELECT ${COLUMNS} FROM voice_consent_receipts WHERE tenant_slug = ? AND session_id = ?`)
    .bind(input.tenantSlug, input.sessionId).first<ReceiptRow>();
  if (!existing) throw new Error("Consent receipt could not be recorded");
  return view(existing);
}

export async function listVoiceConsentReceipts(db: D1Database, tenantSlug: string, limit = 25): Promise<VoiceConsentReceipt[]> {
  if (!TENANT_SLUG.test(tenantSlug)) throw new Error("Invalid consent tenant");
  const capped = Math.min(Math.max(Math.trunc(limit) || 25, 1), 100);
  const rows = await db.prepare(`SELECT ${COLUMNS} FROM voice_consent_receipts
    WHERE tenant_slug = ? ORDER BY accepted_at DESC, id DESC LIMIT ?`)
    .bind(tenantSlug, capped).all<ReceiptRow>();
  return rows.results.map(view);
}

export async function getVoiceConsentReceipt(db: D1Database, tenantSlug: string, id: string): Promise<VoiceConsentReceipt | null> {
  if (!TENANT_SLUG.test(tenantSlug) || !RECEIPT_ID.test(id)) return null;
  const row = await db.prepare(`SELECT ${COLUMNS} FROM voice_consent_receipts WHERE tenant_slug = ? AND id = ?`)
    .bind(tenantSlug, id).first<ReceiptRow>();
  return row ? view(row) : null;
}
