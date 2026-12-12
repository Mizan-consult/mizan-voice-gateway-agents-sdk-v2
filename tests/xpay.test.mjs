// Acceptance verification for XPay payments (manual monthly renewal).
// Uses the real schema + migrations in in-memory SQLite and the real modules
// bundled with esbuild. XPay's API is replaced by a local fake fetcher.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {build} from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const ORIGIN = 'https://mizanconsult.com';
const SECRET = 'test-session-secret-0123456789abcdef';
const WEBHOOK_SECRET = 'whsec_test_0123456789abcdef';
const DAY = 86400, PERIOD = 30 * DAY;

const schema = fs.readFileSync(root + 'schema.sql', 'utf8');
const migrations = fs.readdirSync(root).filter(name => /^migration-0\d+\.sql$/.test(name)).sort()
  .map(name => fs.readFileSync(root + name, 'utf8'));

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  for (const migration of migrations) db.exec(migration);
  return db;
}

function d1For(db) {
  return {
    prepare(sql) {
      let args = [];
      const statement = () => db.prepare(sql);
      return {
        bind(...values) { args = values; return this; },
        async first() { return statement().get(...args) ?? null; },
        async all() { return {results: statement().all(...args)}; },
        async run() { const result = statement().run(...args); return {meta: {changes: result.changes}}; },
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

const bundle = await build({
  stdin: {
    contents: `
      export * from './src/lib/subscriptions/xpay.ts';
      export { tenantEntitled } from './src/lib/entitlements.ts';
    `,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

function envFor(db, overrides = {}) {
  return {
    DB: d1For(db), SESSION_SECRET: SECRET, MIZAN_ACCOUNT_ORIGIN: ORIGIN,
    CONTACT_ENC_KEY: 'a'.repeat(64),
    XPAY_SECRET_KEY: 'sk_test_abc', XPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MIZAN_PLAN_AMOUNT_PIASTERS: '149900', MIZAN_PLAN_VOICE_MINUTES: '50',
    MIZAN_PLAN_MESSAGES: '1000', MIZAN_PLAN_CONCURRENT_CALLS: '2',
    ...overrides,
  };
}

function addTenant(db, slug = 'demo') {
  db.prepare(`INSERT INTO tenants(id,slug,name,plan_tier,max_concurrent_sessions) VALUES (?,?,?,?,1)`)
    .run('c_' + slug, slug, 'منشأة تجريبية', 'self_serve');
  db.prepare(`INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES (?,?,?,?,?)`)
    .run('u_' + slug, slug, slug + '@example.com', 'x', 'clinic_admin');
}

function addInvoice(db, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const invoice = {
    id: 'xpi_test1', tenant_slug: 'demo', plan_id: 'mizan-business', amount_piasters: 149900,
    voice_seconds: 3000, messages: 1000, concurrency: 2, period_start: now, period_end: now + PERIOD,
    checkout_session_id: 'cs_test_abc123', expires_at: now + DAY, ...overrides,
  };
  db.prepare(`INSERT INTO xpay_invoices
    (id,tenant_slug,plan_id,amount_piasters,voice_seconds,messages,concurrency,period_start,period_end,
      status,checkout_session_id,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?)`)
    .run(invoice.id, invoice.tenant_slug, invoice.plan_id, invoice.amount_piasters, invoice.voice_seconds,
      invoice.messages, invoice.concurrency, invoice.period_start, invoice.period_end,
      invoice.checkout_session_id, invoice.expires_at);
  return invoice;
}

function sign(body, secret = WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

let sequence = 0;
function event(type = 'checkout.session.completed', object = {}) {
  sequence += 1;
  return {
    id: `evt_test_${sequence}`,
    type,
    data: {object: {
      id: 'cs_test_abc123', object: 'checkout.session', paymentStatus: 'paid',
      amountTotal: 149900, currency: 'EGP', metadata: {invoice_id: 'xpi_test1'},
      paymentIntent: {id: 'pi_test_1'}, ...object,
    }},
  };
}

async function deliver(env, payload, secret = WEBHOOK_SECRET) {
  const body = JSON.stringify(payload);
  return mod.xpayWebhook(new Request(ORIGIN + '/webhooks/xpay', {
    method: 'POST', headers: {'XPay-Signature': sign(body, secret)}, body,
  }), env);
}

function stored(db, sql, ...args) { return db.prepare(sql).get(...args); }

function fakeFetch() {
  const calls = [];
  let created = 0;
  const fetcher = async (url, init = {}) => {
    calls.push({url: String(url), body: init.body ? JSON.parse(init.body) : null, headers: init.headers});
    created += 1;
    return new Response(JSON.stringify({id: 'cs_test_' + created, url: 'https://checkout.xpay.app/c/cs_test_' + created}),
      {status: 200, headers: {'content-type': 'application/json'}});
  };
  return {calls, fetcher};
}

test('plan and configuration are validated server-side', () => {
  const env = envFor(freshDb());
  assert.equal(mod.xpayPlan(env).amount, 149900);
  assert.equal(mod.xpayPlan({...env, MIZAN_PLAN_AMOUNT_PIASTERS: '0'}), null);
  assert.equal(mod.xpayConfig(env).mode, 'sandbox');
  assert.equal(mod.xpayConfig({...env, XPAY_SECRET_KEY: 'sk_live_abc'}).mode, 'live');
  assert.equal(mod.xpayConfig({...env, XPAY_WEBHOOK_SECRET: undefined}), null);
});

test('webhook signatures reject tampering, replay and wrong secrets', async () => {
  const body = '{"id":"evt_1"}';
  const now = Math.floor(Date.now() / 1000);
  assert.equal(await mod.verifyXPaySignature(body, sign(body), WEBHOOK_SECRET, now), true);
  assert.equal(await mod.verifyXPaySignature(body + ' ', sign(body), WEBHOOK_SECRET, now), false);
  assert.equal(await mod.verifyXPaySignature(body, sign(body, 'whsec_other'), WEBHOOK_SECRET, now), false);
  assert.equal(await mod.verifyXPaySignature(body, sign(body, WEBHOOK_SECRET, now - 1000), WEBHOOK_SECRET, now), false);
  assert.equal(await mod.verifyXPaySignature(body, 't=abc,v1=zz', WEBHOOK_SECRET, now), false);
});

test('a verified payment activates a subscription exactly once', async () => {
  const db = freshDb();
  addTenant(db);
  addInvoice(db);
  const env = envFor(db);

  const response = await deliver(env, event());
  assert.equal(response.status, 200);
  const invoice = stored(db, 'SELECT * FROM xpay_invoices WHERE id=?', 'xpi_test1');
  assert.equal(invoice.status, 'paid');
  const subscription = stored(db, 'SELECT * FROM tenant_subscriptions WHERE tenant_slug=?', 'demo');
  assert.equal(subscription.paid_until, invoice.period_end);
  assert.equal(subscription.renewal, 'cancelled');
  assert.equal(stored(db, 'SELECT COUNT(*) AS n FROM subscription_receipts').n, 1);
  assert.equal(await mod.tenantEntitled(env.DB, 'demo'), true);

  // Same event delivered again: no double extension, no second receipt.
  await deliver(env, event('checkout.session.completed', {metadata: {invoice_id: 'xpi_test1'}}));
  assert.equal(stored(db, 'SELECT paid_until FROM tenant_subscriptions WHERE tenant_slug=?', 'demo').paid_until,
    subscription.paid_until);
  assert.equal(stored(db, 'SELECT COUNT(*) AS n FROM subscription_receipts').n, 1);

  // The exact same event ID is ignored even if the payload is replayed.
  const replay = event();
  await deliver(env, replay);
  await deliver(env, replay);
  assert.equal(stored(db, 'SELECT COUNT(*) AS n FROM subscription_receipts').n, 1);
});

test('an early renewal extends by exactly one period', async () => {
  const db = freshDb();
  addTenant(db);
  addInvoice(db);
  const env = envFor(db);
  await deliver(env, event());
  const first = stored(db, 'SELECT paid_until FROM tenant_subscriptions WHERE tenant_slug=?', 'demo').paid_until;

  addInvoice(db, {id: 'xpi_test2', period_start: first, period_end: first + PERIOD, checkout_session_id: 'cs_test_second'});
  await deliver(env, event('checkout.session.completed', {id: 'cs_test_second', metadata: {invoice_id: 'xpi_test2'},
    paymentIntent: {id: 'pi_test_2'}}));
  assert.equal(stored(db, 'SELECT paid_until FROM tenant_subscriptions WHERE tenant_slug=?', 'demo').paid_until,
    first + PERIOD);
});

test('failed or mismatched payments grant nothing', async () => {
  const db = freshDb();
  addTenant(db);
  addInvoice(db);
  const env = envFor(db);

  await deliver(env, event('checkout.session.completed', {paymentStatus: 'unpaid'}));
  assert.equal(stored(db, 'SELECT status FROM xpay_invoices WHERE id=?', 'xpi_test1').status, 'pending');

  await deliver(env, event('checkout.session.completed', {amountTotal: 100}));
  assert.equal(stored(db, 'SELECT status FROM xpay_invoices WHERE id=?', 'xpi_test1').status, 'pending');
  assert.equal(stored(db, 'SELECT COUNT(*) AS n FROM tenant_subscriptions').n, 0);

  const bad = await deliver(env, event(), 'whsec_wrong');
  assert.equal(bad.status, 400);
  assert.equal(stored(db, 'SELECT COUNT(*) AS n FROM xpay_events').n, 0);
});

test('checkout uses the server plan amount and reuses the pending invoice', async () => {
  const db = freshDb();
  addTenant(db);
  const env = envFor(db);
  const fake = fakeFetch();
  globalThis.fetch = fake.fetcher;
  try {
    const first = await mod.createXPayInvoice(env, 'demo');
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].body.lineItems[0].priceData.unitAmount, 149900);
    assert.equal(fake.calls[0].body.metadata.tenant_slug, 'demo');
    const second = await mod.createXPayInvoice(env, 'demo');
    assert.equal(second.url, first.url);
    assert.equal(fake.calls.length, 1);
  } finally { delete globalThis.fetch; }
});

test('renewal reminders create one invoice and one email per period', async () => {
  const db = freshDb();
  addTenant(db);
  addInvoice(db);
  const env = envFor(db);
  const fake = fakeFetch();
  globalThis.fetch = fake.fetcher;
  try {
    await deliver(env, event());
    const paidUntil = stored(db, 'SELECT paid_until FROM tenant_subscriptions WHERE tenant_slug=?', 'demo').paid_until;
    db.prepare('UPDATE tenant_subscriptions SET paid_until=? WHERE tenant_slug=?')
      .run(Math.floor(Date.now() / 1000) + 5 * DAY, 'demo');
    db.prepare('UPDATE xpay_invoices SET created_at=created_at-? WHERE id=?').run(8 * 3600, 'xpi_test1');

    const sent = [];
    const mailer = {async send(message) { sent.push(message); return {ok: true}; }};
    await mod.runXPayRenewals(env, mailer);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /checkout\.xpay\.app/);
    await mod.runXPayRenewals(env, mailer);
    assert.equal(sent.length, 1);
    assert.equal(stored(db, 'SELECT COUNT(*) AS n FROM xpay_invoices WHERE status=?', 'pending').n, 1);
    assert.notEqual(paidUntil, 0);
  } finally { delete globalThis.fetch; }
});

test('an expired checkout session expires its invoice', async () => {
  const db = freshDb();
  addTenant(db);
  addInvoice(db);
  const env = envFor(db);
  await deliver(env, event('checkout.session.expired', {paymentStatus: 'unpaid'}));
  assert.equal(stored(db, 'SELECT status FROM xpay_invoices WHERE id=?', 'xpi_test1').status, 'expired');
});
