// ============================================================================
// Stored conversation content: retention and deletion
// ============================================================================
// Customer conversations are kept only as long as they serve an operational
// purpose. The window is configurable; the scheduled handler deletes whole
// rows (content and identifiers) past it. This never touches call audio:
// caller microphone audio is not recorded or stored anywhere in this service.
// See docs/PRIVACY-RETENTION.md for the full policy.

import { MEMORY_CLASS_POLICY } from "./workspace-memory";

export interface RetentionEnv {
  DB: D1Database;
  MESSAGE_RETENTION_DAYS?: string;
  EVALUATION_RETENTION_DAYS?: string;
}

export const DEFAULT_MESSAGE_RETENTION_DAYS = 180;
export const MIN_MESSAGE_RETENTION_DAYS = 7;
export const MAX_MESSAGE_RETENTION_DAYS = 3650;

// Evaluation summaries hold no conversation content, so a shorter default is
// safe; the window stays configurable per deployment.
export const DEFAULT_EVALUATION_RETENTION_DAYS = 90;

export function messageRetentionDays(env: RetentionEnv): number {
  const parsed = Number(env.MESSAGE_RETENTION_DAYS);
  if (!Number.isInteger(parsed) || parsed < MIN_MESSAGE_RETENTION_DAYS) return DEFAULT_MESSAGE_RETENTION_DAYS;
  return Math.min(parsed, MAX_MESSAGE_RETENTION_DAYS);
}

export function evaluationRetentionDays(env: RetentionEnv): number {
  const parsed = Number(env.EVALUATION_RETENTION_DAYS);
  if (!Number.isInteger(parsed) || parsed < MIN_MESSAGE_RETENTION_DAYS) return DEFAULT_EVALUATION_RETENTION_DAYS;
  return Math.min(parsed, MAX_MESSAGE_RETENTION_DAYS);
}

// Rows still awaiting a human decision (queued/drafting/review/sending) are
// left alone: deleting them could hide an unresolved customer request or an
// ambiguous provider outcome. Terminal rows are deleted with their content.
//
// Memory expires by category: an explicit expires_at always wins, and rows
// without one expire when their class retention window has passed (legacy
// rows or managed entries with a shorter owner-set window). Tenant knowledge
// and platform policy are managed classes with no automatic window; their
// owner deletes or replaces them explicitly.
const memoryExpirySql = (): string => {
  const windows = Object.entries(MEMORY_CLASS_POLICY).filter(([, policy]) => policy.retentionDays !== null);
  const cases = windows.map(([cls, policy]) => `WHEN '${cls}' THEN ${policy.retentionDays! * 86400}`).join(" ");
  const classes = windows.map(([cls]) => `'${cls}'`).join(",");
  return `DELETE FROM workspace_memory WHERE
    (expires_at IS NOT NULL AND expires_at < unixepoch())
    OR (expires_at IS NULL AND memory_class IN (${classes})
        AND updated_at < unixepoch() - CASE memory_class ${cases} ELSE 0 END)`;
};

const STATEMENTS = (db: D1Database, cutoff: number, evalCutoff: number): Array<[string, D1PreparedStatement]> => [
  ['support_messages', db.prepare('DELETE FROM support_messages WHERE created_at < ?').bind(cutoff)],
  ['voice_chat_messages', db.prepare('DELETE FROM voice_chat_messages WHERE created_at < ?').bind(cutoff)],
  ['messenger_inbox', db.prepare('DELETE FROM messenger_inbox WHERE received_ms < ?').bind(cutoff * 1000)],
  ['customer_messages', db.prepare(`DELETE FROM customer_messages
    WHERE received_at < ? AND state IN ('accepted','closed','uncertain')`).bind(cutoff)],
  // Workspace application records follow the same window. Runs still queued or
  // running are kept (an unresolved execution), and a conversation is removed
  // only after its messages are gone.
  ['workspace_run_events', db.prepare('DELETE FROM workspace_run_events WHERE created_at < ?').bind(cutoff)],
  ['workspace_runs', db.prepare(`DELETE FROM workspace_runs WHERE created_at < ?
    AND state IN ('succeeded','failed','cancelled','interrupted')`).bind(cutoff)],
  ['workspace_messages', db.prepare(`DELETE FROM workspace_messages WHERE created_at < ?
    AND state IN ('complete','cancelled','failed')`).bind(cutoff)],
  ['workspace_conversations', db.prepare(`DELETE FROM workspace_conversations WHERE updated_at < ?
    AND NOT EXISTS (SELECT 1 FROM workspace_messages m WHERE m.conversation_id = workspace_conversations.id)`).bind(cutoff)],
  // Memory with an explicit expiry is removed when it expires; memory without
  // one follows its category window (see memoryExpirySql).
  ['workspace_memory', db.prepare(memoryExpirySql())],
  // Evaluation summaries hold aggregate metrics only and follow their own
  // configurable window (EVALUATION_RETENTION_DAYS).
  ['agent_quality_evaluations', db.prepare('DELETE FROM agent_quality_evaluations WHERE created_at < ?').bind(evalCutoff)],
];

export async function cleanupMessageRetention(env: RetentionEnv): Promise<{days: number; deleted: Record<string, number>}> {
  const days = messageRetentionDays(env);
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  const evalCutoff = Math.floor(Date.now() / 1000) - evaluationRetentionDays(env) * 86400;
  const deleted: Record<string, number> = {};
  for (const [table, statement] of STATEMENTS(env.DB, cutoff, evalCutoff)) {
    try {
      const result = await statement.run();
      deleted[table] = Number(result?.meta?.changes) || 0;
    } catch {
      // Older deployments may not have every optional table yet.
    }
  }
  return {days, deleted};
}
