// Internal producer boundary only. No public ingestion route; the caller must supply
// a tenant resolved by the existing authenticated runtime, not by model/tool input.
// Local persistence only; deliberately not the shared commercial v2 envelope.
type Event={schema_version:'local-1';event_id:string;tenant_slug:string;product:'voice';operation_id:string;interaction_id:string;occurred_at:string;category:'interaction';state:'recorded';outcome_code:'persisted'};
export async function recordCallEvidence(db:D1Database,tenant:string,session:string,eventKey:string,seconds:number){
 if(!/^[a-z0-9][a-z0-9-]{1,62}$/.test(tenant)||!/^[A-Za-z0-9_-]{1,128}$/.test(session)||!Number.isSafeInteger(seconds))throw new Error('Invalid evidence identity');
 const now=Math.floor(Date.now()/1000);
 if(seconds<now-2592000||seconds>now+60)return;
 const source=await db.prepare('SELECT 1 FROM call_sessions WHERE tenant_slug=? AND id=?').bind(tenant,session).first();
 if(!source)throw new Error('Unmapped interaction');
 const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(eventKey));
 const id=Array.from(new Uint8Array(hash)).map(x=>x.toString(16).padStart(2,'0')).join('');
 const event:Event={schema_version:'local-1',event_id:id,tenant_slug:tenant,product:'voice',operation_id:session,interaction_id:session,occurred_at:new Date(seconds*1000).toISOString(),category:'interaction',state:'recorded',outcome_code:'persisted'};
 const payload=JSON.stringify(event);
 await db.prepare("INSERT OR IGNORE INTO glassbox_operation_events(tenant_slug,product,event_id,operation_id,interaction_id,category,state,outcome_code,occurred_at,payload) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(tenant,event.product,id,session,session,event.category,event.state,event.outcome_code,seconds,payload).run();
 const saved=await db.prepare('SELECT payload FROM glassbox_operation_events WHERE tenant_slug=? AND product=? AND event_id=?').bind(tenant,event.product,id).first<{payload:string}>();
 const legacy=JSON.stringify({schema_version:'2.0',event_id:id,tenant_id:tenant,product:'voice',operation_id:session,interaction_id:session,occurred_at:event.occurred_at,category:event.category,state:event.state,outcome_code:event.outcome_code});
 if(saved?.payload!==payload&&saved?.payload!==legacy)throw new Error('Conflicting event replay');
}
export async function expireGlassboxEvents(db:D1Database){
 await db.prepare('DELETE FROM glassbox_operation_events WHERE occurred_at<unixepoch()-2592000').run();
}
