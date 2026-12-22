import { describe, expect, it } from 'vitest';
import { AdyenAdapter, signAdyenItem } from '../src/adapters/adyen.js';
import { CheckoutAdapter } from '../src/adapters/checkout.js';
import { hmacHex } from '../src/adapters/http.js';
import { StripeAdapter, verifyStripeSignature } from '../src/adapters/stripe.js';
import { WebhookSignatureError } from '../src/adapters/types.js';
import { appFor, card, harness, paymentBody } from './helpers.js';

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

describe('Stripe signature', () => {
  const secret = 'whsec_test';
  const body = JSON.stringify({ id: 'evt_1', type: 'payment_intent.succeeded', data: { object: {} } });
  const ts = Math.floor(NOW / 1000);
  const sign = (t: number, payload = body) => `t=${t},v1=${hmacHex(secret, `${t}.${payload}`)}`;

  it('accepts a valid signature', () => {
    expect(() => verifyStripeSignature(body, sign(ts), secret, NOW, 300)).not.toThrow();
  });

  it('accepts any matching v1 when Stripe rolls secrets', () => {
    expect(() => verifyStripeSignature(body, `t=${ts},v1=deadbeef,${sign(ts).split(',')[1]}`, secret, NOW, 300)).not.toThrow();
  });

  it('rejects a tampered body', () => {
    expect(() => verifyStripeSignature(body.replace('evt_1', 'evt_2'), sign(ts), secret, NOW, 300)).toThrow(WebhookSignatureError);
  });

  it('rejects an old timestamp (replay attack)', () => {
    expect(() => verifyStripeSignature(body, sign(ts - 301), secret, NOW, 300)).toThrow(/tolerance/);
  });

  it('rejects a missing header', () => {
    expect(() => verifyStripeSignature(body, undefined, secret, NOW, 300)).toThrow(/Missing/);
  });

  it('parses a verified event through the adapter', () => {
    const adapter = new StripeAdapter({ secretKey: 'sk_test_x', webhookSecret: secret, timeoutMs: 1000, now: () => NOW });
    const raw = JSON.stringify({
      id: 'evt_9',
      type: 'payment_intent.amount_capturable_updated',
      data: { object: { id: 'pi_9', metadata: { payroute_attempt_id: 'att_9' } } },
    });
    expect(adapter.parseWebhook(raw, { 'stripe-signature': sign(ts, raw) }).events).toEqual([
      { eventId: 'evt_9', type: 'authorized', pspReference: 'pi_9', merchantReference: 'att_9' },
    ]);
  });
});

describe('Adyen HMAC', () => {
  const hmacKey = '44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056';
  const adapter = new AdyenAdapter({ apiKey: 'k', merchantAccount: 'TestMerchant', hmacKey, timeoutMs: 1000 });
  const item = {
    pspReference: '7914073381342284',
    originalReference: '',
    merchantAccountCode: 'TestMerchant',
    merchantReference: 'att_1',
    amount: { value: 1130, currency: 'EUR' },
    eventCode: 'AUTHORISATION',
    success: 'true',
  };
  const body = (signature: string, override: Record<string, unknown> = {}) =>
    JSON.stringify({
      live: 'false',
      notificationItems: [{ NotificationRequestItem: { ...item, ...override, additionalData: { hmacSignature: signature } } }],
    });

  it('builds the signing string in Adyen order', async () => {
    const { adyenSigningString } = await import('../src/adapters/adyen.js');
    expect(adyenSigningString(item)).toBe('7914073381342284::TestMerchant:att_1:1130:EUR:AUTHORISATION:true');
  });

  it('accepts a valid signature and answers [accepted]', () => {
    const result = adapter.parseWebhook(body(signAdyenItem(item, hmacKey)));
    expect(result.ack).toBe('[accepted]');
    expect(result.events[0]).toMatchObject({ type: 'authorized', merchantReference: 'att_1' });
  });

  it('rejects an item whose amount was changed', () => {
    expect(() => adapter.parseWebhook(body(signAdyenItem(item, hmacKey), { amount: { value: 1, currency: 'EUR' } }))).toThrow(
      WebhookSignatureError,
    );
  });
});

