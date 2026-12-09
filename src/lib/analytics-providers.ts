export interface RemoteAnalyticsEnv {
  ENVIRONMENT?:string;
  LANGFUSE_BASE_URL?:string;
  LANGFUSE_PUBLIC_KEY?:string;
  LANGFUSE_SECRET_KEY?:string;
  ANALYTICS_ACCOUNT_ID?:string;
  ANALYTICS_READ_TOKEN?:string;
}
type Row=Record<string,unknown>;
type SourceReason='not_configured'|'authentication_failed'|'rate_limited'|'upstream_error'|'invalid_response'|'timeout_or_network';
type SourceState={available:boolean;latest_at:string|null;reason?:SourceReason};
class SourceError extends Error { constructor(readonly reason:SourceReason){super(reason);} }
function reason(error:unknown):SourceReason {
  return error instanceof SourceError?error.reason:'timeout_or_network';
}
function numeric(value:unknown) {
  if(typeof value!=='number' && (typeof value!=='string'||!value.trim())) return null;
  const n=Number(value);
  return Number.isFinite(n)&&n>=0?n:null;
}
async function read(url:URL|string,options:RequestInit):Promise<Row[]> {
  const res=await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(4000)});
  if(!res.ok) throw new SourceError(res.status===401||res.status===403?'authentication_failed':res.status===429?'rate_limited':'upstream_error');
  let payload: {data?:Row[]};
  try { payload=await res.json<{data?:Row[]}>(); } catch { throw new SourceError('invalid_response'); }
  const data=payload?.data;
  if(!Array.isArray(data)||data.some(row=>!row||typeof row!=='object'||Array.isArray(row))) throw new SourceError('invalid_response');
  return data;
}
export async function remoteAnalytics(env:RemoteAnalyticsEnv,start:number,end:number) {
  const sources:Record<string,SourceState>={
    langfuse:{available:false,latest_at:null,reason:'not_configured'}, analytics_engine:{available:false,latest_at:null,reason:'not_configured'}
  };
  let models:{category:string;value:number}[]|null=null;
  let tokens:number|null=null,cost:number|null=null,events:number|null=null;
  async function langfuse() {
    if(!env.LANGFUSE_BASE_URL||!env.LANGFUSE_PUBLIC_KEY||!env.LANGFUSE_SECRET_KEY) return;
    const url=new URL('/api/public/v2/metrics',env.LANGFUSE_BASE_URL);
    if(url.protocol!=='https:') throw new SourceError('invalid_response');
    url.searchParams.set('query',JSON.stringify({
      view:'observations',metrics:[{measure:'count',aggregation:'count'},{measure:'totalTokens',aggregation:'sum'},
        {measure:'totalCost',aggregation:'sum'}],dimensions:[{field:'providedModelName'}],
      filters:[{column:'type',type:'string',operator:'=',value:'GENERATION'},
        {column:'environment',type:'string',operator:'=',value:env.ENVIRONMENT||'development'}],
      fromTimestamp:new Date(start*1000).toISOString(),toTimestamp:new Date(end*1000).toISOString()
    }));
    const rows=await read(url,{headers:{Authorization:'Basic '+btoa(env.LANGFUSE_PUBLIC_KEY+':'+env.LANGFUSE_SECRET_KEY)}});
    models=rows.map(r=>{
      const count=numeric(r.count_count);
      if(count===null) throw new SourceError('invalid_response');
      return {category:typeof r.providedModelName==='string'?r.providedModelName:'unknown',value:count};
    });
    // Missing usage/prices may be aggregated to zero upstream. Only publish positive observed totals.
    function observed(key:string) {
      const sum=rows.reduce((n,row)=>n+(numeric(row[key])??0),0);
      return sum>0?sum:null;
    }
    tokens=observed('sum_totalTokens'); cost=observed('sum_totalCost');
    sources.langfuse={available:true,latest_at:null};
  }
  async function engine() {
    if(!env.ANALYTICS_READ_TOKEN||!env.ANALYTICS_ACCOUNT_ID||!/^[a-f0-9]{32}$/.test(env.ANALYTICS_ACCOUNT_ID)) return;
    const rows=await read('https://api.cloudflare.com/client/v4/accounts/'+env.ANALYTICS_ACCOUNT_ID+'/analytics_engine/sql',{
      method:'POST',headers:{Authorization:'Bearer '+env.ANALYTICS_READ_TOKEN,'Content-Type':'text/plain'},
      body:`SELECT sum(_sample_interval) AS events,max(toUInt32(timestamp)) AS latest FROM mizan_voice_latency
        WHERE toUInt32(timestamp) BETWEEN ${start} AND ${end} FORMAT JSON`
    });
    const latest=numeric(rows[0]?.latest);
    events=latest?numeric(rows[0]?.events):null;
    sources.analytics_engine={available:true,latest_at:latest?new Date(latest*1000).toISOString():null};
  }
  await Promise.all([
    langfuse().catch(error=>{sources.langfuse={available:false,latest_at:null,reason:reason(error)};}),
    engine().catch(error=>{sources.analytics_engine={available:false,latest_at:null,reason:reason(error)};})
  ]);
  return {sources,models,metrics:[
    {source:'langfuse',key:'observed_tokens',unit:'tokens',value:tokens,estimated:false},
    {source:'langfuse',key:'observed_model_cost',unit:'USD',value:cost,estimated:true},
    {source:'analytics_engine',key:'voice_metric_events',unit:'count',value:events,estimated:true}
  ]};
}
