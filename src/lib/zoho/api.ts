import {InputError,readJsonBody} from '../request-validation';
import {readCallContact} from '../private-contact';
import {cairoStart} from '../calendar-providers';
import {accessToken,connection,disconnect,saveConnection,serviceName,validId,ZohoError,zohoRequest,type Connection,type ZohoEnv,type ZohoService} from './connection';
import {verifyOwnerScope,currentOwnerScope} from './owner-scope';
import {createBillingDraft,submitBillingForReview,approveBilling,rejectBilling,getBillingStatus} from './billing';

const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
async function reference(slug:string,session:string) {
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([slug,session])));
 return 'mizan_'+Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
function confirmedId(service:ZohoService,data:any):string|null {
 const value=service==='crm' && data?.data?.length===1 && data.data[0]?.status==='success' && data.data[0]?.code==='SUCCESS'?data.data[0].details?.id:service==='desk'?data?.id:null;
 return validId(value)?value:null;
}
interface ExportRow {connection_revision:string;status:'pending'|'confirmed';external_id:string|null}
interface SyncResult {status:'pending'|'confirmed';external_id?:string|null;replayed?:boolean;reconciliation_required?:boolean;error?:string}
export async function exportSessionResult(env:ZohoEnv,slug:string,sessionId:string,service:'crm'|'desk',fetcher:typeof fetch,automaticConnection?:Connection):Promise<SyncResult|null> {
 const row=await currentOwnerScope(env,slug,service,false,fetcher);
 if(automaticConnection&&(automaticConnection.tenant_slug!==slug||automaticConnection.service!==service||automaticConnection.revision!==row.revision))throw new ZohoError('zoho_connection_changed',409);
 const previous=await env.DB.prepare('SELECT connection_revision,status,external_id FROM zoho_exports WHERE tenant_slug=? AND service=? AND session_id=?').bind(slug,service,sessionId).first<ExportRow>();
 if(previous) {
  if(previous.connection_revision!==row.revision)throw new ZohoError('zoho_export_connection_changed',409);
  return {status:previous.status,external_id:previous.external_id,replayed:true,...(previous.status==='pending'?{reconciliation_required:true}:{})};
 }
 const session=await env.DB.prepare('SELECT intent_id,booking_confirmed FROM call_sessions WHERE tenant_slug=? AND id=?').bind(slug,sessionId).first<{intent_id:string|null;booking_confirmed:number}>();
 if(!session)throw new InputError('Session not found',404);
 const contact=await readCallContact(env.DB,slug,sessionId,env.CONTACT_ENC_KEY);
 if(!contact) {
  if(automaticConnection)return null;
  throw new InputError('Confirmed private contact form required',409);
 }
 const verified=await currentOwnerScope(env,slug,service,true,fetcher);
 if(verified.revision!==row.revision)throw new ZohoError('zoho_connection_changed',409);
 const access=await accessToken(env,slug,service,fetcher);
 if(access.row.revision!==row.revision)throw new ZohoError('zoho_connection_changed',409);
 const config=JSON.parse(access.row.config_json), ref=await reference(slug,sessionId);
 const phone='+20'+contact.phone.slice(1);
 const intent=/^[a-z_]{1,64}$/.test(session.intent_id??'')?session.intent_id:'unspecified';
 const summary=`Mizan reference: ${ref}\nIntent: ${intent}\nBooking confirmed: ${session.booking_confirmed===1?'yes':'no'}`;
 let path:string,body:unknown;
 if(service==='crm') {
  path=`/crm/v8/${config.module}/upsert`;
  body={data:[{Last_Name:contact.name,Phone:phone,...(contact.email?{Email:contact.email}:{}),Description:summary,[config.external_id_field]:ref}],duplicate_check_fields:[config.external_id_field],trigger:[]};
 } else {
  path='/api/v1/tickets';
  body={subject:'Mizan: customer follow-up',departmentId:config.department_id,description:summary,contact:{lastName:contact.name,phone,...(contact.email?{email:contact.email}:{})}};
 }
 const claim=await env.DB.prepare("INSERT OR IGNORE INTO zoho_exports(tenant_slug,service,session_id,connection_revision,status) SELECT ?,?,?,?,'pending' WHERE EXISTS(SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended') AND EXISTS(SELECT 1 FROM zoho_owner_scopes s JOIN zoho_integrations z ON z.tenant_slug=s.tenant_slug AND z.service=s.service AND z.revision=s.connection_revision AND z.enabled=1 WHERE s.tenant_slug=? AND s.service=? AND s.connection_revision=?)").bind(slug,service,sessionId,row.revision,slug,slug,service,row.revision).run();
 if(!claim.meta.changes) {
  const raced=await env.DB.prepare('SELECT connection_revision,status,external_id FROM zoho_exports WHERE tenant_slug=? AND service=? AND session_id=?').bind(slug,service,sessionId).first<ExportRow>();
  if(!raced||raced.connection_revision!==row.revision)throw new ZohoError('zoho_export_claim_denied',409);
  return {status:raced.status,external_id:raced.external_id,replayed:true,...(raced.status==='pending'?{reconciliation_required:true}:{})};
 }
 // From here on, no automatic replays: a timeout can occur after remote success.
 try {
  const data=await zohoRequest(env,access,path,{method:'POST',headers:{'Content-Type':'application/json',...(service==='desk'?{orgId:config.org_id}:{})},body:JSON.stringify(body)},fetcher);
  const id=confirmedId(service,data);
  if(!id)throw new ZohoError('zoho_confirmation_missing');
  const saved=await env.DB.prepare("UPDATE zoho_exports SET status='confirmed',external_id=?,updated_at=unixepoch() WHERE tenant_slug=? AND service=? AND session_id=? AND connection_revision=? AND status='pending'").bind(id,slug,service,sessionId,row.revision).run();
  if(!saved.meta.changes)throw new ZohoError('zoho_export_reconciliation_required');
  return {status:'confirmed',external_id:id};
 } catch(error) {
  return {status:'pending',reconciliation_required:true,error:error instanceof ZohoError?error.code:'zoho_export_unconfirmed'};
 }
}
async function exportSession(env:ZohoEnv,slug:string,sessionId:string,service:'crm'|'desk',fetcher:typeof fetch) {
 const result=await exportSessionResult(env,slug,sessionId,service,fetcher);
 return json(result,result?.status==='confirmed'?200:202);
}
/** Preflight failures can be retried because no provider write has been attempted. */
export async function syncSessionContact(env:ZohoEnv,slug:string,sessionId:string,fetcher:typeof fetch=fetch):Promise<SyncResult|null> {
 let row:Connection;
 try {row=await connection(env,slug,'crm');}
 catch(error) {
  if(error instanceof ZohoError && error.code==='zoho_not_connected')return null;
  if(/no such table: (?:main\.)?zoho_integrations\b/i.test(String(error)))return null;
  throw new Error('zoho_auto_sync_connection_lookup_failed');
 }
 try {
  if(JSON.parse(row.config_json).auto_sync_contacts!==true)return null;
  // Fail closed without a verified scope. Do not send contacts or churn the queue.
  try {await currentOwnerScope(env,slug,'crm');}catch(error){
   if(error instanceof ZohoError&&['zoho_owner_scope_not_verified','zoho_tenant_inactive','zoho_not_connected'].includes(error.code))return null;
   if(/no such table: (?:main\.)?zoho_owner_scopes\b/i.test(String(error)))return null;
   throw error;
  }
  return await exportSessionResult(env,slug,sessionId,'crm',fetcher,row);
 } catch(error) {
  throw new Error(error instanceof ZohoError?error.code:'zoho_auto_sync_preflight_failed');
 }
}
async function reconcile(env:ZohoEnv,slug:string,sessionId:string,service:'crm'|'desk',externalId:unknown,fetcher:typeof fetch) {
 if(!validId(externalId))throw new InputError('External ID must be a numeric string');
 const row=await env.DB.prepare('SELECT connection_revision,status,external_id FROM zoho_exports WHERE tenant_slug=? AND service=? AND session_id=?').bind(slug,service,sessionId).first<ExportRow>();
 if(!row)throw new InputError('Export not found',404);
 const verified=await currentOwnerScope(env,slug,service,true,fetcher);
 if(verified.revision!==row.connection_revision)throw new ZohoError('zoho_export_connection_changed',409);
 const access=await accessToken(env,slug,service,fetcher);
 if(access.row.revision!==row.connection_revision)throw new ZohoError('zoho_export_connection_changed',409);
 if(row.status==='confirmed')return json({status:row.status,external_id:row.external_id});
 const cfg=JSON.parse(access.row.config_json),ref=await reference(slug,sessionId);
 const data=await zohoRequest(env,access,service==='crm'?`/crm/v8/${cfg.module}/${externalId}`:`/api/v1/tickets/${externalId}`,{method:'GET',headers:service==='desk'?{orgId:cfg.org_id}:{}},fetcher);
 const matches=service==='crm'?data?.data?.length===1 && data.data[0]?.id===externalId && data.data[0]?.[cfg.external_id_field]===ref:data?.id===externalId && data.departmentId===cfg.department_id && typeof data.description==='string' && data.description.split(/\r?\n/,1)[0]===`Mizan reference: ${ref}`;
 if(!matches)throw new ZohoError('zoho_remote_record_scope_mismatch',409);
 const saved=await env.DB.prepare("UPDATE zoho_exports SET status='confirmed',external_id=?,updated_at=unixepoch() WHERE tenant_slug=? AND service=? AND session_id=? AND connection_revision=? AND status='pending'").bind(externalId,slug,service,sessionId,row.connection_revision).run();
 if(!saved.meta.changes) {
  const recorded=await env.DB.prepare('SELECT connection_revision,status,external_id FROM zoho_exports WHERE tenant_slug=? AND service=? AND session_id=?').bind(slug,service,sessionId).first<ExportRow>();
  if(recorded?.connection_revision!==row.connection_revision||recorded.status!=='confirmed'||recorded.external_id!==externalId)throw new ZohoError('zoho_export_reconciliation_conflict',409);
 }
 return json({status:'confirmed',external_id:externalId});
}
export async function bookingAvailability(env:ZohoEnv,slug:string,date:string,fetcher:typeof fetch=fetch) {
 try {cairoStart(date,'12:00');}catch{throw new InputError('Valid ISO date required');}
 const access=await accessToken(env,slug,'bookings',fetcher),cfg=JSON.parse(access.row.config_json);
 const [y,m,d]=date.split('-'),month=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(m)-1];
 const query=new URLSearchParams({service_id:cfg.service_id,staff_id:cfg.staff_id,selected_date:`${d}-${month}-${y} 00:00:00`});
 const data=await zohoRequest(env,access,'/bookings/v1/json/availableslots?'+query,{method:'GET'},fetcher);
 const value=data?.response?.returnvalue;
 if(data?.response?.status!=='success'||!Array.isArray(value?.data)||value.data.length>1000||value.data.some((v:unknown)=>typeof v!=='string'||!/^\d{1,2}:\d{2}(?:\s?[AP]M)?$/i.test(v))||typeof value.time_zone!=='string'||value.time_zone.length>100)throw new ZohoError('zoho_availability_invalid');
 try {new Intl.DateTimeFormat('en',{timeZone:value.time_zone}).format();}catch{throw new ZohoError('zoho_availability_timezone_invalid');}
 // Preserve provider timezone/format rather than silently relabeling it Cairo.
 return {date,slots:value.data,time_zone:value.time_zone};
}
/** Called only after the existing session authentication or super-admin gate. */
export async function zohoApi(request:Request,env:ZohoEnv,slug:string,role:string,fetcher:typeof fetch=fetch,actorId?:string):Promise<Response|null> {
 const url=new URL(request.url),p=url.pathname;
 const setup=p.match(/^\/api\/client\/integrations\/zoho\/(crm|desk|bookings|billing)(?:\/(verify|availability|scope))?$/);
 const exportMatch=p.match(/^\/api\/client\/sessions\/([\w-]{1,128})\/zoho\/(crm|desk|billing)(?:\/(reconcile|review|approve|reject))?$/);
 const billingStatus=p.match(/^\/api\/client\/sessions\/([\w-]{1,128})\/zoho\/billing$/);
 const history=p==='/api/client/integrations/zoho/exports';
 if(!setup&&!exportMatch&&!billingStatus&&!history)return null;
 if(!['super_admin','clinic_admin'].includes(role))return json({error:'Forbidden'},403);
 if(request.method!=='GET'&&request.headers.get('Origin')!==url.origin)return json({error:'Same-origin request required'},403);
 try {
  if(history&&request.method==='GET')return json(await env.DB.prepare('SELECT service,session_id,status,external_id,created_at,updated_at FROM zoho_exports WHERE tenant_slug=? ORDER BY created_at DESC LIMIT 100').bind(slug).all());
  if(setup) {
   const service=serviceName(setup[1]),action=setup[2];
   if(role!=='super_admin' && (request.method!=='GET' || (action && action!=='availability')))return json({error:'Platform administrator required'},403);
   if(!action&&request.method==='GET') {
    const row=await env.DB.prepare('SELECT region,config_json,enabled,updated_at FROM zoho_integrations WHERE tenant_slug=? AND service=?').bind(slug,service).first<{region:string;config_json:string;enabled:number;updated_at:number}>();
    return json({integration:row?{region:row.region,...(role==='super_admin'?{config:JSON.parse(row.config_json)}:{}),enabled:row.enabled===1,updated_at:row.updated_at}:null});
   }
   if(!action&&request.method==='PUT'){await saveConnection(env,slug,service,await readJsonBody(request,16384));return json({ok:true,status:'configured_not_verified'});}
   if(!action&&request.method==='DELETE'){await disconnect(env,slug,service);return json({ok:true,status:'disconnected_locally'});}
   if(action==='scope'&&request.method==='POST') {
    if(role!=='super_admin'||!actorId||!(service==='crm'||service==='desk'))return json({error:'Platform administrator required'},403);
    const body=await readJsonBody(request,1024) as Record<string,unknown>;
    return json(await verifyOwnerScope(env,slug,service,body.organization_id,actorId,fetcher));
   }
   if(action==='verify'&&request.method==='POST') {
    // Token refresh verifies the grant without creating CRM records/tickets/bookings.
    const access=await accessToken(env,slug,service,fetcher,true);
    return json({ok:true,status:'oauth_token_valid',region:access.row.region,scope_and_product_setup_verified:false});
   }
   if(action==='availability'&&service==='bookings'&&request.method==='GET')return json(await bookingAvailability(env,slug,url.searchParams.get('date')??'',fetcher));
  }
 if(exportMatch&&request.method==='POST') {
    const b=await readJsonBody(request,2048) as Record<string,unknown>;
    const service=exportMatch[2] as 'crm'|'desk'|'billing';
    const action=exportMatch[3];
    if(service==='billing') {
     const reviewerId=actorId,reviewerRole=role;
     if(!reviewerId)throw new InputError('Authenticated reviewer required',403);
     if(action==='review')return await submitBillingForReview(env,slug,exportMatch[1],reviewerId,reviewerRole,fetcher);
     if(action==='approve')return await approveBilling(env,slug,exportMatch[1],reviewerId,reviewerRole,fetcher);
     if(action==='reject')return await rejectBilling(env,slug,exportMatch[1],reviewerId,reviewerRole,fetcher);
     if(action)throw new InputError('Unsupported billing action',405);
     return await createBillingDraft(env,slug,exportMatch[1],b);
    }
    if(b.confirm!==true||Object.keys(b).some(k=>!['confirm','external_id'].includes(k)))throw new InputError('Explicit export confirmation required');
    if(action&&action!=='reconcile')throw new InputError('Unsupported export action',405);
    return action?await reconcile(env,slug,exportMatch[1],service,b.external_id,fetcher):await exportSession(env,slug,exportMatch[1],service,fetcher);
   }
   if(billingStatus&&request.method==='GET')return await getBillingStatus(env,slug,billingStatus[1],fetcher);
   return json({error:'Method not allowed'},405);
 }catch(error) {
  if(error instanceof InputError)return json({error:error.message},error.status);
  if(error instanceof ZohoError)return json({error:error.code},error.status);
  return json({error:'zoho_unavailable_check_configuration_and_migration'},503);
 }
}
