import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SqliteD1, importTs} from './runtime.mjs';

const origin = 'https://mizan-fixture.example.test';
const email = 'buyer@example.test';
const sender = 'billing@example.test';
const firstPassword = 'fixture password before reset';
const secondPassword = 'fixture password after reset';
const botToken = '81234:abcdefghijklmnopqrstuvwxy0123456789';
const hmacSecret = 'fixture_paymob_hmac';
const metaSecret = 'fixture_meta_hmac';
const originalFetch = globalThis.fetch;

const fields = [
  'amount_cents','created_at','currency','error_occured','has_parent_transaction','id','integration_id',
  'is_3d_secure','is_auth','is_capture','is_refunded','is_standalone_payment','is_voided','order.id',
  'owner','pending','source_data.pan','source_data.sub_type','source_data.type','success',
];

export async function signupFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'mizan-commerce-'));
  const db = new SqliteD1(join(dir, 'app.sqlite'));
  const files = ['schema.sql', ...Array.from({length:18}, (_, index) => 'migration-' + String(index + 1).padStart(3, '0') + '.sql'),
    'migration-whatsapp.sql', 'migration-messenger.sql'];
  for (const file of files) db.apply(file);
  db.apply('migration-018.sql');
  const {default:worker} = await importTs('src/index.ts');
  const auth = await importTs('src/lib/auth.ts');
  const webhook = {telegram:null};
  const mail = [], jobs = [], outbound = [], intents = [];
  const payments = new Map();
  const subscription = {id:3001,initial_transaction:4101,plan_id:5001,integration:6002,amount_cents:150000,frequency:30,state:'active'};
  let currentTransaction;
  let telegramReject;
  let cancelCalls = 0;
  let dropIntentionResponse = false;
  const env = {
    DB:db, SESSION_SECRET:'local-subscription-fixture-key-32-bytes-minimum', CONTACT_ENC_KEY:Buffer.alloc(32, 37).toString('base64'),
    ENVIRONMENT:'preview', ZOHO_MAIL_TRANSPORT:'api', ZOHO_MAIL_API_TEST_RECIPIENT:email, ZOHO_MAIL_FROM:sender,
    ZOHO_MAIL_API_CLIENT_ID:'fixture-client', ZOHO_MAIL_API_CLIENT_SECRET:'fixture-client-secret', ZOHO_MAIL_API_REFRESH_TOKEN:'fixture-refresh',
    BACKGROUND_QUEUE:{send:async message => jobs.push(message), sendBatch:async batch => jobs.push(...batch.map(entry => entry.body))},
    TENANT_CONFIG:{get:async()=>null, put:async()=>{}, delete:async()=>{}},
    AI:{}, PRIMARY_LLM:'synthetic-model', ASSETS:{fetch:async()=>new Response('Not found',{status:404})},
    MIZAN_ACCOUNT_ORIGIN:origin, MIZAN_SIGNUP_MODE:'sandbox', MIZAN_SIGNUP_TEST_EMAIL:email,
    MIZAN_PLAN_AMOUNT_PIASTERS:'150000', MIZAN_PLAN_VOICE_MINUTES:'60', MIZAN_PLAN_MESSAGES:'20', MIZAN_PLAN_CONCURRENT_CALLS:'1',
    PAYMOB_TEST_SECRET_KEY:'fixture-test-secret', PAYMOB_TEST_PUBLIC_KEY:'fixture-test-public', PAYMOB_TEST_API_KEY:'fixture-test-api',
    PAYMOB_TEST_HMAC_SECRET:hmacSecret, PAYMOB_TEST_CARD_INTEGRATION:'6001', PAYMOB_TEST_RECURRING_INTEGRATION:'6002', PAYMOB_TEST_PLAN_ID:'5001',
    MIZAN_CUSTOMER_MESSAGING:'enabled', MIZAN_META_CHANNELS:'messenger,whatsapp', MIZAN_META_APP_ID:'7011',
    META_APP_SECRET:metaSecret, META_GRAPH_VERSION:'v27.0', META_VERIFY_TOKEN:'fixture-messenger',
    WHATSAPP_VERIFY_TOKEN:'fixture-whatsapp',
  };
  const toCookie = header => header.split(';')[0];
  const workerRequest = (path, options = {}) => {
    const headers = new Headers(options.headers);
    if (options.cookie) headers.set('Cookie', options.cookie);
    if (options.body !== undefined) {
      if (!headers.has('Origin')) headers.set('Origin', origin);
      headers.set('Content-Type', 'application/json');
    }
    return worker.fetch(new Request(origin + path, {
      method: options.method || (options.body !== undefined ? 'POST' : 'GET'),
      headers, body:options.body !== undefined ? JSON.stringify(options.body) : undefined,
    }), env, {waitUntil(){}});
  };

  globalThis.fetch = async (address, init = {}) => {
    const url = new URL(address);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const path = url.pathname;
    if (url.hostname === 'accounts.zoho.com') return Response.json({access_token:'fixture-mail-access'});
    if (url.hostname === 'mail.zoho.com') {
      if (path === '/api/accounts') return Response.json({status:{code:200},data:[{accountId:'1234',primaryEmailAddress:sender}]});
      if (path === '/api/accounts/1234/messages') {
        mail.push(body.content);
        return Response.json({status:{code:200}});
      }
    }

    if (url.origin === 'https://accept.paymob.com') {
      if (path === '/api/auth/tokens') return Response.json({token:'fixture-paymob-session'});
      if (path.endsWith('/subscription-plans')) {
        return Response.json({results:[{id:5001,frequency:30,is_active:true,integration:6002,amount_cents:150000,use_transaction_amount:false}]});
      }
      if (path === '/v1/intention/') {
        intents.push(body);
        if (dropIntentionResponse) throw new Error('Synthetic response interrupted');
        return Response.json({intention_order_id:2001,client_secret:'fixture_checkout_secret'});
      }
      if (path === '/api/ecommerce/orders/transaction_inquiry') {
        return currentTransaction ? Response.json(currentTransaction) : new Response(null,{status:404});
      }
      if (path === '/api/acceptance/subscriptions') {
        const id = Number(url.searchParams.get('transaction'));
        return Response.json({results:payments.has(id) ? [subscription] : []});
      }
      if (path === '/api/acceptance/subscriptions/3001') return Response.json(subscription);
      if (path === '/api/acceptance/subscriptions/3001/last-transaction') return Response.json(currentTransaction ?? {});
      if (path === '/api/acceptance/subscriptions/3001/cancel') {
        cancelCalls++;
        subscription.state = 'canceled';
        return Response.json(subscription);
      }
      const match = /^\/api\/acceptance\/transactions\/(\d+)$/.exec(path);
      if (match) return payments.has(Number(match[1])) ? Response.json(payments.get(Number(match[1]))) : new Response(null,{status:404});
    }

    if (url.origin === 'https://api.telegram.org' && path.startsWith('/bot' + botToken + '/')) {
      if (path.endsWith('/getMe')) return Response.json({ok:true,result:{is_bot:true,id:81234,username:'mizan_fixture_bot'}});
      if (path.endsWith('/setWebhook')) { webhook.telegram = body; return Response.json({ok:true,result:true}); }
      if (path.endsWith('/getWebhookInfo')) return Response.json({ok:true,result:{url:webhook.telegram.url}});
      if (path.endsWith('/sendMessage')) {
        outbound.push({provider:'telegram', ...body});
        if (telegramReject === 'timeout') throw new Error('Synthetic provider timeout');
        return Response.json({ok:true,result:{message_id:901}});
      }
    }
    if (url.origin === 'https://graph.facebook.com') {
      if (path.endsWith('/debug_token')) return Response.json({data:{is_valid:true,app_id:'7011'}});
      if (path.endsWith('/me')) return Response.json({id:'8021',name:'صفحة اختبار'});
      if (path.endsWith('/8022/phone_numbers')) return Response.json({data:[{id:'8023',display_phone_number:'+201234567890'}]});
      if (path.endsWith('/subscribed_apps')) return Response.json({success:true});
      if (path.endsWith('/8021/messages')) {
        outbound.push({provider:'messenger', ...body});
        return Response.json({message_id:'fixture-messenger-receipt'});
      }
      if (path.endsWith('/8023/messages')) {
        outbound.push({provider:'whatsapp', ...body});
        return Response.json({messages:[{id:'fixture-whatsapp-receipt'}]});
      }
    }
    throw new Error('Unexpected external provider request in subscription fixture: ' + url.hostname);
  };
  globalThis.__mizanGenerate = async ({messages}) => ({
    text: messages.at(-1).content.includes('ساعات العمل') ? 'بنفتح من تسعة الصبح.' : 'NEEDS_REVIEW',
  });

  function payment(overrides = {}) {
    const tx = {
      id:4101, amount_cents:150000, currency:'EGP', integration_id:6001, created_at:new Date(Date.now()-3000).toISOString(),
      order:{id:2001,merchant_order_id:intents.at(-1)?.special_reference}, pending:false, success:true,
      error_occured:false, has_parent_transaction:false, is_3d_secure:true, is_auth:false, is_capture:false,
      is_refunded:false, is_standalone_payment:true, is_voided:false, owner:81,
      source_data:{pan:'0000',sub_type:'Test',type:'card'}, ...overrides,
    };
    payments.set(tx.id, tx);
    currentTransaction = tx;
    return tx;
  }
  function transactionHook(tx, signature) {
    const message = fields.map(field => field.split('.').reduce((obj,key) => obj?.[key],tx) ?? '').join('');
    const hmac = signature ?? createHmac('sha512',hmacSecret).update(message).digest('hex');
    return workerRequest('/webhooks/paymob/sandbox/transaction?hmac=' + hmac, {body:{type:'TRANSACTION',obj:tx}});
  }
  function subscriptionHook(trigger) {
    const hmac = createHmac('sha512',hmacSecret).update(trigger + 'for' + subscription.id).digest('hex');
    return workerRequest('/webhooks/paymob/sandbox/subscription', {body:{trigger_type:trigger,subscription_data:{id:subscription.id},hmac}});
  }
  function telegramHook(update, text, secret = webhook.telegram.secret_token) {
    const route = new URL(webhook.telegram.url).pathname;
    return workerRequest(route, {headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:{
      update_id:update, message:{chat:{id:91234,type:'private'},from:{first_name:'اسم تجريبي'},text,date:Math.floor(Date.now()/1000)},
    }});
  }
  function metaHook(provider, value) {
    const signature = createHmac('sha256',metaSecret).update(JSON.stringify(value)).digest('hex');
    return workerRequest('/webhooks/meta/' + provider, {headers:{'x-hub-signature-256':'sha256='+signature},body:value});
  }
  async function flush() {
    while (jobs.length) {
      const body = jobs.shift();
      let acked = false;
      await worker.queue({messages:[{id:'synthetic-message',body,ack(){acked=true;},retry(){}}]},env);
      assert.ok(acked,'Expected the background job to finish');
    }
  }

  return {worker, db, env, origin, email, firstPassword, secondPassword, botToken, toCookie, mail, jobs, outbound, intents,
    request:workerRequest, payment, transactionHook, subscriptionHook, telegramHook, metaHook, flush, auth,
    get cancelCalls(){return cancelCalls;}, failTelegram(){telegramReject='timeout';},
    dropIntention(value){dropIntentionResponse=value;},
    async close() { globalThis.fetch=originalFetch; delete globalThis.__mizanGenerate; rmSync(dir,{force:true,recursive:true}); },
  };
}
