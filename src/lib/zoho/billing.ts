import {InputError} from '../request-validation';
import {readCallContact} from '../private-contact';
import {accessToken,connection,validId,ZohoError,zohoRequest,type ZohoEnv} from './connection';

interface BillingExportRow {
  connection_revision:string;
  status:'draft'|'pending_review'|'approved'|'sent'|'cancelled';
  external_id:string|null;
  invoice_json:string;
  reviewed_by:string|null;
  reviewed_at:number|null;
  created_at:number;
  updated_at:number;
}

async function reference(slug:string,session:string) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([slug,session])));
  return 'mizan_'+Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}

function buildInvoiceBody(contact:any,session:any,config:any,ref:string) {
  const phone='+20'+contact.phone.slice(1);
  const intent=/^[a-z_]{1,64}$/.test(session.intent_id??'')?session.intent_id:'unspecified';
  const summary=`Mizan reference: ${ref}\nIntent: ${intent}\nBooking confirmed: ${session.booking_confirmed===1?'yes':'no'}`;
  return {
    customer_name:contact.name,
    contact_persons:[{first_name:contact.name,...(contact.email?{email:contact.email}:{})}],
    billing_address:{attention:contact.name,phone,...(contact.email?{email:contact.email}:{})},
    line_items:[{name:'Mizan Voice Service',description:summary,rate:0,quantity:1}],
    status:'draft',
    custom_fields:[{label:'Mizan_Reference',value:ref}]
  };
}

function rowOf(row:{connection_revision:string;status:string;external_id:string|null;invoice_json:string;reviewed_by:string|null;reviewed_at:number|null;created_at:number;updated_at:number}) {
  return {connection_revision:row.connection_revision,status:row.status as BillingExportRow['status'],external_id:row.external_id,invoice_json:row.invoice_json,reviewed_by:row.reviewed_by,reviewed_at:row.reviewed_at,created_at:row.created_at,updated_at:row.updated_at};
}

export async function createBillingDraft(env:ZohoEnv,slug:string,sessionId:string,fetcher:typeof fetch=fetch) {
  const row=await connection(env,slug,'billing');
  const previous=await env.DB.prepare('SELECT connection_revision,status,external_id,invoice_json,reviewed_by,reviewed_at,created_at,updated_at FROM zoho_billing_exports WHERE tenant_slug=? AND session_id=?').bind(slug,sessionId).first<BillingExportRow>();
  if(previous) {
    if(previous.connection_revision!==row.revision)throw new ZohoError('zoho_billing_connection_changed',409);
    return Response.json({status:previous.status,external_id:previous.external_id,invoice:JSON.parse(previous.invoice_json),replayed:true},{status:previous.status==='draft'?200:202,headers:{'Cache-Control':'no-store'}});
  }
  const session=await env.DB.prepare('SELECT intent_id,booking_confirmed FROM call_sessions WHERE tenant_slug=? AND id=?').bind(slug,sessionId).first<{intent_id:string|null;booking_confirmed:number}>();
  if(!session)throw new InputError('Session not found',404);
  const contact=await readCallContact(env.DB,slug,sessionId,env.CONTACT_ENC_KEY);
  if(!contact)throw new InputError('Confirmed private contact form required',409);
  const access=await accessToken(env,slug,'billing',fetcher);
  if(access.row.revision!==row.revision)throw new ZohoError('zoho_billing_connection_changed',409);
  const config=JSON.parse(access.row.config_json), ref=await reference(slug,sessionId);
  const invoiceBody=buildInvoiceBody(contact,session,config,ref);
  const data=await zohoRequest(env,access,'/books/v3/invoices',{method:'POST',headers:{'Content-Type':'application/json',orgId:config.org_id},body:JSON.stringify(invoiceBody)},fetcher);
  const id=String(data?.invoice?.invoice_id??data?.invoice_id??'') as string;
  if(!validId(id))throw new ZohoError('zoho_billing_confirmation_missing');
  await env.DB.prepare("INSERT INTO zoho_billing_exports(tenant_slug,session_id,connection_revision,status,external_id,invoice_json) VALUES(?,?,?,'draft',?,?)").bind(slug,sessionId,row.revision,id,JSON.stringify(invoiceBody)).run();
  return Response.json({status:'draft',external_id:id,invoice:invoiceBody},{status:200,headers:{'Cache-Control':'no-store'}});
}

