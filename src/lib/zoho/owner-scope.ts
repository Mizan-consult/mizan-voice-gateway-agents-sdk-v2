import { accessToken, connection, validId, zohoRequest, ZohoError, type ZohoEnv, type Connection } from "./connection";

export type OwnerExportService = "crm" | "desk";
type Scope = {organization_id:string; connection_revision:string; region:string};
async function proveOrganization(env:ZohoEnv, row:Connection, expected:string, fetcher:typeof fetch) {
  const access=await accessToken(env,row.tenant_slug,row.service,fetcher);
  if(access.row.revision!==row.revision)throw new ZohoError("zoho_connection_changed",409);
  if(row.service==="crm") {
    const response=await zohoRequest(env,access,"/crm/v8/org",{method:"GET"},fetcher);
    if(!Array.isArray(response?.org)||response.org.length!==1||response.org[0]?.id!==expected||response.org[0]?.type==="sandbox")throw new ZohoError("zoho_organization_unverified",409);
  } else {
    const cfg=JSON.parse(row.config_json);
    if(cfg.org_id!==expected)throw new ZohoError("zoho_organization_unverified",409);
    const response=await zohoRequest(env,access,"/api/v1/organizations/"+expected,{method:"GET"},fetcher);
    if(response?.id!==expected)throw new ZohoError("zoho_organization_unverified",409);
    const dept=await zohoRequest(env,access,"/api/v1/departments/"+cfg.department_id,{method:"GET",headers:{orgId:expected}},fetcher);
    if(dept?.id!==cfg.department_id||dept?.isEnabled===false)throw new ZohoError("zoho_department_unverified",409);
  }
}
export async function verifyOwnerScope(env:ZohoEnv,slug:string,service:OwnerExportService,organizationId:unknown,actorId:string,fetcher:typeof fetch=fetch) {
  if(!validId(organizationId)||!actorId)throw new ZohoError("zoho_invalid_organization",400);
  const row=await connection(env,slug,service);
  await proveOrganization(env,row,organizationId,fetcher);
  // Unique provider organization ownership is enforced by D1, not a model or an application precheck.
  // Mapping is not portable across credential revisions. A provider org cannot be reassigned to another tenant here.
  const existing=await env.DB.prepare("SELECT organization_id,region FROM zoho_owner_scopes WHERE tenant_slug=? AND service=?").bind(slug,service).first<Scope>();
  if(existing&&(existing.organization_id!==organizationId||existing.region!==row.region))throw new ZohoError("zoho_scope_reassignment_requires_review",409);
  try {
    const saved=await env.DB.prepare(`INSERT INTO zoho_owner_scopes(tenant_slug,service,region,organization_id,connection_revision,verified_by)
      SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM zoho_integrations WHERE tenant_slug=? AND service=? AND revision=? AND enabled=1)
      ON CONFLICT(tenant_slug,service) DO UPDATE SET connection_revision=excluded.connection_revision,verified_by=excluded.verified_by,verified_at=unixepoch()
      WHERE zoho_owner_scopes.organization_id=excluded.organization_id AND zoho_owner_scopes.region=excluded.region`)
      .bind(slug,service,row.region,organizationId,row.revision,actorId,slug,service,row.revision).run();
    if(!saved.meta.changes)throw new ZohoError("zoho_scope_not_saved",409);
  } catch(error) {
    if(error instanceof ZohoError)throw error;
    throw new ZohoError("zoho_scope_conflict_or_unavailable",409);
  }
  return {status:"organization_verified",service,organization_id:organizationId,commercial_license_verified:false};
}
export async function currentOwnerScope(env:ZohoEnv,slug:string,service:OwnerExportService,live=false,fetcher:typeof fetch=fetch) {
  const active=await env.DB.prepare("SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended'").bind(slug).first();
  if(!active)throw new ZohoError("zoho_tenant_inactive",403);
  const row=await connection(env,slug,service);
  const scope=await env.DB.prepare("SELECT organization_id,region,connection_revision FROM zoho_owner_scopes WHERE tenant_slug=? AND service=?").bind(slug,service).first<Scope>();
  if(!scope||scope.connection_revision!==row.revision||scope.region!==row.region)throw new ZohoError("zoho_owner_scope_not_verified",409);
  if(live)await proveOrganization(env,row,scope.organization_id,fetcher);
  const current=await connection(env,slug,service);
  if(current.revision!==row.revision)throw new ZohoError("zoho_connection_changed",409);
  return current;
}
