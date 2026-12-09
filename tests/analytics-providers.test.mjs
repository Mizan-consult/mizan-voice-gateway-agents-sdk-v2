import assert from 'node:assert/strict';
import {remoteAnalytics} from '../src/lib/analytics-providers.ts';
const env={ENVIRONMENT:'production',LANGFUSE_BASE_URL:'https://cloud.langfuse.com',LANGFUSE_PUBLIC_KEY:'fixture',
  LANGFUSE_SECRET_KEY:'fixture',ANALYTICS_ACCOUNT_ID:'1'.repeat(32),ANALYTICS_READ_TOKEN:'fixture'};
const original=globalThis.fetch;
try {
  globalThis.fetch=async(url,opts)=>{
    assert.equal(opts.redirect,'error');
    if(String(url).startsWith('https://cloud.langfuse.com/')) {
      const q=JSON.parse(new URL(url).searchParams.get('query'));
      assert.equal(q.filters.find(f=>f.column==='environment').value,'production');
      return Response.json({data:[{providedModelName:'voice-model',count_count:'9',sum_totalTokens:42,sum_totalCost:'0.02'}]});
    }
    assert.match(opts.body,/sum\(_sample_interval\)/);
    return Response.json({data:[{events:'12',latest:101}]});
  };
  const r=await remoteAnalytics(env,100,200);
  assert.deepEqual(r.models,[{category:'voice-model',value:9}]);
  assert.deepEqual(r.metrics.map(m=>m.value),[42,0.02,12]);
  assert.equal(r.sources.analytics_engine.latest_at,'1970-01-01T00:01:41.000Z');
  globalThis.fetch=async()=>Response.json({data:[]});
  const empty=await remoteAnalytics(env,100,200);
  assert.equal(empty.sources.langfuse.available,true);assert.deepEqual(empty.metrics.map(m=>m.value),[null,null,null]);
  globalThis.fetch=async()=>new Response(null,{status:429});
  const failed=await remoteAnalytics(env,100,200);
  assert.equal(failed.sources.langfuse.available,false);assert.equal(failed.sources.analytics_engine.available,false);
  assert.equal(failed.sources.langfuse.reason,'rate_limited');
  globalThis.fetch=async()=>new Response(null,{status:403});
  assert.equal((await remoteAnalytics(env,100,200)).sources.analytics_engine.reason,'authentication_failed');
  assert.equal((await remoteAnalytics({},100,200)).sources.langfuse.reason,'not_configured');
  globalThis.fetch=async()=>Response.json({data:[null]});
  assert.equal((await remoteAnalytics(env,100,200)).sources.langfuse.reason,'invalid_response');
  console.log('PASS provider aggregates, numeric parsing, empty telemetry and unavailable upstreams');
}finally{globalThis.fetch=original;}
