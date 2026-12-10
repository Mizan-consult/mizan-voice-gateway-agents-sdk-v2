import type { BackgroundMessage } from '../agent';
import { encryptPII, decryptPII } from './crypto';

export type CallJob=Exclude<BackgroundMessage,{type:'customer_message'|'observe_learning'|'company_task'}>;
type Env={DB:D1Database;CONTACT_ENC_KEY:string;BACKGROUND_QUEUE:Queue<BackgroundMessage>};
const LIMIT=12;
export function callEventId(job:CallJob) {
  return job.eventId ?? `${job.type}:${job.tenantSlug}:${job.sessionId}:${job.type==='record_turn'?`${job.turnIndex??0}:${job.speaker??'caller'}`:''}`;
}
export function isCallJob(job:BackgroundMessage):job is CallJob {
  return job.type==='record_turn'||job.type==='end_session'||job.type==='record_usage';
}
export async function stageCallJob(env:Env,job:CallJob) {
  const eventId=callEventId(job);
  const body={...job,eventId,occurredAt:job.occurredAt??Math.floor(Date.now()/1000)};
  const payload=await encryptPII(JSON.stringify(body),env);
  await env.DB.prepare(`INSERT OR IGNORE INTO voice_background_outbox(event_id,tenant_slug,session_id,event_type,payload_enc)
    VALUES(?,?,?,?,?)`).bind(eventId,job.tenantSlug,job.sessionId,job.type,payload).run();
  return body;
}
// Called in waitUntil for turns; close-time writes do not delay live audio.
export async function enqueueCallJob(env:Env,job:CallJob) {
  let body={...job,eventId:callEventId(job),occurredAt:job.occurredAt??Math.floor(Date.now()/1000)};
  try { body=await stageCallJob(env,body); }
  catch { console.error('voice_outbox_stage_failed',{type:job.type}); }
  // Keep the existing queue available even during a D1 outage or migration rollout.
  try { await env.BACKGROUND_QUEUE.send(body); }
  catch { console.error('voice_queue_send_failed',{type:job.type}); }
}
export async function finishCallJob(env:Env,job:CallJob) {
  await env.DB.prepare('DELETE FROM voice_background_outbox WHERE event_id=? AND tenant_slug=? AND session_id=? AND event_type=?')
    .bind(callEventId(job),job.tenantSlug,job.sessionId,job.type).run();
}
export async function recoverCallJobs(env:Env) {
  const {results}=await env.DB.prepare(`SELECT event_id,tenant_slug,session_id,event_type,recovery_attempts
    FROM voice_background_outbox WHERE next_attempt_at<=unixepoch() AND recovery_attempts<?
    ORDER BY CASE WHEN event_type='end_session' THEN 0 WHEN event_type='record_usage' THEN 1 ELSE 2 END,next_attempt_at,created_at LIMIT 25`)
    .bind(LIMIT).all<{event_id:string;tenant_slug:string;session_id:string;event_type:string;recovery_attempts:number}>();
  for(const row of results) {
    // Compare-and-set before send; overlapping crons cannot both claim the same attempt.
    const delay=Math.min(3600,300*2**Math.min(row.recovery_attempts,4));
    const claim=await env.DB.prepare(`UPDATE voice_background_outbox SET recovery_attempts=recovery_attempts+1,next_attempt_at=unixepoch()+?
      WHERE event_id=? AND recovery_attempts=? AND next_attempt_at<=unixepoch() RETURNING payload_enc`)
      .bind(delay,row.event_id,row.recovery_attempts).first<{payload_enc:string}>();
    if(!claim)continue;
    try {
      const job=JSON.parse(await decryptPII(claim.payload_enc,env)) as BackgroundMessage;
      if(!isCallJob(job)||callEventId(job)!==row.event_id||job.tenantSlug!==row.tenant_slug||
        job.sessionId!==row.session_id||job.type!==row.event_type)throw Error('invalid outbox identity');
      await env.BACKGROUND_QUEUE.send(job);
    }catch { console.error('voice_outbox_recovery_failed',{type:row.event_type}); }
    if(row.recovery_attempts+1===LIMIT) console.error('voice_outbox_review_if_unresolved',{type:row.event_type});
  }
}
