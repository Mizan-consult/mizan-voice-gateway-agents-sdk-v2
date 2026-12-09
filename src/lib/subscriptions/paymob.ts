import { InputError, readJsonBody } from '../request-validation';

const BASE = 'https://accept.paymob.com';
export const PERIOD_SECONDS = 30 * 86400;
export const CHECKOUT_SECONDS = 3600;

export type PaymentMode = 'sandbox' | 'live';
type PaymentBindings = {
  SECRET_KEY?: string;
  PUBLIC_KEY?: string;
  HMAC_SECRET?: string;
  API_KEY?: string;
  CARD_INTEGRATION?: string;
  RECURRING_INTEGRATION?: string;
  PLAN_ID?: string;
};
export type PaymobEnv = Partial<Record<`PAYMOB_${'' | 'TEST_'}${keyof PaymentBindings}`, string>>;

export const providerId = (value: unknown): string | null =>
  (typeof value === 'string' || typeof value === 'number') && /^[1-9]\d{0,17}$/u.test(String(value))
    ? String(value) : null;

export function paymobConfig(env: PaymobEnv, mode: PaymentMode) {
  const prefix = mode === 'sandbox' ? 'PAYMOB_TEST_' : 'PAYMOB_';
  const read = (key: keyof PaymentBindings) => env[`${prefix}${key}`]?.trim();
  const secretKey = read('SECRET_KEY'), publicKey = read('PUBLIC_KEY');
  const hmac = read('HMAC_SECRET'), apiKey = read('API_KEY');
  const card = providerId(read('CARD_INTEGRATION')), recurring = providerId(read('RECURRING_INTEGRATION'));
  const plan = providerId(read('PLAN_ID'));
  if (!secretKey || !publicKey || !hmac || !apiKey || !card || !recurring || !plan || card === recurring) return null;
  return { secretKey, publicKey, hmac, apiKey, card, recurring, plan };
}
type ProviderConfig = NonNullable<ReturnType<typeof paymobConfig>>;

export type ProviderRecord = Record<string, unknown>;
export function record(value: unknown): ProviderRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ProviderRecord : {};
}

export class PaymobError extends Error {
  constructor(readonly status: number) { super('Paymob request failed'); }
}

export class Paymob {
  private authToken?: Promise<string>;
  constructor(readonly config: ProviderConfig, private readonly fetcher: typeof fetch = fetch) {}

  private async call(path: string, init: RequestInit = {}) {
    const response = await this.fetcher(BASE + path, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new PaymobError(response.status);
    return record(await response.json());
  }

  private token() {
    this.authToken ??= this.call('/api/auth/tokens', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: this.config.apiKey }),
    }).then(({ token }) => {
      if (typeof token !== 'string' || !token) throw new PaymobError(502);
      return token;
    });
    return this.authToken;
  }

  private async acceptance(path: string, method = 'GET') {
    return this.call('/api/acceptance/' + path, {
      method, headers: { Authorization: 'Bearer ' + await this.token(), 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
  }

  async openCheckout(order: {
    id: string; amount: number; title: string; email: string; name: string; phone: string;
    origin: string; mode: PaymentMode;
  }) {
    const [first, ...remaining] = order.name.split(/\s+/u);
    const result = await this.call('/v1/intention/', {
      method: 'POST',
      headers: { Authorization: 'Token ' + this.config.secretKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: order.amount, currency: 'EGP', payment_methods: [Number(this.config.card)],
        items: [{ name: order.title, amount: order.amount, quantity: 1 }],
        billing_data: { first_name: first.slice(0, 50), last_name: (remaining.join(' ') || first).slice(0, 50),
          email: order.email, phone_number: order.phone, country: 'EG' },
        special_reference: order.id,
        expiration: CHECKOUT_SECONDS,
        subscription_plan_id: Number(this.config.plan),
        notification_url: order.origin + '/webhooks/paymob/' + order.mode + '/transaction',
        redirection_url: order.origin + '/checkout/return',
      }),
    });
    const orderId = providerId(result.intention_order_id);
    const secret = result.client_secret;
    if (!orderId || typeof secret !== 'string' || secret.length < 8 || secret.length > 512) throw new PaymobError(502);
    const checkout = new URL('/unifiedcheckout/', BASE);
    checkout.searchParams.set('publicKey', this.config.publicKey);
    checkout.searchParams.set('clientSecret', secret);
    return { orderId, url: checkout.href };
  }

  async checkPlan(amount: number) {
    const { results } = await this.acceptance('subscription-plans?page_size=100');
    const plan = Array.isArray(results) && results.map(record).find(row => providerId(row.id) === this.config.plan);
    return !!plan && Number(plan.frequency) === 30 && plan.is_active === true &&
      providerId(plan.integration) === this.config.recurring &&
      (plan.use_transaction_amount === true || Number(plan.amount_cents) === amount) && !plan.number_of_deductions;
  }

  transaction(id: string) { return this.acceptance('transactions/' + id); }
  subscription(id: string) { return this.acceptance('subscriptions/' + id); }
  lastPayment(id: string) { return this.acceptance('subscriptions/' + id + '/last-transaction'); }
  cancel(id: string) { return this.acceptance('subscriptions/' + id + '/cancel', 'POST'); }

  async subscriptionForTransaction(id: string) {
    const response = await this.acceptance('subscriptions?transaction=' + id);
    const entries = Array.isArray(response.results) ? response.results : [];
    if (entries.length !== 1) return null;
    const candidate = providerId(record(entries[0]).id);
    return candidate ? this.subscription(candidate) : null;
  }

  async transactionForReference(reference: string, orderId: string | null) {
    // Query persisted merchant references to reconcile a lost create response or callback.
    const response = await this.call('/api/ecommerce/orders/transaction_inquiry', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auth_token: await this.token(),
        ...(orderId ? { order_id: orderId } : { merchant_order_id: reference }) }),
    });
    const id = providerId(response.id);
    return id ? this.transaction(id) : null;
  }
}

