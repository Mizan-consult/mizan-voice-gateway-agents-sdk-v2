// ============================================================================
// Mizan Voice Gateway — AES-GCM 256-bit PII Encryption
// ============================================================================
// Used for encrypting caller_name and caller_phone in call_sessions.
// One technical protection; encryption alone does not establish legal compliance.
// CONTACT_ENC_KEY accepts a 32-byte key encoded as base64 or 64 hexadecimal digits.

/**
 * Encrypt plaintext using AES-GCM 256-bit.
 * Returns base64(IV || ciphertext) — IV is 12 bytes prepended.
 */
export async function encryptPII(
  plaintext: string,
  env: { CONTACT_ENC_KEY: string }
): Promise<string> {
  const key = await importKey(env.CONTACT_ENC_KEY);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const enc = new TextEncoder();

  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    enc.encode(plaintext)
  );

  // Combine IV + ciphertext
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);

  return btoa(String.fromCharCode(...combined));
}

/**
 * Decrypt AES-GCM 256-bit encrypted data.
 * Input is base64(IV || ciphertext).
 */
export async function decryptPII(
  encrypted: string,
  env: { CONTACT_ENC_KEY: string }
): Promise<string> {
  const key = await importKey(env.CONTACT_ENC_KEY);
  const combined = Uint8Array.from(atob(encrypted), (c) => c.charCodeAt(0));

  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    ciphertext
  );

  return new TextDecoder().decode(decrypted);
}

// ---------------------------------------------------------------------------
// Central PII redaction
// ---------------------------------------------------------------------------
// Applied before storage, logs, traces and tool delegation. Structured
// identifiers are recognized by format and, where possible, by checksum
// (IBAN mod-97, card Luhn) so that look-alike numbers are not silently
// treated as sensitive. This is not a complete PII detector: names and
// free-form identifiers still rely on the caller-specific privacy guards.

const IBAN_LENGTHS: Record<string, number> = {
  EG: 29, SA: 24, AE: 23, QA: 29, KW: 30, BH: 22, JO: 30, LB: 28, PS: 29, IQ: 23, OM: 23, YE: 30,
  GB: 22, DE: 22, FR: 27, IT: 27, ES: 24, NL: 18, TR: 26, MA: 28, DZ: 26, TN: 24, SD: 18, LY: 25,
};
const IBAN_CANDIDATE = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?:[ \t-]?[A-Z0-9]{4}){2,7}(?:[ \t-]?[A-Z0-9]{1,4})?(?![A-Za-z0-9])/gu;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;
const NATIONAL_ID = /(?<!\d)\d(?:[\s().-]*\d){13}(?!\d)/gu;
const CARD_CANDIDATE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/gu;
const PASSPORT = /(?:passport(?:\s+(?:no|number|#))?|travel\s+document|جواز(?:\s+السفر)?|باسبور|رقم\s+الجواز)\s*(?:no\.?|number|رقم)?\s*[:#-]?\s*[A-Z]{0,2}\d{6,9}(?!\d)/giu;
const EGYPTIAN_MOBILE = /(?<!\d)(?:\+?2[\s().-]*)?0[\s().-]*1[\s().-]*[0125](?:[\s().-]*\d){8}(?!\d)/gu;
const INTERNATIONAL_EGYPTIAN_MOBILE = /(?<!\d)(?:\+|00)2[\s().-]*0[\s().-]*1[\s().-]*[0125](?:[\s().-]*\d){8}(?!\d)/gu;
const EGYPTIAN_LANDLINE = /(?<!\d)0[2-8](?:[\s().-]*\d){7,9}(?!\d)/gu;
const INTERNATIONAL_PHONE = /(?<!\d)(?:\+|00)[1-9](?:[\s().-]*\d){7,14}(?!\d)/gu;

function ibanValid(raw: string): boolean {
  const compact = raw.replace(/[ \t-]/gu, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/u.test(compact)) return false;
  const country = compact.slice(0, 2);
  const expected = IBAN_LENGTHS[country];
  if (expected && compact.length !== expected) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const character of rearranged) {
    const value = /\d/u.test(character) ? character : String(character.charCodeAt(0) - 55);
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

function luhnValid(raw: string): boolean {
  const digits = raw.replace(/\D/gu, "");
  // 14 digits is the Egyptian national ID length and no common card length;
  // the leading digit of a payment card is a network digit 2-6.
  if (digits.length === 14 || !/^[2-6]/u.test(digits)) return false;
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function redactCard(match: string): string {
  if (luhnValid(match)) return "[بطاقة بنكية]";
  // A greedy match can swallow adjacent digits (for example an expiry date
  // written after the card). For grouped numbers, recover the longest valid
  // card prefix instead of dropping the card entirely.
  if (!/[ -]/u.test(match)) return match;
  const digitPositions = [...match.matchAll(/\d/gu)].map(entry => entry.index as number);
  for (let length = Math.min(19, digitPositions.length) - 1; length >= 13; length--) {
    const end = digitPositions[length - 1] + 1;
    if (luhnValid(match.slice(0, end))) return "[بطاقة بنكية]" + match.slice(end);
  }
  return match;
}

/**
 * Redact PII from text before storage, logging, tracing or tool delegation.
 * Covers emails, national IDs, passports, IBANs, bank cards (Luhn), Egyptian
 * mobile and landline numbers, and international phone numbers.
 */
export function redactPII(text: string): string {
  if (typeof text !== "string" || !text) return "";
  // Normalize Arabic-Indic and Persian digits before matching formatted numbers.
  const normalized = text.replace(/[٠-٩۰-۹]/gu, c => String(c.charCodeAt(0) - (c <= "٩" ? 0x660 : 0x6f0)));
  return normalized
    .replace(EMAIL, "[بريد إلكتروني]")
    .replace(IBAN_CANDIDATE, match => ibanValid(match) ? "[IBAN]" : match)
    .replace(CARD_CANDIDATE, redactCard)
    .replace(INTERNATIONAL_EGYPTIAN_MOBILE, "[رقم موبايل]")
    .replace(INTERNATIONAL_PHONE, "[رقم هاتف]")
    .replace(NATIONAL_ID, "[رقم قومي]")
    .replace(PASSPORT, "[جواز سفر]")
    .replace(EGYPTIAN_MOBILE, "[رقم موبايل]")
    .replace(EGYPTIAN_LANDLINE, "[رقم هاتف]");
}

// ---------------------------------------------------------------------------
// Internal: Import the existing AES-GCM key without changing its key material.
// ---------------------------------------------------------------------------

async function importKey(base64Key: string): Promise<CryptoKey> {
  if (typeof base64Key !== "string") throw new Error("CONTACT_ENC_KEY is not configured");
  const encoded = base64Key.trim();
  let rawKey: Uint8Array;
  if (/^[a-f0-9]{64}$/iu.test(encoded)) {
    rawKey = Uint8Array.from(encoded.match(/../g)!, byte => parseInt(byte, 16));
  } else {
    try { rawKey = Uint8Array.from(atob(encoded), c => c.charCodeAt(0)); }
    catch { throw new Error("CONTACT_ENC_KEY must encode a 32-byte AES key"); }
  }
  if (rawKey.length !== 32) throw new Error("CONTACT_ENC_KEY must encode a 32-byte AES key");
  return crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}
