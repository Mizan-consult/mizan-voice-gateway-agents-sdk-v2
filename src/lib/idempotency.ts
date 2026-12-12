/** Retry-safe submission identifiers for existing claim columns (no new storage). */

/** Opaque client key: bounded, printable, no whitespace. */
export const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,128}$/u;

/**
 * Deterministic attempt id for one (secret, scope, key) triple. A retry of the
 * same logical submission derives the same id, so the source row's existing
 * claim column can prove the work already started instead of repeating it.
 * Different tenants, resources, keys or secrets never share an id.
 */
export async function idempotentAttempt(secret: string, scope: readonly string[], key: string): Promise<string> {
  if (!secret) throw new Error("A secret is required for idempotent attempts");
  if (!IDEMPOTENCY_KEY.test(key)) throw new Error("Invalid idempotency key");
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(JSON.stringify(["idempotency-v1", ...scope, key])));
  return "idem-" + Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("");
}
