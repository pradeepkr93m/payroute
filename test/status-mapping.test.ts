import { describe, expect, it } from 'vitest';
import { AdyenAdapter, mapAdyenError, mapAdyenNotification, mapAdyenPayment } from '../src/adapters/adyen.js';
import { CheckoutAdapter, mapCheckoutError, mapCheckoutEvent, mapCheckoutPayment } from '../src/adapters/checkout.js';
import type { FetchLike } from '../src/adapters/http.js';
import { mapStripeError, mapStripeEvent, mapStripePaymentIntent, StripeAdapter } from '../src/adapters/stripe.js';
import type { AuthorizeRequest } from '../src/adapters/types.js';
import { luhnValid, TEST_CARDS } from '../src/domain/cards.js';
import { categoryOf, ERROR_CODES } from '../src/domain/errors.js';
import { canTransition, isTerminal, PAYMENT_STATUSES, sourcesOf } from '../src/domain/status.js';
import { card } from './helpers.js';

describe('payment status machine', () => {
  it('allows the normal lifecycle', () => {
    expect(canTransition('processing', 'authorized')).toBe(true);
    expect(canTransition('authorized', 'capture_pending')).toBe(true);
    expect(canTransition('capture_pending', 'captured')).toBe(true);
    expect(canTransition('captured', 'partially_refunded')).toBe(true);
    expect(canTransition('partially_refunded', 'refunded')).toBe(true);
  });

  it('lets only a status check or webhook resolve unknown', () => {
    expect(canTransition('processing', 'unknown')).toBe(true);
    expect(canTransition('unknown', 'authorized')).toBe(true);
    expect(canTransition('unknown', 'declined')).toBe(true);
  });

  it('ignores late or out-of-order events', () => {
    expect(canTransition('captured', 'authorized')).toBe(false);
    expect(canTransition('refunded', 'captured')).toBe(false);
    expect(canTransition('declined', 'authorized')).toBe(false);
    expect(canTransition('voided', 'captured')).toBe(false);
  });

  it('returns a failed capture to authorized', () => {
    expect(canTransition('capture_pending', 'authorized')).toBe(true);
  });

  it('has terminal states with no way out', () => {
    for (const s of ['declined', 'failed', 'voided', 'refunded'] as const) expect(isTerminal(s)).toBe(true);
    expect(isTerminal('authorized')).toBe(false);
  });

  it('can reach every status', () => {
    for (const status of PAYMENT_STATUSES) {
      if (status !== 'processing') expect(sourcesOf(status).length, status).toBeGreaterThan(0);
    }
  });
});

describe('error codes', () => {
  it('classifies issuer declines apart from PSP problems', () => {
    expect(categoryOf('insufficient_funds')).toBe('issuer');
    expect(categoryOf('psp_timeout')).toBe('psp_infra');
    expect(categoryOf('psp_auth_error')).toBe('psp_config');
    expect(Object.keys(ERROR_CODES).length).toBeGreaterThan(10);
  });

  it('only lists valid test card numbers', () => {
    for (const c of TEST_CARDS) expect(luhnValid(c.number), c.number).toBe(true);
    expect(luhnValid('4242424242424241')).toBe(false);
  });
});

describe('Stripe mapping', () => {
  it('maps PaymentIntent statuses', () => {
    expect(mapStripePaymentIntent({ id: 'pi_1', status: 'requires_capture' })).toEqual({
      kind: 'authorized',
      pspReference: 'pi_1',
      capture: 'none',
    });
    expect(mapStripePaymentIntent({ id: 'pi_1', status: 'succeeded' })).toMatchObject({ kind: 'authorized', capture: 'done' });
    expect(mapStripePaymentIntent({ id: 'pi_1', status: 'requires_action' })).toMatchObject({ kind: 'requires_action' });
    expect(mapStripePaymentIntent({ id: 'pi_1', status: 'processing' })).toMatchObject({ kind: 'unknown' });
  });

  it('maps card errors to normalized decline codes', () => {
    const decline = (decline_code: string, code = 'card_declined') =>
      mapStripeError(402, { error: { type: 'card_error', code, decline_code, payment_intent: { id: 'pi_2' } } });
    expect(decline('insufficient_funds')).toMatchObject({ kind: 'declined', errorCode: 'insufficient_funds', pspReference: 'pi_2' });
    expect(decline('stolen_card')).toMatchObject({ errorCode: 'fraud_suspected' });
    expect(decline('generic_decline')).toMatchObject({ errorCode: 'card_declined' });
    expect(mapStripeError(402, { error: { type: 'card_error', code: 'expired_card' } })).toMatchObject({ errorCode: 'expired_card' });
  });

  it('marks pre-processing rejections retryable and 5xx ambiguous', () => {
    expect(mapStripeError(401, {})).toMatchObject({ kind: 'failed', errorCode: 'psp_auth_error', retryable: true });
    expect(mapStripeError(429, {})).toMatchObject({ kind: 'failed', errorCode: 'rate_limited', retryable: true });
    expect(mapStripeError(400, { error: { type: 'invalid_request_error' } })).toMatchObject({ kind: 'failed', retryable: false });
    expect(mapStripeError(500, {})).toMatchObject({ kind: 'unknown' });
    expect(mapStripeError(409, { error: { type: 'idempotency_error' } })).toMatchObject({ kind: 'unknown' });
  });

  it('maps webhook events', () => {
    const event = (type: string, object: Record<string, unknown>) => mapStripeEvent({ id: 'evt_1', type, data: { object } });
    expect(event('payment_intent.amount_capturable_updated', { id: 'pi_1', metadata: { payroute_attempt_id: 'att_1' } })).toEqual({
      eventId: 'evt_1',
      type: 'authorized',
      pspReference: 'pi_1',
      merchantReference: 'att_1',
    });
    expect(event('payment_intent.succeeded', { id: 'pi_1', amount_received: 500, metadata: {} })).toMatchObject({
      type: 'captured',
      amount: 500,
    });
    expect(event('refund.updated', { id: 're_1', status: 'succeeded', payment_intent: 'pi_1', amount: 100, metadata: {} })).toMatchObject({
      type: 'refunded',
      refundPspReference: 're_1',
    });
    expect(event('customer.created', {})).toBeNull();
  });
});

