/**
 * Human handoff lifecycle stages for voice calls.
 *
 * Provider-independent: these stages are recorded durably regardless of any
 * carrier integration. Carrier-leg outcomes (human_connected / transfer_failed)
 * are part of the model so they can be written by a future authenticated
 * bridge, but this package never invents a completed transfer.
 *
 * Callback stages are strictly separate from transfer stages: a callback is
 * never reported as a transfer completion.
 */
export type HandoffStage =
  | 'callback_requested'
  | 'callback_completed'
  | 'transfer_requested'
  | 'transfer_initiated'
  | 'human_connected'
  | 'transfer_failed'
  | 'returned_to_ai';

const CALLBACK_STAGES = new Set<HandoffStage>(['callback_requested', 'callback_completed']);
const TRANSFER_STAGES = new Set<HandoffStage>([
  'transfer_requested',
  'transfer_initiated',
  'human_connected',
  'transfer_failed',
]);

export function isCallbackStage(stage: string): stage is HandoffStage {
  return CALLBACK_STAGES.has(stage as HandoffStage);
}

export function isTransferStage(stage: string): stage is HandoffStage {
  return TRANSFER_STAGES.has(stage as HandoffStage);
}

/** Stages that represent a completed resolution (terminal from the caller's view). */
export const TERMINAL_STAGES = new Set<HandoffStage>([
  'callback_completed',
  'human_connected',
  'transfer_failed',
  'returned_to_ai',
]);

export interface HandoffEventInput {
  db: D1Database;
  tenantSlug: string;
  sessionId: string;
  stage: HandoffStage;
  reason?: string;
  target?: string;
}

export interface HandoffEventResult {
  ok: boolean;
  id?: string;
  error?: string;
}

/**
 * Durably record one handoff lifecycle event for a call session.
 * Never conflates a callback stage with a transfer stage.
 */
export async function recordHandoffEvent(input: HandoffEventInput): Promise<HandoffEventResult> {
  const { db, tenantSlug, sessionId, stage, reason, target } = input;
  const id = crypto.randomUUID();
  try {
    await db.prepare(
      `INSERT INTO call_handoff_events(id, tenant_slug, session_id, stage, reason, target, occurred_at)
       VALUES(?, ?, ?, ?, ?, ?, unixepoch())`
    )
      .bind(id, tenantSlug, sessionId, stage, reason ?? null, target ?? null)
      .run();
    return { ok: true, id };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Human-readable caller-visible status for a handoff stage. */
export function handoffCallerStatus(stage: HandoffStage): string {
  switch (stage) {
    case 'callback_requested':
      return 'تم تسجيل طلب اتصال تلقائي؛ سنتواصل معك لاحقًا.';
    case 'callback_completed':
      return 'تم الإتصال بك من قبل الموظف المختص.';
    case 'transfer_requested':
      return 'جاري تحويل مكالمتك إلى موظف.';
    case 'transfer_initiated':
      return 'جاري تحويل المكالمه.';
    case 'human_connected':
      return 'تم تحويلك إلى موظف.';
    case 'transfer_failed':
      return 'فشل التحويل، يرجى المحاولة مرة أخرى أو طلب اتصال تلقائي.';
    case 'returned_to_ai':
      return 'العودة إلى المساعد.';
    default:
      return 'لا يوجد تحديث.';
  }
}
