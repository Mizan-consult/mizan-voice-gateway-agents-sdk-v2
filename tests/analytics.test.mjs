import assert from 'node:assert/strict';
import {signupFixture} from './helpers/subscription-fixture.mjs';
const f=await signupFixture();
const {db,auth,env,request}=f;
try {
  db.apply('migration-019.sql');
  db.apply('migration-019.sql');
  const cookies={};
  for(const [slug,role] of [['alpha','clinic_admin'],['beta','clinic_admin'],['hq','super_admin']]){
    await db.prepare('INSERT INTO tenants(id,slug,name) VALUES(?,?,?)').bind(slug,slug,slug).run();
    const email=slug+'@example.test';
    await db.prepare('INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES(?,?,?, ?,?)').bind(slug,slug,email,'unused',role).run();
    cookies[slug]=f.toCookie(await auth.createSessionResponse({id:slug,role,tenantSlug:slug,email},env));
  }
  const now=Math.floor(Date.now()/1000);
  for(const [id,slug,days] of [['one','alpha',1],['two','alpha',15],['three','beta',2]]){
    const time=now-days*86400;
    await db.prepare("INSERT INTO call_sessions(id,tenant_slug,started_at,ended_at) VALUES(?,?,?,?)").bind(id,slug,time,time+45).run();
  }
  const tenant='/api/client/analytics',admin='/api/admin/analytics';
  assert.equal((await request(admin)).status,401);
  assert.equal((await request(admin,{cookie:cookies.alpha})).status,403);
  assert.equal((await request(tenant+'?tenant=beta',{cookie:cookies.alpha})).status,400);
  assert.equal((await request(tenant+'?period=1d',{cookie:cookies.alpha})).status,400);
  assert.equal((await request(tenant,{cookie:cookies.alpha,body:{}})).status,405);
  const get=async(path,cookie)=>{
    const r=await request(path,{cookie});assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);return r.json();
  };
  for(const [period,n] of [['7d',1],['30d',2],['90d',2]]) {
    const r=await get(tenant+'?period='+period,cookies.alpha);
    assert.equal(r.metrics.calls.value,n);assert.equal(r.metrics.avg_duration.value,45);
    assert.equal(r.metrics.first_audio_latency.value,null);assert.equal(r.metrics.voice_remaining.value,null);
    assert.equal(r.series.calls.length,n);assert.ok(r.sources.calls.latest_at);
    assert.ok(!('observed_model_cost' in r.metrics));assert.ok(!('langfuse' in r.sources));
    assert.doesNotMatch(JSON.stringify(r),/example\.test|password|tenant_slug/);
  }
  for(const [slug,mode,amount] of [['alpha','live',1200],['beta','sandbox',9000]]){
    await db.prepare(`INSERT INTO subscription_checkouts(id,email,tenant_slug,organization,mode,plan_id,card_integration,recurring_integration,
      amount_piasters,voice_seconds,messages,concurrency,terms_version,state,activation_id,expires_at)
      VALUES(?,?,?,'test',?,'1','2','3',?,60,5,1,'v1','paid',?,?)`).bind(slug,slug,slug,mode,amount,slug,now).run();
    await db.prepare('INSERT INTO tenant_subscriptions(tenant_slug,checkout_id,provider_id,paid_start,paid_until) VALUES(?,?,?,?,?)')
      .bind(slug,slug,slug,now-100,now+1000).run();
    await db.prepare('INSERT INTO subscription_receipts(transaction_id,tenant_slug,subscription_id,amount_piasters,paid_at,applied_id) VALUES(?,?,?,?,?,?)')
      .bind(slug,slug,slug,amount,now-100,slug).run();
  }
  const r=await get(admin,cookies.hq);
  assert.equal(r.metrics.revenue.value,1200);assert.equal(r.metrics.gross_receipts.value,1200);assert.equal(r.metrics.refunds.value,0);assert.equal(r.metrics.payment_count.value,1);assert.equal(r.metrics.refund_count.value,0);assert.equal(r.metrics.mrr.value,1200);
  assert.equal(r.metrics.arr.value,14400);assert.equal(r.metrics.active_subscriptions.value,1);
  assert.equal(r.metrics.acquired_customers.value,1);assert.equal(r.metrics.retention.value,null);
  assert.equal(r.metrics.observed_model_cost.value,null);assert.equal(r.metrics.margin.value,null);
  assert.equal((await get(tenant,cookies.alpha)).metrics.voice_remaining.value,60);
  await db.prepare("UPDATE subscription_receipts SET reversed_at=unixepoch() WHERE transaction_id='alpha'").run();
  const refunded=await get(admin,cookies.hq);
  assert.equal(refunded.metrics.revenue.value,0);assert.equal(refunded.metrics.gross_receipts.value,1200);assert.equal(refunded.metrics.refunds.value,1200);assert.equal(refunded.metrics.refund_count.value,1);
  // An incomplete finance close must never produce an apparent zero cost or margin.
  const dayEnd=now-now%86400;
  for(let d=1;d<=7;d++) {
    await db.prepare("INSERT INTO analytics_cost_closures VALUES(date(?,'unixepoch'),100,'fixture-invoice',?)")
      .bind(dayEnd-d*86400,now).run();
    if(d===6)assert.equal((await get(admin+'?period=7d',cookies.hq)).metrics.cost_per_call.value,null);
  }
  const closed=await get(admin+'?period=7d',cookies.hq);
  assert.equal(closed.metrics.cost_per_call.value,350);
  assert.equal(closed.metrics.cost_per_tenant.value,350);
  assert.equal(closed.metrics.margin.value,null);
  await db.prepare('DROP TABLE voice_audio_measurements').run();
  const partial=await get(tenant,cookies.alpha);assert.equal(partial.sources.audio.available,false);
  assert.equal(partial.metrics.first_audio_latency.status,'unavailable');assert.equal(partial.metrics.calls.value,2);
  await db.prepare("UPDATE portal_users SET role='employee' WHERE id='hq'").run();
  assert.equal((await request(admin,{cookie:cookies.hq})).status,403);
  await db.prepare("UPDATE tenants SET status='suspended' WHERE slug='alpha'").run();
  assert.equal((await request(tenant,{cookie:cookies.alpha})).status,403);
  console.log('PASS Worker analytics roles, tenant isolation, periods, series, sparse measurements, quota, refunds and sandbox exclusion');
} finally {await f.close();}
