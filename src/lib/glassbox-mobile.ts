// Read-only projection of authenticated Mobile Gateway evidence. Never read
// free-form device detail/outcome, caller audio, device secrets or raw IP keys.
import { ONLINE_WINDOW_SECONDS } from './voice-devices';

type Admission={channel:'cellular'|'browser';device_id:string|null};
type Device={id:string;status:string;last_seen_at:number|null;last_heartbeat_at:number|null;audio_ready:number|null;active_for_call:number};
type DeviceEvent={type:string;created_at:number;callback_reviewed_at:number|null};
const types=['call_missed','call_answered','call_ended','provider_error','handoff_requested','audio_ready','audio_unavailable','gateway_state','call_outcome','gateway_fallback'] as const;
type Outcome={call_status:string|null;end_reason:string|null;handed_off:number|null;total_turns:number|null;intent_resolved:number|null;llm_errors:number|null};
type OutcomeState='completed'|'failed'|'callback'|'transfer'|'caller_hung_up'|'unknown';
type OutcomeBasis='server_session'|'device_events'|'server_and_device'|'unavailable'|'conflicting_sources';

// Classification is intentionally conservative:
// - completed means only that the server session ended with end_reason=completed.
//   It never proves a business action or external record was created.
// - failed covers abandoned sessions or explicit failure evidence, never a normal hangup.
// - callback covers handoff requests and operator callback review only; it is not a transfer.
// - transfer is reserved for verified live-transfer evidence. The current gateway
//   has no live transfer, so transfer_status is not_implemented and no transfer is inferred.
function classifyOutcome(channel:string,source:string,outcome:Outcome|null,events:DeviceEvent[]|null){
 const common={transfer_status:'not_implemented' as const,transfer_verified:false as const,business_action_verified:false as const};
 if(channel==='conflict'||source==='conflicting_sources'){
  return {state:'unknown' as const,basis:'conflicting_sources' as const,callback_requested:null,...common};
 }
 if(!outcome&&events===null){
  return {state:'unknown' as const,basis:'unavailable' as const,callback_requested:null,...common};
 }
 const eventTypes=new Set((events??[]).map(event=>event.type));
 const deviceCallback=eventTypes.has('handoff_requested');
 const serverCallback=outcome?outcome.handed_off===1||outcome.end_reason==='handoff':null;
 let callbackRequested:boolean|null=null;
 if(serverCallback===true||deviceCallback)callbackRequested=true;
 else if(outcome)callbackRequested=false;
 const basis:OutcomeBasis=outcome&&events?'server_and_device':outcome?'server_session':'device_events';
 if(callbackRequested===true){
  return {state:'callback' as const,basis,callback_requested:true,...common};
 }
 if(outcome&&(outcome.call_status==='abandoned'||outcome.end_reason==='failed'||outcome.end_reason==='error')){
  return {state:'failed' as const,basis,callback_requested:callbackRequested,...common};
 }
 if(eventTypes.has('provider_error')){
  return {state:'failed' as const,basis,callback_requested:callbackRequested,...common};
 }
 if(outcome&&outcome.call_status==='completed'&&outcome.end_reason==='completed'){
  return {state:'completed' as const,basis,callback_requested:callbackRequested,...common};
 }
 if(outcome&&outcome.end_reason==='caller_hung_up'){
  return {state:'caller_hung_up' as const,basis,callback_requested:callbackRequested,...common};
 }
 return {state:'unknown' as const,basis,callback_requested:callbackRequested,...common};
}

