import { recordCallEvidence } from './glassbox-events';
import type { BackgroundMessage } from '../agent';
import { callEventId } from './background-outbox';
import { redactPII } from './crypto';
import {updateCallSessionOutcome} from "./conversation-manager/db";
import {settleCallContact} from "./private-contact";
import {syncSessionContact} from './zoho/api';
import {releaseVoiceCall} from './voice-access';
import {processLearningObservation} from './learning-observation';

export async function processBackgroundMessage(msg: Exclude<BackgroundMessage, {type: 'customer_message' | 'company_task'}>, env: {DB:D1Database; CONTACT_ENC_KEY?:string; LEARNING_OBSERVATION_TENANT?:string}): Promise<void> {
  if (msg.type === 'observe_learning') return processLearningObservation(env,msg);
  const eventId = callEventId(msg);
  const now = Math.floor(Date.now()/1000);
  const occurredAt = Number.isSafeInteger(msg.occurredAt) && msg.occurredAt! > 0 ? Math.min(now,msg.occurredAt!) : now;
  let mutation: D1PreparedStatement;
  switch (msg.type) {
    case 'record_turn':
      mutation = env.DB.prepare(`INSERT INTO call_turns
        (id,session_id,tenant_slug,turn_index,speaker,transcript_redacted,latency_ms,created_at)
        SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM background_events WHERE event_id = ?)`)
        .bind(eventId,msg.sessionId,msg.tenantSlug,msg.turnIndex ?? 0,msg.speaker ?? 'caller',redactPII(msg.transcript ?? ''),msg.latencyMs ?? null,occurredAt,eventId);
      break;
    case 'record_usage':
      mutation = env.DB.prepare(`INSERT INTO tenant_usage (tenant_slug,metric,value,recorded_at)
        SELECT ?, 'call_count', 1, ? WHERE NOT EXISTS (SELECT 1 FROM background_events WHERE event_id = ?)`)
        .bind(msg.tenantSlug,occurredAt,eventId);
      break;
    case 'end_session':
      mutation = env.DB.prepare(`UPDATE call_sessions SET call_status = 'completed', ended_at = MAX(started_at,?)
        WHERE id = ? AND tenant_slug = ? AND ended_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM background_events WHERE event_id = ?)`)
        .bind(occurredAt,msg.sessionId,msg.tenantSlug,eventId);
      break;
    default: throw new Error('Unknown background event');
  }
  // D1 batch is transactional. A crash cannot leave the write without its dedupe marker.
  const measurements = msg.type === "record_turn" && msg.speaker === "agent" && Number.isFinite(msg.firstAudioMs) && msg.firstAudioMs! >= 0 && msg.firstAudioMs! <= 120000
    ? [env.DB.prepare(`INSERT OR IGNORE INTO voice_audio_measurements (turn_id, tenant_slug, latency_ms, created_at)
        SELECT id, tenant_slug, ?, ? FROM call_turns WHERE id = ? AND tenant_slug = ?`).bind(msg.firstAudioMs, occurredAt, eventId, msg.tenantSlug)]
    : [];
  const markEvent = env.DB.prepare("INSERT OR IGNORE INTO background_events (event_id) VALUES (?)").bind(eventId);
  try {
    await env.DB.batch([mutation, ...measurements, markEvent]);
  } catch (error) {
    if (!measurements.length || !/no such table: (?:main\.)?voice_audio_measurements\b/i.test(String(error))) throw error;
    // Keep transcript and dedupe writes atomic while the measurement migration rolls out.
    await env.DB.batch([mutation, markEvent]);
  }
  // Redelivery also repairs capacity when the dedupe marker already exists.
  if (msg.type === 'end_session') {
    await releaseVoiceCall(env.DB, msg.tenantSlug, msg.sessionId, occurredAt);
    if (msg.outcome) await updateCallSessionOutcome(env.DB, msg.sessionId, msg.tenantSlug, msg.outcome, true);
    const contactKey=env.CONTACT_ENC_KEY;
    // Capacity is already released. Run evidence and contact/provider settlement
    // independently: a provider preflight outage must not suppress local evidence.
    const results=await Promise.allSettled([
      (async()=>{
        const marker=await env.DB.prepare('SELECT processed_at FROM background_events WHERE event_id=?').bind(eventId).first<{processed_at:number}>();
        if(!marker)throw Error('missing close marker');
        await recordCallEvidence(env.DB,msg.tenantSlug,msg.sessionId,eventId,marker.processed_at);
      })(),
      (async()=>{
        if(!contactKey)return;
        await settleCallContact(env.DB,msg.tenantSlug,msg.sessionId,contactKey,occurredAt);
        const sync=await syncSessionContact({DB:env.DB,CONTACT_ENC_KEY:contactKey},msg.tenantSlug,msg.sessionId);
        if(sync?.status==='pending'&&!sync.replayed)console.warn('zoho_auto_sync_pending',msg.tenantSlug,msg.sessionId,sync.error??'reconciliation_required');
      })()
    ]);
    if(results.some(result=>result.status==='rejected'))throw Error('call_close_followup_incomplete');
  }
}
