import { readCallContact } from "./private-contact";
import { currentOwnerScope, type OwnerExportService } from "./zoho/owner-scope";
import { exportSessionResult } from "./zoho/api";
import { currentChatRole, type RuntimeContext } from "./runtime-context";
import type { ZohoEnv } from "./zoho/connection";

type ActionRow={id:string;service:OwnerExportService;session_id:string;connection_revision:string;state:string;external_id:string|null;expires_at:number;updated_at:number};
type ProviderReceipt={status:string;external_id:string|null};
const authorized=async(env:ZohoEnv,ctx:RuntimeContext)=>["platform_owner","tenant_admin"].includes(ctx.role)&&["dashboard","telegram"].includes(ctx.channel)&&ctx.conversationId.startsWith("owner:")&&await currentChatRole(env.DB,ctx.slug,ctx)===ctx.role;
const scope=(ctx:RuntimeContext)=>[ctx.slug,ctx.conversationId,ctx.channel,ctx.sender];
const fields="id,service,session_id,connection_revision,state,external_id,expires_at,updated_at";
function publicReceipt(row:ActionRow){return {id:row.id,service:row.service,session_id:row.session_id,state:row.state,external_id:row.external_id,expires_at:row.expires_at};}
async function find(env:ZohoEnv,ctx:RuntimeContext,id:string) {
 return env.DB.prepare("SELECT "+fields+" FROM owner_business_actions WHERE tenant_slug=? AND conversation_id=? AND actor_channel=? AND actor_sender=? AND id=?").bind(...scope(ctx),id).first<ActionRow>();
}
async function providerReceipt(env:ZohoEnv,ctx:RuntimeContext,row:ActionRow) {
 return env.DB.prepare("SELECT status,external_id FROM zoho_exports WHERE tenant_slug=? AND service=? AND session_id=? AND connection_revision=?").bind(ctx.slug,row.service,row.session_id,row.connection_revision).first<ProviderReceipt>();
}
// Recovery is receipt-driven. Never re-enter the external write path.
async function recoverAction(env:ZohoEnv,ctx:RuntimeContext,row:ActionRow,receipt:ProviderReceipt|null) {
 if(!["executing","unconfirmed"].includes(row.state))return row;
 const confirmed=receipt?.status==="confirmed"&&!!receipt.external_id;
 const stale=row.state==="executing"&&row.updated_at<=Math.floor(Date.now()/1000)-120;
 if(!confirmed&&!stale)return row;
 const state=confirmed?"confirmed":"unconfirmed";
 await env.DB.prepare("UPDATE owner_business_actions SET state=?,external_id=?,updated_at=unixepoch() WHERE tenant_slug=? AND conversation_id=? AND actor_channel=? AND actor_sender=? AND id=? AND state=? AND updated_at=? AND (? = 'unconfirmed' OR EXISTS(SELECT 1 FROM zoho_exports e WHERE e.tenant_slug=owner_business_actions.tenant_slug AND e.service=owner_business_actions.service AND e.session_id=owner_business_actions.session_id AND e.connection_revision=owner_business_actions.connection_revision AND e.status='confirmed' AND e.external_id=?))")
 .bind(state,confirmed?receipt!.external_id:null,...scope(ctx),row.id,row.state,row.updated_at,state,receipt?.external_id??null).run();
 return await find(env,ctx,row.id)??row;
}
export async function ownerActionStatus(env:ZohoEnv,ctx:RuntimeContext,id:string) {
 if(!await authorized(env,ctx))throw Error("forbidden");
 const row=await find(env,ctx,id);
 if(!row)return {status:"not_found"};
 const provider=await providerReceipt(env,ctx,row);
 const recovered=await recoverAction(env,ctx,row,provider);
 return {action:publicReceipt(recovered),provider_receipt:provider??null,reconciliation_required:recovered.state==="unconfirmed"};
}
export async function proposeOwnerExport(env:ZohoEnv,ctx:RuntimeContext,service:unknown,sessionId:unknown) {
 if(!await authorized(env,ctx)||(service!=="crm"&&service!=="desk")||typeof sessionId!=="string"||!/^[-\w]{1,128}$/.test(sessionId))throw Error("invalid_or_forbidden");
 const row=await currentOwnerScope(env,ctx.slug,service);
 const session=await env.DB.prepare("SELECT 1 FROM call_sessions WHERE tenant_slug=? AND id=?").bind(ctx.slug,sessionId).first();
 if(!session||!await readCallContact(env.DB,ctx.slug,sessionId,env.CONTACT_ENC_KEY))throw Error("confirmed_session_contact_required");
 const existing=await env.DB.prepare("SELECT status,external_id FROM zoho_exports WHERE tenant_slug=? AND service=? AND session_id=?").bind(ctx.slug,service,sessionId).first();
 if(existing)return {provider_receipt:existing,proposal:null};
 const previous=await env.DB.prepare("SELECT "+fields+" FROM owner_business_actions WHERE tenant_slug=? AND conversation_id=? AND actor_channel=? AND actor_sender=? AND service=? AND session_id=? AND connection_revision=? AND state='awaiting_confirmation' AND expires_at>unixepoch() ORDER BY created_at DESC LIMIT 1").bind(...scope(ctx),service,sessionId,row.revision).first<ActionRow>();
 if(previous)return {proposal:publicReceipt(previous)};
 const id=crypto.randomUUID();
 const saved=await env.DB.prepare(`INSERT INTO owner_business_actions(id,tenant_slug,conversation_id,actor_channel,actor_sender,service,session_id,connection_revision,expires_at)
 SELECT ?,?,?,?,?,?,?,?,unixepoch()+900 WHERE EXISTS(SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')
 AND (SELECT COUNT(*) FROM owner_business_actions WHERE tenant_slug=? AND conversation_id=? AND state='awaiting_confirmation' AND expires_at>unixepoch())<5`).bind(id,...scope(ctx),service,sessionId,row.revision,ctx.slug,ctx.slug,ctx.conversationId).run();
 if(!saved.meta.changes)throw Error("proposal_not_saved");
 const proposal=await find(env,ctx,id);
 if(!proposal)throw Error("proposal_not_saved");
 return {proposal:publicReceipt(proposal)};
}
export function approvalCommand(body:string) {
 return body.trim().match(/^\/(confirm|cancel) ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
}
export async function resolveOwnerApproval(env:ZohoEnv,ctx:RuntimeContext,body:string):Promise<string|null> {
 const command=approvalCommand(body);
 if(!command)return null;
 if(!await authorized(env,ctx))return "الأمر مش متاح للحساب ده.";
 const id=command[2].toLowerCase(), action=await find(env,ctx,id);
 if(!action)return "الطلب مش موجود في حسابك والمحادثة دي.";
 if(action.state!=="awaiting_confirmation") {
  const recovered=await recoverAction(env,ctx,action,await providerReceipt(env,ctx,action));
  return "حالة الطلب: "+recovered.state+(recovered.external_id?" — إيصال "+recovered.external_id:"")+(recovered.state==="unconfirmed"?" — يحتاج مراجعة، لن يعاد الإرسال.":"");
 }
 if(action.expires_at<=Math.floor(Date.now()/1000))return "انتهت صلاحية الموافقة. اطلب العملية من جديد.";
 if(command[1].toLowerCase()==="cancel") {
   const result=await env.DB.prepare("UPDATE owner_business_actions SET state='cancelled',updated_at=unixepoch() WHERE tenant_slug=? AND conversation_id=? AND actor_channel=? AND actor_sender=? AND id=? AND state='awaiting_confirmation' AND expires_at>unixepoch()").bind(...scope(ctx),id).run();
   return result.meta.changes?"الطلب اتلغى، مفيش إرسال خارجي.":"حالة الطلب اتغيرت، راجعها.";
 }
 // Provider organization must be proven again after explicit approval, before the external write.
 const connection=await currentOwnerScope(env,ctx.slug,action.service,false);
 if(!await authorized(env,ctx))return "الأمر مش متاح للحساب ده.";
 if(connection.revision!==action.connection_revision)return "إعدادات الربط اتغيرت. اطلب موافقة جديدة.";
 const claim=await env.DB.prepare(`UPDATE owner_business_actions SET state='executing',updated_at=unixepoch()
 WHERE tenant_slug=? AND conversation_id=? AND actor_channel=? AND actor_sender=? AND id=? AND state='awaiting_confirmation' AND expires_at>unixepoch()
 AND EXISTS(SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')
 AND EXISTS(SELECT 1 FROM zoho_owner_scopes s JOIN zoho_integrations z ON z.tenant_slug=s.tenant_slug AND z.service=s.service AND z.revision=s.connection_revision AND z.enabled=1 WHERE s.tenant_slug=? AND s.service=? AND s.connection_revision=?)`)
 .bind(...scope(ctx),id,ctx.slug,ctx.slug,action.service,action.connection_revision).run();
 if(!claim.meta.changes)return "الطلب اتغير أو اتنفذ قبل كده. راجع حالته.";
 try {await exportSessionResult(env,ctx.slug,action.session_id,action.service,fetch,connection);}
 catch { /* The provider receipt, not an exception, decides whether a write was attempted. */ }
 const receipt=await providerReceipt(env,ctx,action);
 const confirmed=receipt?.status==="confirmed"&&!!receipt.external_id;
 const state=confirmed?"confirmed":"unconfirmed";
 const saved=await env.DB.prepare("UPDATE owner_business_actions SET state=?,external_id=?,updated_at=unixepoch() WHERE tenant_slug=? AND id=? AND state IN ('executing','unconfirmed')").bind(state,confirmed?receipt!.external_id:null,ctx.slug,id).run();
 if(!saved.meta.changes)return "تعذر تسجيل نتيجة الطلب؛ راجع الإيصال قبل أي محاولة جديدة.";
 return confirmed?"تم التنفيذ وإيصال المزود المسجل: "+receipt!.external_id:"التنفيذ غير مؤكد؛ لازم مراجعة الإيصال قبل أي إعادة.";
}
