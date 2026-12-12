// Shared delivery-state rules for owner-approved replies on the legacy Meta
// inboxes (messenger_inbox / whatsapp_inbox).
//
// Explicit states kept in the inbox `state` column:
//   open       received, no reply approved yet
//   sending    claimed by one attempt; the provider request is in flight
//   accepted   provider returned a delivery receipt
//   retry      definite provider failure, nothing was delivered, safe to retry
//   uncertain  ambiguous result (timeout, 5xx, no receipt); reconcile in the
//              provider inbox instead of sending a possible duplicate
//   failed     permanent provider rejection; the reply must be revised
// Legacy "check_delivery" rows are normalized to uncertain by recovery.
export type MetaDeliveryState = 'sending' | 'accepted' | 'retry' | 'uncertain' | 'failed';

export function classifyMetaFailure(status: number | null): 'retry' | 'uncertain' | 'failed' {
  if (status === null) return 'uncertain';
  if (status === 429 || status === 401 || status === 403) return 'retry';
  if (status >= 500) return 'uncertain';
  return 'failed';
}

// Only provider error codes are kept: never the message, token or request body.
export function providerErrorDetail(body: unknown) {
  const error = body && typeof body === 'object' ? (body as {error?: Record<string, unknown>}).error : null;
  const code = Number(error?.code);
  const subcode = Number(error?.error_subcode ?? error?.subcode);
  return {
    ...(Number.isSafeInteger(code) ? {code} : {}),
    ...(Number.isSafeInteger(subcode) ? {error_subcode: subcode} : {}),
  };
}

// Queue/Worker crashes can leave a claimed reply in "sending" forever. The
// claim stores its start time in delivery_id ("claim:<epoch-ms>"); after the
// send window such a row is marked uncertain: never resent automatically, but
// truthful and visible. Legacy "check_delivery" rows are normalized too.
export async function recoverMetaOutbound(db: D1Database) {
  for (const table of ['messenger_inbox','whatsapp_inbox']) {
    try {
      await db.prepare(`UPDATE ${table} SET state='uncertain',delivery_id=NULL
        WHERE (state='sending' AND COALESCE(CAST(substr(delivery_id,7) AS INTEGER),0)<?) OR state='check_delivery'`)
        .bind(Date.now()-120000).run();
    } catch (error) {
      // One missing legacy table must not block the other channel's recovery.
      console.warn('meta_outbound_recovery_unavailable', {table});
    }
  }
}
