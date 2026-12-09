import assert from 'node:assert/strict';
import {signupFixture} from './helpers/subscription-fixture.mjs';

const fixture = await signupFixture();
const {request, email, firstPassword, secondPassword, mail, db, env, auth} = fixture;
const getCode = marker => new RegExp(marker + '=([a-f0-9]{64})').exec(mail.at(-1))[1];
async function ok(response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
}

try {
  const pricing = await ok(await request('/api/public/plans'));
  assert.equal(pricing.mode, 'sandbox');
  assert.equal(pricing.plan.currency, 'EGP');
  await ok(await request('/api/public/signup', {body:{email:'outside@example.test'}}), 202);
  assert.equal(mail.length, 0);
  await ok(await request('/api/public/signup', {body:{email}}), 202);
  assert.equal(mail.length, 1);
  const code = getCode('verify');
  const verification = await request('/api/public/signup/verify', {body:{code}});
  await ok(verification);
  const enrollment = fixture.toCookie(verification.headers.get('set-cookie'));
  assert.equal((await request('/api/public/signup/verify', {body:{code}})).status, 400);
  const checkoutBody = {organization:'منشأة اختبار ميزان', name:'مدير الاختبار', phone:'+201001234567',
    password:firstPassword, consent:true, termsVersion:pricing.plan.termsVersion, price:pricing.plan.price};
  assert.equal((await request('/api/public/signup/checkout', {body:checkoutBody})).status, 401);
  assert.equal((await request('/api/public/signup/checkout', {cookie:enrollment,body:{...checkoutBody,price:1}})).status, 409);

  fixture.dropIntention(true);
  const attempt = await ok(await request('/api/public/signup/checkout', {cookie:enrollment,body:checkoutBody}),202);
  assert.equal(attempt.state,'checking');
  await ok(await request('/api/public/signup/checkout',{cookie:enrollment,body:checkoutBody}),202);
  assert.equal(fixture.intents.length,1,'A lost checkout response must not create a second recurring payment');
  assert.equal(fixture.intents[0].subscription_plan_id,5001);
  assert.equal((await request('/checkout/return?success=true&order=2001')).status,200);
  assert.equal((await request('/api/client/auth/login',{body:{email,password:firstPassword}})).status,401);
  assert.equal((await request('/api/public/signup/status',{cookie:enrollment})).status,202);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM tenants').first()).n,0);

  const wrong = fixture.payment({amount_cents:1});
  assert.equal((await fixture.transactionHook(wrong, '0'.repeat(128))).status,403);
  await ok(await fixture.transactionHook(wrong));
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM tenants').first()).n,0);
  const first = fixture.payment();
  await Promise.all([fixture.transactionHook(first),fixture.subscriptionHook('Subscription Created')]
    .map(async pending => ok(await pending)));
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM tenants').first()).n,1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM subscription_receipts').first()).n,1);
  assert.equal((await ok(await request('/api/public/signup/status',{cookie:enrollment}))).state,'paid');
  const login = await request('/api/client/auth/login',{body:{email,password:firstPassword}});
  const {user} = await ok(login);
  const tenant = user.tenantSlug;
  const cookie = fixture.toCookie(login.headers.get('set-cookie'));
  assert.equal(user.role,'clinic_admin');
  const active = await ok(await request('/api/client/subscription',{cookie}));
  assert.equal(active.subscription.active,true);
  assert.equal(active.subscription.paidUntil-active.subscription.paidStart,30*86400);
  assert.equal((await request('/api/voice/token',{body:{slug:tenant}})).status,200);
  assert.equal((await db.prepare('SELECT period FROM usage_reservations WHERE tenant_slug=?').bind(tenant).first()).period,
    'paid:' + active.subscription.paidStart);
  console.log('PASS email proof, uncertain checkout recovery and exactly-once paid activation');

  await db.prepare("INSERT INTO tenants(id,slug,name) VALUES ('legacy','tenant-b','Other fixture')").run();
  await db.prepare("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES ('other','tenant-b','other@example.test','test','clinic_admin')").run();
  const other = fixture.toCookie(await auth.createSessionResponse({id:'other',tenantSlug:'tenant-b',role:'clinic_admin',email:'other@example.test'},env));
  await db.prepare("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES ('employee','tenant-b','employee@example.test','test','employee')").run();
  const employee = fixture.toCookie(await auth.createSessionResponse({id:'employee',tenantSlug:'tenant-b',role:'employee',email:'employee@example.test'},env));
  assert.equal((await request('/api/client/channels/telegram/connect',{cookie:employee,body:{token:fixture.botToken,consent:true}})).status,403);
  await ok(await request('/api/client/channels/telegram/connect',{cookie,body:{token:fixture.botToken,consent:true}}));
  assert.equal((await request('/api/client/channels/telegram/connect',{cookie:other,body:{token:fixture.botToken,consent:true}})).status,409);
  assert.equal((await fixture.telegramHook(101,'إيه ساعات العمل؟','invalid')).status,403);
  await db.prepare("INSERT INTO tenant_knowledge(id,tenant_slug,category,faq_text) VALUES ('hours',?,'schedules','ساعات العمل تبدأ الساعة 9')").bind(tenant).run();
  await Promise.all([fixture.telegramHook(101,'إيه ساعات العمل؟'),fixture.telegramHook(101,'إيه ساعات العمل؟')]);
  await fixture.flush();
  assert.equal(fixture.outbound.filter(m => m.provider==='telegram').length,1);
  let {messages} = await ok(await request('/api/client/inbox',{cookie}));
  assert.equal(messages[0].state,'accepted');
  assert.equal(messages[0].reply,'بنفتح من تسعة الصبح.');
  assert.equal((await ok(await request('/api/client/channels',{cookie}))).channels[0].tested,true);
  assert.deepEqual((await ok(await request('/api/client/inbox',{cookie:other}))).messages,[]);
  assert.equal((await request('/api/client/inbox/'+messages[0].id,{cookie:other,body:{action:'close'}})).status,404);
  assert.equal((await request('/api/client/inbox',{cookie:employee})).status,403);

  await fixture.telegramHook(102,'ممكن تخليني أكلم حد؟');
  await fixture.flush();
  ({messages} = await ok(await request('/api/client/inbox?filter=review',{cookie})));
  assert.equal(messages[0].state,'review');
  assert.equal(messages[0].manual,true);
  const handoff = messages[0].id;
  fixture.failTelegram();
  const delivery = await ok(await request('/api/client/inbox/'+handoff,{cookie,body:{action:'reply',text:'أهلًا، إزاي أقدر أساعدك؟'}}));
  assert.equal(delivery.state,'uncertain');
  assert.equal((await request('/api/client/inbox/'+handoff,{cookie,body:{action:'reply',text:'إعادة إرسال'}})).status,409);
  assert.equal(fixture.outbound.filter(m => m.provider==='telegram').length,2);
  await ok(await request('/api/client/inbox/'+handoff,{cookie,body:{action:'close'}}));
  console.log('PASS Telegram connection, tenant and role boundaries, deduplication, handoff and uncertain delivery');

  const metaToken = 'test_meta_access_token_ABCDEFGHIJKLMNOP';
  await ok(await request('/api/client/channels/messenger/connect',{cookie,body:{token:metaToken,assetId:'8021',consent:true}}));
  await ok(await request('/api/client/channels/whatsapp/connect',{cookie:other,body:{token:metaToken,assetId:'8023',businessId:'8022',consent:true}}));
  await db.prepare("INSERT INTO tenant_knowledge(id,tenant_slug,category,faq_text) VALUES ('hours-b','tenant-b','schedules','ساعات العمل تبدأ الساعة 9')").run();
  const messenger = await fixture.metaHook('messenger',{object:'page',entry:[{id:'8021',messaging:[
    {sender:{id:'91332'},recipient:{id:'8021'},timestamp:Date.now(),message:{mid:'synthetic-messenger',text:'إيه ساعات العمل؟'}},
  ]}]});
  assert.equal(messenger.status,200);
  const whatsapp = await fixture.metaHook('whatsapp',{object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{
    metadata:{phone_number_id:'8023'},messages:[
      {id:'synthetic-whatsapp',from:'201234567890',timestamp:String(Math.floor(Date.now()/1000)),type:'text',text:{body:'إيه ساعات العمل؟'}},
    ],
  }}]}]});
  assert.equal(whatsapp.status,200);
  await fixture.flush();
  assert.equal(fixture.outbound.filter(m => m.provider==='messenger').length,1);
  assert.equal(fixture.outbound.filter(m => m.provider==='whatsapp').length,1);
  assert.deepEqual((await ok(await request('/api/client/inbox?channel=whatsapp',{cookie}))).messages,[]);
  assert.deepEqual((await ok(await request('/api/client/inbox?channel=messenger',{cookie:other}))).messages,[]);
  console.log('PASS signed Messenger and WhatsApp events route to their verified assets');

  const failed = fixture.payment({id:4102,integration_id:6002,is_3d_secure:false,success:false,created_at:new Date().toISOString()});
  await ok(await fixture.transactionHook(failed));
  assert.equal((await ok(await request('/api/client/subscription',{cookie}))).subscription.renewalFailed,true);
  const renewed = fixture.payment({id:4103,integration_id:6002,is_3d_secure:false,created_at:new Date(Date.now()+1000).toISOString()});
  await ok(await fixture.subscriptionHook('Successful Transaction'));
  await ok(await fixture.transactionHook(renewed));
  const billed = await ok(await request('/api/client/subscription',{cookie}));
  assert.ok(billed.subscription.paidUntil>active.subscription.paidUntil);
  assert.equal(billed.subscription.renewalFailed,false);
  assert.equal(billed.receipts.length,2);
  const late = fixture.payment({id:4104,integration_id:6002,is_3d_secure:false,created_at:failed.created_at});
  await ok(await fixture.transactionHook(late));
  await ok(await fixture.transactionHook(late));
  const afterLate = await ok(await request('/api/client/subscription',{cookie}));
  assert.equal(afterLate.receipts.length,3);
  assert.equal(afterLate.subscription.paidUntil,billed.subscription.paidUntil);
  await ok(await fixture.transactionHook(first));
  assert.equal((await ok(await request('/api/client/subscription',{cookie}))).subscription.paidUntil,billed.subscription.paidUntil);
  env.MIZAN_SIGNUP_MODE='closed';
  await ok(await request('/api/client/subscription/cancel',{cookie,body:{}}));
  await ok(await request('/api/client/subscription/cancel',{cookie,body:{}}));
  assert.equal(fixture.cancelCalls,1);
  await db.prepare('UPDATE tenant_subscriptions SET paid_until=unixepoch()-1 WHERE tenant_slug=?').bind(tenant).run();
  assert.equal((await request('/api/voice/token',{body:{slug:tenant}})).status,429);
  const count = fixture.outbound.length;
  await fixture.telegramHook(103,'إيه ساعات العمل؟');
  await fixture.flush();
  assert.equal(fixture.outbound.length,count);
  assert.equal((await ok(await request('/api/client/subscription',{cookie}))).subscription.active,false);
  console.log('PASS renewal failure, duplicate and late payment delivery, cancellation, and expiry with billing access');

  await ok(await request('/api/public/password-reset',{body:{email}}),202);
  const reset = getCode('reset');
  await ok(await request('/api/public/password-reset/complete',{body:{code:reset,password:secondPassword}}));
  assert.equal((await request('/api/client/auth/me',{cookie})).status,401);
  assert.equal((await request('/api/client/auth/login',{body:{email,password:firstPassword}})).status,401);
  assert.equal((await request('/api/public/password-reset/complete',{body:{code:reset,password:'different fixture password'}})).status,400);
  const updated = await request('/api/client/auth/login',{body:{email,password:secondPassword}});
  await ok(updated);
  await ok(await request('/api/client/auth/me',{cookie:fixture.toCookie(updated.headers.get('set-cookie'))}));
  await ok(await request('/api/client/auth/me',{cookie:other}));
  console.log('PASS password reset consumes its code and revokes previously issued sessions');
} finally { await fixture.close(); }