describe('Adyen mapping', () => {
  it('maps resultCode and refusal reasons', () => {
    expect(mapAdyenPayment({ pspReference: 'A1', resultCode: 'Authorised' })).toMatchObject({ kind: 'authorized', pspReference: 'A1' });
    expect(mapAdyenPayment({ resultCode: 'Refused', refusalReasonCode: '12' })).toMatchObject({ kind: 'declined', errorCode: 'insufficient_funds' });
    expect(mapAdyenPayment({ resultCode: 'Refused', refusalReasonCode: '24' })).toMatchObject({ errorCode: 'incorrect_cvc' });
    expect(mapAdyenPayment({ resultCode: 'Refused', refusalReasonCode: '20' })).toMatchObject({ errorCode: 'fraud_suspected' });
    expect(mapAdyenPayment({ resultCode: 'Refused', refusalReasonCode: '2' })).toMatchObject({ errorCode: 'card_declined' });
    expect(mapAdyenPayment({ resultCode: 'ChallengeShopper' })).toMatchObject({ kind: 'requires_action' });
    expect(mapAdyenPayment({ resultCode: 'Error' })).toMatchObject({ kind: 'failed', retryable: false });
    expect(mapAdyenPayment({ resultCode: 'Received' })).toMatchObject({ kind: 'unknown' });
    expect(mapAdyenError(403, {})).toMatchObject({ kind: 'failed', errorCode: 'psp_auth_error', retryable: true });
    expect(mapAdyenError(502, {})).toMatchObject({ kind: 'unknown' });
  });

  it('maps notifications, including modifications keyed by originalReference', () => {
    const item = (eventCode: string, success: string, extra: Record<string, unknown> = {}) =>
      mapAdyenNotification({ eventCode, success, pspReference: 'MOD1', merchantReference: 'att_1', amount: { value: 1000, currency: 'EUR' }, ...extra });
    expect(item('AUTHORISATION', 'true')).toMatchObject({ type: 'authorized', pspReference: 'MOD1', merchantReference: 'att_1' });
    expect(item('AUTHORISATION', 'false')).toMatchObject({ type: 'declined' });
    expect(item('CAPTURE', 'true', { originalReference: 'PAY1' })).toMatchObject({ type: 'captured', pspReference: 'PAY1', amount: 1000 });
    expect(item('REFUND', 'false', { originalReference: 'PAY1' })).toMatchObject({ type: 'refund_failed' });
    expect(item('REPORT_AVAILABLE', 'true')).toBeNull();
  });
});

describe('Checkout.com mapping', () => {
  it('maps payment responses', () => {
    expect(mapCheckoutPayment(201, { id: 'pay_1', approved: true, status: 'Authorized' }, 'manual')).toMatchObject({
      kind: 'authorized',
      capture: 'none',
    });
    expect(mapCheckoutPayment(201, { id: 'pay_1', approved: true, status: 'Authorized' }, 'automatic')).toMatchObject({ capture: 'pending' });
    expect(mapCheckoutPayment(202, { id: 'pay_1', status: 'Pending' }, 'manual')).toMatchObject({ kind: 'requires_action' });
    expect(mapCheckoutPayment(201, { id: 'pay_1', approved: false, response_code: '20051' }, 'manual')).toMatchObject({
      kind: 'declined',
      errorCode: 'insufficient_funds',
    });
    expect(mapCheckoutPayment(201, { approved: false, response_code: '20005' }, 'manual')).toMatchObject({ errorCode: 'do_not_honor' });
    expect(mapCheckoutError(422, { error_codes: ['currency_invalid'] })).toMatchObject({ kind: 'failed', retryable: false });
    expect(mapCheckoutError(503, {})).toMatchObject({ kind: 'unknown' });
  });

  it('maps webhook events', () => {
    expect(mapCheckoutEvent({ id: 'evt_1', type: 'payment_approved', data: { id: 'pay_1', reference: 'att_1' } })).toMatchObject({
      type: 'authorized',
      merchantReference: 'att_1',
    });
    expect(mapCheckoutEvent({ id: 'evt_2', type: 'payment_captured', data: { id: 'pay_1', amount: 500 } })).toMatchObject({
      type: 'captured',
      amount: 500,
    });
  });
});

