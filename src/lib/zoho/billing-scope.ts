import type { Connection, ZohoEnv } from './connection';

/** Local, owner-provisioned authorization, not proof of live provider isolation. */
export async function billingScopeAllowed(env:ZohoEnv,row:Connection,customerId:string,itemCode:string):Promise<boolean> {
 if(row.service!=='billing'||row.enabled!==1)return false;
 const cfg=JSON.parse(row.config_json);
 if(typeof cfg.org_id!=='string'||typeof customerId!=='string'||typeof itemCode!=='string')return false;
 const grant=await env.DB.prepare(`SELECT 1 AS allowed
 FROM zoho_billing_customer_scopes c
 JOIN zoho_billing_item_scopes i ON i.region=c.region AND i.organization_id=c.organization_id
   AND i.tenant_slug=c.tenant_slug AND i.connection_revision=c.connection_revision
 JOIN zoho_integrations z ON z.tenant_slug=c.tenant_slug AND z.service='billing'
   AND z.region=c.region AND z.revision=c.connection_revision AND z.enabled=1
   AND json_extract(z.config_json,'$.org_id')=c.organization_id
 JOIN tenants t ON t.slug=c.tenant_slug AND t.status<>'suspended'
 WHERE c.tenant_slug=? AND c.region=? AND c.organization_id=? AND c.connection_revision=?
   AND c.customer_id=? AND i.item_code=?`)
 .bind(row.tenant_slug,row.region,cfg.org_id,row.revision,customerId,itemCode).first();
 return !!grant;
}