export async function submitBillingForReview(env:ZohoEnv,slug:string,sessionId:string,reviewerId:string,reviewerRole:string,fetcher:typeof fetch=fetch) {
  if(!['super_admin','clinic_admin'].includes(reviewerRole))throw new InputError('Reviewer must be admin',403);
  const row=await env.DB.prepare('SELECT connection_revision,status FROM zoho_billing_exports WHERE tenant_slug=? AND session_id=?').bind(slug,sessionId).first<BillingExportRow>();
  if(!row)throw new InputError('Billing draft not found',404);
  if(row.status!=='draft')throw new InputError('Only draft invoices can be submitted for review',409);
  await env.DB.prepare("UPDATE zoho_billing_exports SET status='pending_review',reviewed_by=?,reviewed_at=unixepoch(),updated_at=unixepoch() WHERE tenant_slug=? AND session_id=? AND connection_revision=?").bind(reviewerId,slug,sessionId,row.connection_revision).run();
  return Response.json({status:'pending_review'},{headers:{'Cache-Control':'no-store'}});
}

export async function approveBilling(env:ZohoEnv,slug:string,sessionId:string,reviewerId:string,reviewerRole:string,fetcher:typeof fetch=fetch) {
  if(!['super_admin','clinic_admin'].includes(reviewerRole))throw new InputError('Reviewer must be admin',403);
  const row=await env.DB.prepare('SELECT connection_revision,status,external_id,invoice_json FROM zoho_billing_exports WHERE tenant_slug=? AND session_id=?').bind(slug,sessionId).first<BillingExportRow>();
  if(!row)throw new InputError('Billing draft not found',404);
  if(row.status!=='pending_review')throw new InputError('Only pending_review invoices can be approved',409);
  const access=await accessToken(env,slug,'billing',fetcher);
  if(access.row.revision!==row.connection_revision)throw new ZohoError('zoho_billing_connection_changed',409);
  const config=JSON.parse(access.row.config_json);
  const invoice=JSON.parse(row.invoice_json);
  invoice.status='sent';
  const data=await zohoRequest(env,access,'/books/v3/invoices',{method:'POST',headers:{'Content-Type':'application/json',orgId:config.org_id},body:JSON.stringify(invoice)},fetcher);
  const id=String(data?.invoice?.invoice_id??data?.invoice_id??row.external_id??'') as string;
  if(!validId(id))throw new ZohoError('zoho_billing_confirmation_missing');
  await env.DB.prepare("UPDATE zoho_billing_exports SET status='sent',external_id=?,reviewed_by=?,reviewed_at=unixepoch(),updated_at=unixepoch() WHERE tenant_slug=? AND session_id=? AND connection_revision=?").bind(id,reviewerId,slug,sessionId,row.connection_revision).run();
  return Response.json({status:'sent',external_id:id},{headers:{'Cache-Control':'no-store'}});
}

export async function rejectBilling(env:ZohoEnv,slug:string,sessionId:string,reviewerId:string,reviewerRole:string,fetcher:typeof fetch=fetch) {
  if(!['super_admin','clinic_admin'].includes(reviewerRole))throw new InputError('Reviewer must be admin',403);
  const row=await env.DB.prepare('SELECT connection_revision,status FROM zoho_billing_exports WHERE tenant_slug=? AND session_id=?').bind(slug,sessionId).first<BillingExportRow>();
  if(!row)throw new InputError('Billing draft not found',404);
  if(row.status!=='pending_review')throw new InputError('Only pending_review invoices can be rejected',409);
  await env.DB.prepare("UPDATE zoho_billing_exports SET status='cancelled',reviewed_by=?,reviewed_at=unixepoch(),updated_at=unixepoch() WHERE tenant_slug=? AND session_id=? AND connection_revision=?").bind(reviewerId,slug,sessionId,row.connection_revision).run();
  return Response.json({status:'cancelled'},{headers:{'Cache-Control':'no-store'}});
}

export async function getBillingStatus(env:ZohoEnv,slug:string,sessionId:string,fetcher:typeof fetch=fetch) {
  const row=await env.DB.prepare('SELECT connection_revision,status,external_id,invoice_json,reviewed_by,reviewed_at,created_at,updated_at FROM zoho_billing_exports WHERE tenant_slug=? AND session_id=?').bind(slug,sessionId).first<BillingExportRow>();
  if(!row)return Response.json({billing:null},{headers:{'Cache-Control':'no-store'}});
  const r=rowOf(row);
  return Response.json({billing:r},{headers:{'Cache-Control':'no-store'}});
}
