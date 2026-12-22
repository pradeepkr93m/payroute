import { describe, expect, it } from 'vitest';
import { appFor, CARDS, card, harness, paymentBody } from './helpers.js';

let keySeq = 0;
const key = () => `test-key-${++keySeq}-${Date.now()}`;

async function setup(apiKey?: string) {
  const h = harness();
  const app = await appFor(h, apiKey);
  const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url, payload: payload as object, headers: { 'idempotency-key': key(), ...headers } });
  return { h, app, post };
}

describe('payments API', () => {
  it('authorizes, captures and refunds a payment', async () => {
    const { post, app } = await setup();
    const created = await post('/v1/payments', paymentBody());
    expect(created.statusCode).toBe(201);
    const payment = created.json();
    expect(payment).toMatchObject({ status: 'authorized', amount: 2500, currency: 'USD', psp: 'stripe' });
    expect(payment.card).toEqual({ brand: 'visa', last4: '4242', bin: '424242', binCountry: 'US' });

    const captured = await post(`/v1/payments/${payment.id}/capture`, { amount: 2000 });
    expect(captured.json()).toMatchObject({ status: 'captured', amountCaptured: 2000 });

    const r1 = await post('/v1/refunds', { paymentId: payment.id, amount: 500 });
    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toMatchObject({ status: 'succeeded', amount: 500 });

    const r2 = await post('/v1/refunds', { paymentId: payment.id });
    expect(r2.json().amount).toBe(1500);

    const final = (await app.inject({ url: `/v1/payments/${payment.id}` })).json();
    expect(final).toMatchObject({ status: 'refunded', amountRefunded: 2000 });
    expect(final.refunds).toHaveLength(2);
  });

  it('never refunds more than was captured', async () => {
    const { post } = await setup();
    const payment = (await post('/v1/payments', paymentBody({ captureMethod: 'automatic' }))).json();
    expect(payment.status).toBe('captured');
    await post('/v1/refunds', { paymentId: payment.id, amount: 2000 });
    const over = await post('/v1/refunds', { paymentId: payment.id, amount: 501 });
    expect(over.statusCode).toBe(400);
    expect(over.json().error.code).toBe('amount_too_large');
  });

  it('serializes concurrent refunds so their total stays within the captured amount', async () => {
    const { post, h } = await setup();
    const payment = (await post('/v1/payments', paymentBody({ captureMethod: 'automatic' }))).json();
    const results = await Promise.all(Array.from({ length: 5 }, () => post('/v1/refunds', { paymentId: payment.id, amount: 1000 })));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(2);
    expect((await h.store.getPayment(payment.id))?.amountRefunded).toBe(2000);
  });

  it('refuses to capture a payment twice', async () => {
    const { post } = await setup();
    const payment = (await post('/v1/payments', paymentBody())).json();
    await post(`/v1/payments/${payment.id}/capture`, {});
    const again = await post(`/v1/payments/${payment.id}/capture`, {});
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('invalid_state');
  });

  it('refuses to capture more than was authorized', async () => {
    const { post } = await setup();
    const payment = (await post('/v1/payments', paymentBody())).json();
    const res = await post(`/v1/payments/${payment.id}/capture`, { amount: 2501 });
    expect(res.statusCode).toBe(400);
  });

  it('refuses to refund an uncaptured payment', async () => {
    const { post } = await setup();
    const payment = (await post('/v1/payments', paymentBody())).json();
    const res = await post('/v1/refunds', { paymentId: payment.id, amount: 100 });
    expect(res.statusCode).toBe(409);
  });

  it('returns a failed capture to authorized so it can be retried', async () => {
    const { post, h } = await setup();
    const payment = (await post('/v1/payments', paymentBody())).json();
    h.stripe.setBehavior({ mode: 'down' });
    const failed = await post(`/v1/payments/${payment.id}/capture`, {});
    expect(failed.statusCode).toBe(402);
    expect((await h.store.getPayment(payment.id))?.status).toBe('authorized');
    h.stripe.setBehavior({ mode: 'normal' });
    expect((await post(`/v1/payments/${payment.id}/capture`, {})).json().status).toBe('captured');
  });

  it('returns 202 while the outcome is unknown', async () => {
    const { post, h } = await setup();
    h.stripe.setBehavior({ mode: 'timeout_unresolved' });
    const res = await post('/v1/payments', paymentBody());
    expect(res.statusCode).toBe(202);
    expect(res.json().status).toBe('unknown');
  });

  it('returns a decline as a payment with a normalized error', async () => {
    const { post } = await setup();
    const res = await post('/v1/payments', paymentBody({ card: card(CARDS.declined) }));
    expect(res.json()).toMatchObject({ status: 'declined', error: { code: 'card_declined' } });
  });

  it('accepts only published test cards', async () => {
    const { post } = await setup();
    const res = await post('/v1/payments', paymentBody({ card: card('4111111111111111') }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0].message).toMatch(/not a test card/);
  });

  it('validates amounts and currencies', async () => {
    const { post } = await setup();
    expect((await post('/v1/payments', paymentBody({ amount: 10.5 }))).statusCode).toBe(400);
    expect((await post('/v1/payments', paymentBody({ currency: 'EURO' }))).statusCode).toBe(400);
    const lower = await post('/v1/payments', paymentBody({ currency: 'eur' }));
    expect(lower.json().currency).toBe('EUR');
  });

  it('requires the API key when one is set', async () => {
    const { post } = await setup('secret_api_key');
    expect((await post('/v1/payments', paymentBody())).statusCode).toBe(401);
    expect((await post('/v1/payments', paymentBody(), { authorization: 'Bearer secret_api_key' })).statusCode).toBe(201);
  });

  it('reports PSP stats for the dashboard', async () => {
    const { post, app, h } = await setup();
    h.stripe.setBehavior({ mode: 'down' });
    await post('/v1/payments', paymentBody());
    const overview = (await app.inject({ url: '/internal/overview' })).json();
    const stripe = overview.psps.find((p: { id: string }) => p.id === 'stripe');
    expect(stripe.last24h).toMatchObject({ attempts: 1, failed: 1, successRate: 0 });
    const checkout = overview.psps.find((p: { id: string }) => p.id === 'checkout');
    expect(checkout.last24h).toMatchObject({ attempts: 1, authorized: 1, successRate: 1, approvalRate: 1 });
    const list = (await app.inject({ url: '/internal/payments' })).json();
    expect(list.data[0].attempts.map((a: { psp: string }) => a.psp)).toEqual(['stripe', 'checkout']);
  });

  it('lets the dashboard switch a simulated PSP into an outage', async () => {
    const { app, h } = await setup();
    const res = await app.inject({ method: 'POST', url: '/internal/mock/adyen', payload: { mode: 'down' } });
    expect(res.statusCode).toBe(200);
    expect(h.adyen.behavior.mode).toBe('down');
  });
});
