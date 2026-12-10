import {InputError} from '../request-validation';
import {billingScopeAllowed} from './billing-scope';
import {readCallContact} from '../private-contact';
import {accessToken,connection,validId,ZohoError,zohoRequest,type ZohoEnv} from './connection';

async function requireBillingScope(env:ZohoEnv,row:Awaited<ReturnType<typeof connection>>,customerId:string,itemCode:string) {
  let allowed=false;
  try {allowed=await billingScopeAllowed(env,row,customerId,itemCode);}
  catch {throw new ZohoError('zoho_billing_scope_unavailable',409);}
  if(!allowed)throw new ZohoError('zoho_billing_resource_not_authorized',409);
}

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

function rowOf(row:{connection_revision:string;status:string;external_id:string|null;invoice_json:string;reviewed_by:string|null;reviewed_at:number|null;created_at:number;updated_at:number}) {
  return {connection_revision:row.connection_revision,status:row.status as BillingExportRow['status'],external_id:row.external_id,invoice_json:row.invoice_json,reviewed_by:row.reviewed_by,reviewed_at:row.reviewed_at,created_at:row.created_at,updated_at:row.updated_at};
}

export async function createBillingDraft(env:ZohoEnv,slug:string,sessionId:string,input:Record<string,unknown>) {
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
  if(!validId(input.customer_id) || typeof input.item_code!=='string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(input.item_code)
      || !Number.isSafeInteger(input.quantity) || Number(input.quantity)<1 || Number(input.quantity)>10000)
    throw new InputError('Supply the verified Zoho customer_id, catalog item_code and quantity');
  if(!contact.email)throw new InputError('Confirmed contact email required',409);
  await requireBillingScope(env,row,input.customer_id,input.item_code);
  const invoice={version:2,customer_id:input.customer_id,reference_number:await reference(slug,sessionId),
    invoice_items:[{code:input.item_code,quantity:input.quantity}]};
  const claim=await env.DB.prepare("INSERT OR IGNORE INTO zoho_billing_exports(tenant_slug,session_id,connection_revision,status,invoice_json) VALUES(?,?,?,'draft',?)")
    .bind(slug,sessionId,row.revision,JSON.stringify(invoice)).run();
  if(!claim.meta.changes)throw new InputError('Draft already exists; refresh its status',409);
  return Response.json({status:'draft',external_id:null,invoice},{headers:{'Cache-Control':'no-store'}});
}