describe('Checkout.com signature', () => {
  const adapter = new CheckoutAdapter({ secretKey: 'sk_sbox_x', publicKey: 'pk', webhookSecret: 'cko_secret', timeoutMs: 1000 });
  const raw = JSON.stringify({ id: 'evt_1', type: 'payment_approved', data: { id: 'pay_1', reference: 'att_1' } });

  it('accepts a valid Cko-Signature', () => {
    expect(adapter.parseWebhook(raw, { 'cko-signature': hmacHex('cko_secret', raw) }).events[0]).toMatchObject({ type: 'authorized' });
  });

  it('rejects a signature made with another key', () => {
    expect(() => adapter.parseWebhook(raw, { 'cko-signature': hmacHex('other', raw) })).toThrow(WebhookSignatureError);
  });
});

describe('webhook endpoint', () => {
  async function setup() {
    const h = harness();
    h.stripe.setBehavior({ mode: 'timeout_unresolved' });
    const app = await appFor(h);
    const res = await app.inject({ method: 'POST', url: '/v1/payments', payload: paymentBody(), headers: { 'idempotency-key': 'webhook-test-1' } });
    const payment = res.json();
    expect(payment.status).toBe('unknown');
    const send = (event: Record<string, unknown>, signature?: string) => {
      const raw = JSON.stringify(event);
      return app.inject({
        method: 'POST',
        url: '/webhooks/stripe',
        payload: raw,
        headers: { 'content-type': 'application/json', 'x-mock-signature': signature ?? h.stripe.sign(raw) },
      });
    };
    return { h, app, payment, send };
  }

  it('rejects a bad signature with 401 and changes nothing', async () => {
    const { app, payment, send } = await setup();
    const res = await send({ id: 'evt_1', type: 'authorized', merchantReference: payment.attempts[0].id }, 'bad');
    expect(res.statusCode).toBe(401);
    const after = await app.inject({ url: `/v1/payments/${payment.id}` });
    expect(after.json().status).toBe('unknown');
  });

  it('applies a verified event, and drops its duplicate', async () => {
    const { app, payment, send } = await setup();
    const event = { id: 'evt_2', type: 'authorized', pspReference: 'pi_2', merchantReference: payment.attempts[0].id };
    expect((await send(event)).json().results[0].result).toBe('applied');
    expect((await send(event)).json().results[0].result).toBe('duplicate');
    expect((await app.inject({ url: `/v1/payments/${payment.id}` })).json().status).toBe('authorized');
  });

  it('ignores an event that would move the payment backwards', async () => {
    const { app, payment, send } = await setup();
    const attemptId = payment.attempts[0].id;
    await send({ id: 'evt_3', type: 'captured', pspReference: 'pi_3', merchantReference: attemptId, amount: 2500 });
    const late = await send({ id: 'evt_4', type: 'declined', pspReference: 'pi_3', merchantReference: attemptId });
    expect(late.json().results[0].result).toBe('ignored');
    expect((await app.inject({ url: `/v1/payments/${payment.id}` })).json()).toMatchObject({ status: 'captured', amountCaptured: 2500 });
  });

  it('settles a pending refund from its webhook', async () => {
    const h = harness();
    const app = await appFor(h);
    const pay = await app.inject({
      method: 'POST',
      url: '/v1/payments',
      payload: { ...paymentBody(), captureMethod: 'automatic', card: card() },
      headers: { 'idempotency-key': 'webhook-refund-1' },
    });
    h.stripe.refund = async () => ({ kind: 'pending', pspReference: 're_psp_1' });
    const refund = await app.inject({
      method: 'POST',
      url: '/v1/refunds',
      payload: { paymentId: pay.json().id, amount: 1000 },
      headers: { 'idempotency-key': 'webhook-refund-2' },
    });
    expect(refund.statusCode).toBe(202);
    const raw = JSON.stringify({ id: 'evt_r', type: 'refunded', refundPspReference: 're_psp_1', merchantReference: null });
    await app.inject({ method: 'POST', url: '/webhooks/stripe', payload: raw, headers: { 'content-type': 'application/json', 'x-mock-signature': h.stripe.sign(raw) } });
    expect((await app.inject({ url: `/v1/refunds/${refund.json().id}` })).json().status).toBe('succeeded');
    expect((await app.inject({ url: `/v1/payments/${pay.json().id}` })).json()).toMatchObject({
      status: 'partially_refunded',
      amountRefunded: 1000,
    });
  });

  it('answers 404 for an unknown PSP', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'POST', url: '/webhooks/paypal', payload: {} });
    expect(res.statusCode).toBe(404);
  });
});
