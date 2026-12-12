// ============================================================================
// Stored conversation content: retention and deletion
// ============================================================================
// Customer conversations are kept only as long as they serve an operational
// purpose. The window is configurable; the scheduled handler deletes whole
// rows (content and identifiers) past it. This never touches call audio:
// caller microphone audio is not recorded or stored anywhere in this service.
// See docs/PRIVACY-RETENTION.md for the full policy.

export interface RetentionEnv {
  DB: D1Database;
  MESSAGE_RETENTION_DAYS?: string;
}

export const DEFAULT_MESSAGE_RETENTION_DAYS = 180;
export const MIN_MESSAGE_RETENTION_DAYS = 7;
export const MAX_MESSAGE_RETENTION_DAYS = 3650;

export function messageRetentionDays(env: RetentionEnv): number {
  const parsed = Number(env.MESSAGE_RETENTION_DAYS);
  if (!Number.isInteger(parsed) || parsed < MIN_MESSAGE_RETENTION_DAYS) return DEFAULT_MESSAGE_RETENTION_DAYS;
  return Math.min(parsed, MAX_MESSAGE_RETENTION_DAYS);
}

// Rows still awaiting a human decision (queued/drafting/review/sending) are
// left alone: deleting them could hide an unresolved customer request or an
// ambiguous provider outcome. Terminal rows are deleted with their content.
const STATEMENTS = (db: D1Database, cutoff: number): Array<[string, D1PreparedStatement]> => [
  ['support_messages', db.prepare('DELETE FROM support_messages WHERE created_at < ?').bind(cutoff)],
  ['voice_chat_messages', db.prepare('DELETE FROM voice_chat_messages WHERE created_at < ?').bind(cutoff)],
  ['messenger_inbox', db.prepare('DELETE FROM messenger_inbox WHERE received_ms < ?').bind(cutoff * 1000)],
  ['customer_messages', db.prepare(`DELETE FROM customer_messages
    WHERE received_at < ? AND state IN ('accepted','closed','uncertain')`).bind(cutoff)],
];

export async function cleanupMessageRetention(env: RetentionEnv): Promise<{days: number; deleted: Record<string, number>}> {
  const days = messageRetentionDays(env);
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  const deleted: Record<string, number> = {};
  for (const [table, statement] of STATEMENTS(env.DB, cutoff)) {
    try {
      const result = await statement.run();
      deleted[table] = Number(result?.meta?.changes) || 0;
    } catch {
      // Older deployments may not have every optional table yet.
    }
  }
  return {days, deleted};
}
