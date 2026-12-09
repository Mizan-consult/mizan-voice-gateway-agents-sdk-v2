import { pcm16ToWav } from './tts/wav';
import type { TtsProviderId } from './tts/types';

type Env={DB:D1Database;AUDIO_BUCKET?:R2Bucket};
type Clip={id:string;mime:string;created_at:number;sequence:number};
const MAX_BYTES=2*1024*1024, RETENTION=7*86400;
const safe=(v:string)=>/^[A-Za-z0-9_-]{1,128}$/.test(v);
const key=(slug:string,session:string,id:string)=>'glassbox-tts/'+slug+'/'+session+'/'+id;
// Only frames handed to the outgoing TTS transport, never microphone input.
export class TtsOutputCapture {
 private frames:ArrayBuffer[]=[];
 private size=0;
 private invalid=false;
 private provider:TtsProviderId|null=null;
 private constructor(private env:Env,private slug:string,private session:string,private id:string){}
 // Reserve the chronological speech-part index before any frame is copied.
 // Missing schema, disabled policy or absent bucket all fail closed for capture.
 static async start(env:Env,slug:string,session:string):Promise<TtsOutputCapture|null>{
  if(!env.AUDIO_BUCKET||!safe(slug)||!safe(session))return null;
  const id=crypto.randomUUID(),now=Math.floor(Date.now()/1000);
  const result=await env.DB.prepare(`INSERT INTO glassbox_tts_clips(id,tenant_slug,session_id,mime,sequence,created_at,expires_at,state)
   SELECT ?,?,?, 'audio/wav',COALESCE(MAX(sequence),0)+1,?,?,'pending'
   FROM glassbox_tts_clips WHERE tenant_slug=? AND session_id=?
   HAVING COUNT(*)<32 AND EXISTS(SELECT 1 FROM glassbox_tts_policy p JOIN tenants t ON t.slug=p.tenant_slug JOIN call_sessions c ON c.tenant_slug=p.tenant_slug WHERE p.tenant_slug=? AND p.enabled=1 AND t.status<>'suspended' AND c.id=?)`).bind(id,slug,session,now,now+RETENTION,slug,session,slug,session).run();
  return result.meta.changes?new TtsOutputCapture(env,slug,session,id):null;
 }
 add(frame:ArrayBuffer,provider:TtsProviderId){
  if(!this.env.AUDIO_BUCKET||this.invalid||provider==='library')return;
  if(!frame.byteLength||this.size+frame.byteLength>MAX_BYTES||(this.provider&&this.provider!==provider)){this.invalid=true;this.frames=[];return;}
  this.provider=provider;this.size+=frame.byteLength;this.frames.push(frame.slice(0));
 }
 private pack():{body:ArrayBuffer;mime:string}|null {
  if(this.invalid||!this.frames.length)return null;
  const views=this.frames.map(f=>new DataView(f));
  const tag=(v:DataView,o:number,t:string)=>v.byteLength>=o+t.length&&[...t].every((c,i)=>v.getUint8(o+i)===c.charCodeAt(0));
  const wav=views.every(v=>v.byteLength>=44&&tag(v,0,'RIFF')&&tag(v,8,'WAVE')&&tag(v,12,'fmt ')&&v.getUint32(16,true)===16&&v.getUint16(20,true)===1&&v.getUint16(34,true)===16&&tag(v,36,'data')&&v.getUint32(40,true)===v.byteLength-44);
  if(wav){
   const rate=views[0].getUint32(24,true),channels=views[0].getUint16(22,true);
   if(rate<8000||rate>96000||![1,2].includes(channels)||!views.every(v=>v.getUint32(24,true)===rate&&v.getUint16(22,true)===channels&&(v.byteLength-44)%(2*channels)===0))return null;
   const pcm=new Uint8Array(this.size-44*views.length);let offset=0;
   for(const f of this.frames){const data=new Uint8Array(f,44);pcm.set(data,offset);offset+=data.length;}
   return {body:pcm16ToWav(pcm,rate,channels),mime:'audio/wav'};
  }
  if(views.length===1&&(tag(views[0],0,'ID3')||(views[0].byteLength>=2&&views[0].getUint8(0)===255&&(views[0].getUint8(1)&224)===224))&&this.provider==='elevenlabs')return {body:this.frames[0],mime:'audio/mpeg'};
  return null;
 }
 async persist(){
  const bucket=this.env.AUDIO_BUCKET;
  if(!bucket)return;
  const discard=()=>this.env.DB.prepare("DELETE FROM glassbox_tts_clips WHERE id=? AND tenant_slug=? AND session_id=? AND state='pending'").bind(this.id,this.slug,this.session).run();
  const clip=this.pack();
  if(!clip){await discard();return;}
  const objectKey=key(this.slug,this.session,this.id);
  // Recheck authorization immediately before uploading. A policy revoked
  // during speech prevents new persistence; reads also recheck policy.
  const permitted=await this.env.DB.prepare(`UPDATE glassbox_tts_clips SET mime=?
   WHERE id=? AND tenant_slug=? AND session_id=? AND state='pending' AND expires_at>unixepoch()
   AND EXISTS(SELECT 1 FROM glassbox_tts_policy p JOIN tenants t ON t.slug=p.tenant_slug JOIN call_sessions c ON c.tenant_slug=p.tenant_slug WHERE p.tenant_slug=? AND p.enabled=1 AND t.status<>'suspended' AND c.id=?)`).bind(clip.mime,this.id,this.slug,this.session,this.slug,this.session).run();
  if(!permitted.meta.changes){await discard();return;}
  // Pending index precedes upload; cleanup handles interrupted uploads.
  await bucket.put(objectKey,clip.body,{httpMetadata:{contentType:clip.mime}});
  const ready=await this.env.DB.prepare("UPDATE glassbox_tts_clips SET state='ready' WHERE id=? AND tenant_slug=? AND session_id=? AND state='pending'").bind(this.id,this.slug,this.session).run();
  if(!ready.meta.changes)await bucket.delete(objectKey);
 }
}
export async function listTtsClips(env:Env,slug:string,session:string):Promise<Clip[]>{
 if(!env.AUDIO_BUCKET)return [];
 return (await env.DB.prepare(`SELECT c.id,c.mime,c.created_at,c.sequence FROM glassbox_tts_clips c JOIN glassbox_tts_policy p ON p.tenant_slug=c.tenant_slug JOIN call_sessions s ON s.id=c.session_id AND s.tenant_slug=c.tenant_slug JOIN tenants t ON t.slug=c.tenant_slug
 WHERE c.tenant_slug=? AND c.session_id=? AND c.state='ready' AND c.expires_at>unixepoch() AND p.enabled=1 AND t.status<>'suspended' ORDER BY c.sequence LIMIT 32`).bind(slug,session).all<Clip>()).results;
}
export async function getTtsClip(env:Env,slug:string,session:string,id:string){
 if(!env.AUDIO_BUCKET||!safe(slug)||!safe(session)||!safe(id))return null;
 const find=async()=>await env.DB.prepare(`SELECT c.mime FROM glassbox_tts_clips c JOIN glassbox_tts_policy p ON p.tenant_slug=c.tenant_slug JOIN call_sessions s ON s.id=c.session_id AND s.tenant_slug=c.tenant_slug JOIN tenants t ON t.slug=c.tenant_slug
 WHERE c.tenant_slug=? AND c.session_id=? AND c.id=? AND c.state='ready' AND c.expires_at>unixepoch() AND p.enabled=1 AND t.status<>'suspended'`).bind(slug,session,id).first<{mime:string}>();
 const row=await find();if(!row||!['audio/wav','audio/mpeg'].includes(row.mime))return null;
 const object=await env.AUDIO_BUCKET.get(key(slug,session,id));if(!object||object.httpMetadata?.contentType!==row.mime||!await find())return null;
 return {body:object.body,mime:row.mime};
}
export async function expireTtsClips(env:Env){
 if(!env.AUDIO_BUCKET)return;
 const rows=(await env.DB.prepare(`SELECT c.id,c.tenant_slug,c.session_id FROM glassbox_tts_clips c LEFT JOIN glassbox_tts_policy p ON p.tenant_slug=c.tenant_slug
 WHERE c.expires_at<=unixepoch() OR (c.state='pending' AND c.created_at<unixepoch()-3600) OR (c.state='ready' AND COALESCE(p.enabled,0)=0) LIMIT 100`).all<{id:string;tenant_slug:string;session_id:string}>()).results;
 for(const x of rows){if(!safe(x.id)||!safe(x.tenant_slug)||!safe(x.session_id))continue;
  try{await env.AUDIO_BUCKET.delete(key(x.tenant_slug,x.session_id,x.id));await env.DB.prepare('DELETE FROM glassbox_tts_clips WHERE id=? AND tenant_slug=? AND session_id=?').bind(x.id,x.tenant_slug,x.session_id).run();}catch{console.warn('TTS clip cleanup retry needed');}
 }
}
