// The company classes expose Worker RPC only. The HTTP router remains the voice gateway.
export {default,MizanVoiceAgent} from './index';
import {DurableObject} from 'cloudflare:workers';
import {Lifecycle} from 'agents/lifecycle';
import {ThinkHarness} from 'agents/harness/think';
import {PiHarness} from 'agents/harness/pi';
import {createAI as thinkModel,type CloudflareLanguageModelId} from 'agents/models/ai-sdk';
import {createAI as piModel} from 'agents/models/pi-ai';
import {createModels} from '@earendil-works/pi-ai/models';
import {Harness} from '@earendil-works/pi-durable';
import {companyTools,TENANT_SLUG,type TenantToolScope} from './lib/company-tools';

interface RuntimeEnv {AI:Ai; COMPANY_MODEL:CloudflareLanguageModelId; DB:D1Database}
export class CompanyThink extends DurableObject<RuntimeEnv> {
 private harness=new ThinkHarness({model:thinkModel({binding:this.env.AI})(this.env.COMPANY_MODEL),maxSteps:1});
 readonly lifecycle=Lifecycle.install(this).use(this.harness);
 async draft(prompt:string,id:string){
  const result=await this.harness.prompt(prompt,{operationId:id});
  return result.status==='done' ? result.text||'' : '';
 }
}
export class CompanyPi extends DurableObject<RuntimeEnv> {
 // One scope object for this object's lifetime. The tenant is set from the job
 // record before each run, so a tool call can never choose its own tenant.
 private tenantScope:TenantToolScope={DB:this.env.DB,tenantSlug:null};
 private ai=piModel({binding:this.env.AI});
 private harness=new PiHarness({
  harness:({storage,context,onWake})=>{
   const models=createModels();
   models.setProvider(this.ai.provider);
   return Harness.open(storage,{models,registry:companyTools(this.tenantScope),onWake,settings:{retry:{enabled:false}}},context);
  },
  defaults:{model:this.ai(this.env.COMPANY_MODEL),thinkingLevel:'low'}
 });
 readonly lifecycle=Lifecycle.install(this).use(this.harness);
 async draft(prompt:string,id:string,tenantSlug:string){
  if(typeof tenantSlug!=='string'||!TENANT_SLUG.test(tenantSlug))throw new Error('Invalid tenant scope');
  this.tenantScope.tenantSlug=tenantSlug;
  const result=await this.harness.prompt(prompt,{operationId:id});
  return result.status==='done' ? result.text||'' : '';
 }
}
