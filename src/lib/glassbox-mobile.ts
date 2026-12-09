// Read-only projection of authenticated Mobile Gateway evidence. Never read
// free-form device detail/outcome, caller audio, device secrets or raw IP keys.
import { ONLINE_WINDOW_SECONDS } from './voice-devices';

type Admission={channel:'cellular'|'browser';device_id:string|null};
type Device={id:string;status:string;last_seen_at:number|null;last_heartbeat_at:number|null;audio_ready:number|null;active_for_call:number};
type DeviceEvent={type:string;created_at:number;callback_reviewed_at:number|null};
const types=['call_missed','call_answered','call_ended','provider_error','handoff_requested','audio_ready','audio_unavailable','gateway_state','call_outcome','gateway_fallback'] as const;
type Outcome={end_reason:string|null;handed_off:number|null;total_turns:number|null;intent_resolved:number|null;llm_errors:number|null};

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
 if(!deviceId)return {channel,source,device:null,events:null,events_status:'unavailable',server_outcome:null,human_transfer:'not_verified'};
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
  outcome=await db.prepare(`SELECT CASE WHEN end_reason IN ('handoff','completed','caller_hung_up') THEN end_reason ELSE NULL END AS end_reason,
   handed_off,total_turns,intent_resolved,llm_errors FROM call_sessions WHERE tenant_slug=? AND id=?`).bind(slug,session).first<Outcome>();
 }catch{/* outcome migration unavailable */}
 const now=Math.floor(Date.now()/1000);
 return {channel,source,device:device?{id:device.id,status:device.status==='active'?'active':device.status==='revoked'?'revoked':'unknown',
  last_seen_at:device.last_seen_at,last_heartbeat_at:device.last_heartbeat_at,
  online:device.status==='active'&&device.last_seen_at!==null&&device.last_seen_at>now-ONLINE_WINDOW_SECONDS,
  audio_ready:device.audio_ready===null?null:device.audio_ready===1,active_for_call:device.active_for_call===1,
  observed_at:now}:null,events:events?.slice(0,200)??null,
  events_status:events===null?'unavailable':events.length>200?'truncated':'available',
  server_outcome:outcome?{end_reason:outcome.end_reason==='handoff'?'human_requested_not_transferred':outcome.end_reason==='completed'?'agent_reported_completed':outcome.end_reason==='caller_hung_up'?'caller_hung_up':null,
   human_requested:outcome.handed_off===null?null:outcome.handed_off===1,turns:outcome.total_turns,intent_resolved:outcome.intent_resolved===null?null:outcome.intent_resolved===1,llm_errors:outcome.llm_errors}:null,
  human_transfer:'not_implemented'};
}