export async function submitBillingForReview(env:ZohoEnv,slug:string,sessionId:string,reviewerId:string,reviewerRole:string,fetcher:typeof fetch=fetch) {
  if(!['super_admin','clinic_admin'].includes(reviewerRole))throw new InputError('Reviewer must be admin',403);
  const row=await env.DB.prepare('SELECT connection_revision,status FROM zoho_billing_exports WHERE tenant_slug=? AND session_id=?').bind(slug,sessionId).first<BillingExportRow>();
  if(!row)throw new InputError('Billing draft not found',404);
  if(row.status!=='draft')throw new InputError('Only draft invoices can be submitted for review',409);
  const changed=await env.DB.prepare("UPDATE zoho_billing_exports SET status='pending_review',reviewed_by=?,reviewed_at=unixepoch(),updated_at=unixepoch() WHERE tenant_slug=? AND session_id=? AND connection_revision=? AND status='draft'").bind(reviewerId,slug,sessionId,row.connection_revision).run();
  if(!changed.meta.changes)throw new InputError('Invoice state changed; refresh its status',409);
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
  if(invoice.version!==2 || row.external_id || !validId(invoice.customer_id) || !Array.isArray(invoice.invoice_items) || invoice.invoice_items.length!==1 || typeof invoice.invoice_items[0]?.code!=='string')throw new InputError('Review legacy invoice directly in Zoho before proceeding',409);
  await requireBillingScope(env,access.row,invoice.customer_id,invoice.invoice_items[0].code);
  const contact=await readCallContact(env.DB,slug,sessionId,env.CONTACT_ENC_KEY);
  if(!contact?.email)throw new InputError('Confirmed contact email required',409);
  const headers={'Content-Type':'application/json','X-com-zoho-subscriptions-organizationid':config.org_id};
  const customer=await zohoRequest(env,access,'/billing/v1/customers/'+invoice.customer_id,{method:'GET',headers},fetcher);
  if(customer.code!==0 || customer.customer?.customer_id!==invoice.customer_id ||
    customer.customer?.email?.toLowerCase()!==contact.email.toLowerCase())throw new InputError('Billing customer does not match confirmed contact',409);
  await requireBillingScope(env,access.row,invoice.customer_id,invoice.invoice_items[0].code);
  const claimed=await env.DB.prepare("UPDATE zoho_billing_exports SET status='approved',reviewed_by=?,reviewed_at=unixepoch(),updated_at=unixepoch() WHERE tenant_slug=? AND session_id=? AND connection_revision=? AND status='pending_review'")
    .bind(reviewerId,slug,sessionId,row.connection_revision).run();
  if(!claimed.meta.changes)throw new InputError('Approval already processed; refresh invoice status',409);
  const data=await zohoRequest(env,access,'/billing/v1/invoices',{method:'POST',headers,body:JSON.stringify({
    customer_id:invoice.customer_id,reference_number:invoice.reference_number,invoice_items:invoice.invoice_items
  })},fetcher);
  const id=data?.invoice?.invoice_id;
  if(data.code!==0 || !validId(id))throw new ZohoError('zoho_billing_confirmation_missing');
  const recorded=await env.DB.prepare("UPDATE zoho_billing_exports SET external_id=?,updated_at=unixepoch() WHERE tenant_slug=? AND session_id=? AND status='approved' AND connection_revision=?")
    .bind(id,slug,sessionId,row.connection_revision).run();
  if(!recorded.meta.changes)throw new ZohoError('zoho_billing_reconciliation_required');
  // The invoice receipt is already persisted. If authorization changes, do not send it.
  await requireBillingScope(env,access.row,invoice.customer_id,invoice.invoice_items[0].code);
  const sent=await zohoRequest(env,access,'/billing/v1/invoices/'+id+'/email',{method:'POST',headers,body:JSON.stringify({
    to_mail_ids:[contact.email],subject:'Invoice',body:'Please find your invoice attached.'
  })},fetcher);
  if(sent.code!==0)throw new ZohoError('zoho_billing_confirmation_missing');
  const saved=await env.DB.prepare("UPDATE zoho_billing_exports SET status='sent',updated_at=unixepoch() WHERE tenant_slug=? AND session_id=? AND connection_revision=? AND status='approved' AND external_id=?")
    .bind(slug,sessionId,row.connection_revision,id).run();
  if(!saved.meta.changes)throw new ZohoError('zoho_billing_reconciliation_required');
  return Response.json({status:'sent',external_id:id},{headers:{'Cache-Control':'no-store'}});
}

export async function rejectBilling(env:ZohoEnv,slug:string,sessionId:string,reviewerId:string,reviewerRole:string,fetcher:typeof fetch=fetch) {
  if(!['super_admin','clinic_admin'].includes(reviewerRole))throw new InputError('Reviewer must be admin',403);
  const row=await env.DB.prepare('SELECT connection_revision,status FROM zoho_billing_exports WHERE tenant_slug=? AND session_id=?').bind(slug,sessionId).first<BillingExportRow>();
  if(!row)throw new InputError('Billing draft not found',404);
  if(row.status!=='pending_review')throw new InputError('Only pending_review invoices can be rejected',409);
  const changed=await env.DB.prepare("UPDATE zoho_billing_exports SET status='cancelled',reviewed_by=?,reviewed_at=unixepoch(),updated_at=unixepoch() WHERE tenant_slug=? AND session_id=? AND connection_revision=? AND status='pending_review'").bind(reviewerId,slug,sessionId,row.connection_revision).run();
  if(!changed.meta.changes)throw new InputError('Invoice state changed; refresh its status',409);
  return Response.json({status:'cancelled'},{headers:{'Cache-Control':'no-store'}});
}

export async function getBillingStatus(env:ZohoEnv,slug:string,sessionId:string,fetcher:typeof fetch=fetch) {
  const row=await env.DB.prepare('SELECT connection_revision,status,external_id,invoice_json,reviewed_by,reviewed_at,created_at,updated_at FROM zoho_billing_exports WHERE tenant_slug=? AND session_id=?').bind(slug,sessionId).first<BillingExportRow>();
  if(!row)return Response.json({billing:null},{headers:{'Cache-Control':'no-store'}});
  const r=rowOf(row);
  return Response.json({billing:r},{headers:{'Cache-Control':'no-store'}});
}