const TRANSACTION_HMAC_FIELDS = [
  'amount_cents', 'created_at', 'currency', 'error_occured', 'has_parent_transaction', 'id',
  'integration_id', 'is_3d_secure', 'is_auth', 'is_capture', 'is_refunded', 'is_standalone_payment',
  'is_voided', 'order.id', 'owner', 'pending', 'source_data.pan', 'source_data.sub_type',
  'source_data.type', 'success',
];

async function signed(message: string, signature: unknown, secret: string) {
  if (typeof signature !== 'string' || !/^[a-f0-9]{128}$/iu.test(signature)) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['verify']);
  const digest = Uint8Array.from(signature.match(/../g)!, byte => parseInt(byte, 16));
  return crypto.subtle.verify('HMAC', key, digest, enc.encode(message));
}

export async function paymobNotification(request: Request, kind: string, secret: string) {
  const payload = await readJsonBody(request);
  if (kind === 'transaction') {
    if (payload.type === 'TOKEN') return null;
    const obj = record(payload.obj);
    const id = providerId(obj.id);
    const input = TRANSACTION_HMAC_FIELDS.map(field => {
      const parts = field.split('.');
      const value = parts.length === 1 ? obj[field] : record(obj[parts[0]])[parts[1]];
      return value === null || value === undefined ? '' : String(value);
    }).join('');
    if (payload.type !== 'TRANSACTION' || !id ||
        !await signed(input, new URL(request.url).searchParams.get('hmac'), secret)) {
      throw new InputError('Invalid payment notification', 403);
    }
    return id;
  }

  const id = providerId(record(payload.subscription_data).id);
  const trigger = payload.trigger_type;
  if (!id || typeof trigger !== 'string' || trigger.length > 80 ||
      !await signed(trigger + 'for' + id, payload.hmac, secret)) {
    throw new InputError('Invalid subscription notification', 403);
  }
  return id;
}

export function paidTransaction(tx: ProviderRecord) {
  return tx.success === true && tx.pending === false && tx.error_occured !== true &&
    tx.is_voided !== true && tx.is_refunded !== true && !(tx.is_auth === true && tx.is_capture !== true);
}

export function providerTimestamp(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/u.test(value)) return null;
  const date = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/u.test(value) ? value : value + 'Z') / 1000;
  return Number.isFinite(date) && date > 0 && date <= Date.now() / 1000 + 300 ? Math.floor(date) : null;
}
