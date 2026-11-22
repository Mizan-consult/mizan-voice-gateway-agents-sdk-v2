// The company classes expose Worker RPC only. The HTTP router remains the voice gateway.
export {default,MizanVoiceAgent} from './index';
import {DurableObject} from 'cloudflare:workers';
import {Lifecycle} from 'agents/lifecycle';
import {ThinkHarness} from 'agents/harness/think';
import {PiHarness} from 'agents/harness/pi';
import {createAI as thinkModel,type CloudflareLanguageModelId} from 'agents/models/ai-sdk';
import {createAI as piModel} from 'agents/models/pi-ai';
import {createModels} from '@earendil-works/pi-ai/models';
import {createRegistry,Harness} from '@earendil-works/pi-durable';

interface RuntimeEnv {AI:Ai; COMPANY_MODEL:CloudflareLanguageModelId}
export class CompanyThink extends DurableObject<RuntimeEnv> {
 private harness=new ThinkHarness({model:thinkModel({binding:this.env.AI})(this.env.COMPANY_MODEL),maxSteps:1});
 readonly lifecycle=Lifecycle.install(this).use(this.harness);
 async draft(prompt:string,id:string){
  const result=await this.harness.prompt(prompt,{operationId:id});
  return result.status==='done' ? result.text||'' : '';
 }
}
export class CompanyPi extends DurableObject<RuntimeEnv> {
 private ai=piModel({binding:this.env.AI});
 private harness=new PiHarness({
  harness:({storage,context,onWake})=>{
   const models=createModels();
   models.setProvider(this.ai.provider);
   return Harness.open(storage,{models,registry:createRegistry(),onWake,settings:{retry:{enabled:false}}},context);
  },
  defaults:{model:this.ai(this.env.COMPANY_MODEL),thinkingLevel:'low'}
 });
 readonly lifecycle=Lifecycle.install(this).use(this.harness);
 async draft(prompt:string,id:string){
  const result=await this.harness.prompt(prompt,{operationId:id});
  return result.status==='done' ? result.text||'' : '';
 }
}