export async function mobileCallEvidence(db:D1Database,slug:string,session:string){
 let admission:Admission|null=null;
 try{
  admission=await db.prepare(`SELECT CASE WHEN ip_key LIKE 'device:%' THEN 'cellular' ELSE 'browser' END AS channel,
 CASE WHEN ip_key LIKE 'device:%' THEN substr(ip_key,8) ELSE NULL END AS device_id
 FROM voice_admissions WHERE tenant_slug=? AND session_id=?`).bind(slug,session).first<Admission>();
 }catch{/* unavailable source */}
 // Device event ingress verifies admission, tenant and device before insert.
 // Admissions expire earlier than device events; use surviving linked events
 // but do not infer browser from a missing admission or a missing device event.
 let eventDevices:string[]|null=null;
 try{
  eventDevices=(await db.prepare(`SELECT DISTINCT e.device_id FROM voice_device_events e
   JOIN voice_devices d ON d.id=e.device_id AND d.tenant_slug=e.tenant_slug
   WHERE e.tenant_slug=? AND e.session_id=? LIMIT 2`).bind(slug,session).all<{device_id:string}>()).results.map(x=>x.device_id);
 }catch{/* old or missing schema; coverage remains unknown */}
 const conflict=(eventDevices?.length??0)>1||
  !!(eventDevices?.length&&admission&&(admission.channel!=='cellular'||eventDevices[0]!==admission.device_id));
 const channel=conflict?'conflict':admission?.channel??(eventDevices?.length===1?'cellular':'unknown');
 const source=conflict?'conflicting_sources':admission?'admission':eventDevices?.length===1?'linked_device_event':'unavailable';
 const deviceId=channel==='cellular'?(admission?.device_id??eventDevices?.[0]):null;
 if(!deviceId){
  const classification=classifyOutcome(channel,source,null,null);
  return {channel,source,device:null,events:null,events_status:'unavailable',server_outcome:null,
   outcome_classification:classification,human_transfer:'not_verified'};
 }
 let device:Device|null=null,events:DeviceEvent[]|null=null,outcome:Outcome|null=null;
 try{
  device=await db.prepare(`SELECT id,status,last_seen_at,last_heartbeat_at,audio_ready,
   CASE WHEN active_session_id=? THEN 1 ELSE 0 END AS active_for_call
   FROM voice_devices WHERE tenant_slug=? AND id=?`).bind(session,slug,deviceId).first<Device>();
 }catch{/* independently report unavailable */}
 try{
  events=(await db.prepare(`SELECT e.type,e.created_at,review.created_at AS callback_reviewed_at
   FROM voice_device_events e JOIN voice_devices d ON d.id=e.device_id AND d.tenant_slug=e.tenant_slug
   LEFT JOIN voice_device_events review ON e.type='handoff_requested' AND review.id='/callback-reviewed/'||e.id
    AND review.tenant_slug=e.tenant_slug AND review.device_id=e.device_id AND review.type='callback_reviewed'
   WHERE e.tenant_slug=? AND e.session_id=? AND e.device_id=?
    AND e.type IN (?,?,?,?,?,?,?,?,?,?)
   ORDER BY e.created_at,e.id LIMIT 201`).bind(slug,session,deviceId,...types).all<DeviceEvent>()).results;
 }catch{/* no false zero */}
 try{
  outcome=await db.prepare(`SELECT call_status,
   CASE WHEN end_reason IN ('handoff','completed','caller_hung_up','failed','error') THEN end_reason ELSE NULL END AS end_reason,
   handed_off,total_turns,intent_resolved,llm_errors FROM call_sessions WHERE tenant_slug=? AND id=?`).bind(slug,session).first<Outcome>();
 }catch{/* outcome migration unavailable */}
 const now=Math.floor(Date.now()/1000);
 const classification=classifyOutcome(channel,source,outcome,events);
 return {channel,source,device:device?{id:device.id,status:device.status==='active'?'active':device.status==='revoked'?'revoked':'unknown',
  last_seen_at:device.last_seen_at,last_heartbeat_at:device.last_heartbeat_at,
  online:device.status==='active'&&device.last_seen_at!==null&&device.last_seen_at>now-ONLINE_WINDOW_SECONDS,
  audio_ready:device.audio_ready===null?null:device.audio_ready===1,active_for_call:device.active_for_call===1,
  observed_at:now}:null,events:events?.slice(0,200)??null,
  events_status:events===null?'unavailable':events.length>200?'truncated':'available',
  server_outcome:outcome?{end_reason:outcome.end_reason==='handoff'?'human_requested_not_transferred':outcome.end_reason==='completed'?'agent_reported_completed':outcome.end_reason==='caller_hung_up'?'caller_hung_up':outcome.end_reason==='failed'||outcome.end_reason==='error'?'failed':null,
   human_requested:outcome.handed_off===null?null:outcome.handed_off===1,turns:outcome.total_turns,intent_resolved:outcome.intent_resolved===null?null:outcome.intent_resolved===1,llm_errors:outcome.llm_errors}:null,
  outcome_classification:classification,human_transfer:'not_implemented'};
}