describe('adapters over HTTP', () => {
  const request: AuthorizeRequest = {
    attemptId: 'att_123',
    paymentId: 'pay_123',
    amount: 2500,
    currency: 'GBP',
    captureMethod: 'manual',
    card: card(),
  };

  const recordingFetch = (status: number, body: unknown) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fn: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status });
    };
    return { calls, fn };
  };

  const failingFetch = (error: Error): FetchLike => async () => {
    throw error;
  };

  const stripe = (fetch: FetchLike) => new StripeAdapter({ secretKey: 'sk_test_x', webhookSecret: 'whsec', timeoutMs: 1000, fetch });

  it('sends Stripe a form-encoded PaymentIntent with our attempt id as Idempotency-Key', async () => {
    const { calls, fn } = recordingFetch(200, { id: 'pi_1', status: 'requires_capture' });
    expect(await stripe(fn).authorize(request)).toMatchObject({ kind: 'authorized', pspReference: 'pi_1' });
    const { url, init } = calls[0]!;
    expect(url).toBe('https://api.stripe.com/v1/payment_intents');
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('att_123');
    const body = new URLSearchParams(String(init.body));
    expect(body.get('amount')).toBe('2500');
    expect(body.get('currency')).toBe('gbp');
    expect(body.get('payment_method')).toBe('pm_card_visa');
    expect(body.get('capture_method')).toBe('manual');
    expect(body.get('metadata[payroute_attempt_id]')).toBe('att_123');
  });

  it('treats a refused connection as not sent, so failover is safe', async () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    expect(await stripe(failingFetch(err)).authorize(request)).toMatchObject({
      kind: 'failed',
      errorCode: 'psp_unavailable',
      retryable: true,
    });
  });

  it('treats a read timeout as ambiguous', async () => {
    const err = new DOMException('timed out', 'TimeoutError');
    expect(await stripe(failingFetch(err)).authorize(request)).toMatchObject({ kind: 'unknown', errorCode: 'psp_timeout' });
  });

  it('treats a reset connection as ambiguous', async () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    expect(await stripe(failingFetch(err)).authorize(request)).toMatchObject({ kind: 'unknown' });
  });

  it('sends Adyen test card data and the manual-capture flag', async () => {
    const { calls, fn } = recordingFetch(200, { pspReference: 'PSP1', resultCode: 'Authorised' });
    const adyen = new AdyenAdapter({ apiKey: 'k', merchantAccount: 'TestMerchant', hmacKey: '00', timeoutMs: 1000, fetch: fn });
    expect(await adyen.authorize(request)).toMatchObject({ kind: 'authorized', pspReference: 'PSP1' });
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(calls[0]!.url).toBe('https://checkout-test.adyen.com/v71/payments');
    expect(body).toMatchObject({
      merchantAccount: 'TestMerchant',
      reference: 'att_123',
      amount: { value: 2500, currency: 'GBP' },
      additionalData: { manualCapture: 'true' },
    });
    expect(body.paymentMethod.encryptedCardNumber).toMatch(/^test_\d+$/);
  });

  it('tokenizes with Checkout.com once per attempt, so a replay sends the same body', async () => {
    const calls: string[] = [];
    const fn: FetchLike = async (url) => {
      calls.push(url);
      if (url.endsWith('/tokens')) return new Response(JSON.stringify({ token: 'tok_1' }), { status: 201 });
      return new Response(JSON.stringify({ id: 'pay_1', approved: true, status: 'Authorized' }), { status: 201 });
    };
    const checkout = new CheckoutAdapter({ secretKey: 'sk_sbox_x', publicKey: 'pk_sbox_x', webhookSecret: 's', timeoutMs: 1000, fetch: fn });
    await checkout.authorize(request);
    await checkout.checkStatus(request);
    expect(calls.filter((u) => u.endsWith('/tokens'))).toHaveLength(1);
    expect(calls.filter((u) => u.endsWith('/payments'))).toHaveLength(2);
  });

  it('refuses live keys', () => {
    expect(() => new StripeAdapter({ secretKey: 'sk_live_x', webhookSecret: 'w', timeoutMs: 1 })).toThrow(/test mode/);
    expect(() => new CheckoutAdapter({ secretKey: 'sk_x', publicKey: 'pk', webhookSecret: 'w', timeoutMs: 1 })).toThrow(/sandbox/);
    expect(
      () => new AdyenAdapter({ apiKey: 'k', merchantAccount: 'm', hmacKey: '00', baseUrl: 'https://checkout-live.adyen.com', timeoutMs: 1 }),
    ).toThrow(/test environment/);
  });
});
