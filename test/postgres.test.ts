import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { PostgresIdempotencyStore } from '../src/idempotency/idempotency.js';
import { PostgresPaymentStore } from '../src/store/postgres.js';
import { appFor, CARDS, card, harness, paymentBody } from './helpers.js';

/**
 * Runs the same flows against a real Postgres. Set DATABASE_URL to run it
 * (CI does, with a postgres service container); skipped otherwise.
 */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)('Postgres stores', () => {
  let pool: pg.Pool;
  let store: PostgresPaymentStore;
  let idempotency: PostgresIdempotencyStore;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 10 });
    await migrate(pool);
    await migrate(pool); // a second run is a no-op
    store = new PostgresPaymentStore(pool);
    idempotency = new PostgresIdempotencyStore(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE refunds, payment_attempts, payments, idempotency_keys, webhook_events');
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('runs a payment through authorize, capture and refund', async () => {
    const h = harness({ store, idempotency });
    const app = await appFor(h);
    const post = (u: string, payload: object, key: string) =>
      app.inject({ method: 'POST', url: u, payload, headers: { 'idempotency-key': key } });

    h.stripe.setBehavior({ mode: 'down' });
    const created = (await post('/v1/payments', paymentBody(), 'pg-flow-pay')).json();
    expect(created).toMatchObject({ status: 'authorized', psp: 'checkout' });
    expect(created.attempts.map((a: { status: string }) => a.status)).toEqual(['failed', 'authorized']);
    expect(created.routing.rule).toBe('US cards to Stripe');

    expect((await post(`/v1/payments/${created.id}/capture`, {}, 'pg-flow-cap')).json().status).toBe('captured');
    expect((await post('/v1/refunds', { paymentId: created.id, amount: 1000 }, 'pg-flow-ref')).json().status).toBe('succeeded');

    const stored = await store.getPayment(created.id);
    expect(stored).toMatchObject({ status: 'partially_refunded', amountCaptured: 2500, amountRefunded: 1000 });
    expect(stored?.createdAt).toBeInstanceOf(Date);
  });

  it('replays a stored response from Postgres', async () => {
    const h = harness({ store, idempotency });
    const app = await appFor(h);
    const send = () =>
      app.inject({ method: 'POST', url: '/v1/payments', payload: paymentBody(), headers: { 'idempotency-key': 'pg-replay-1' } });
    const first = await send();
    const second = await send();
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(h.stripe.calls.filter((c) => c.op === 'authorize')).toHaveLength(1);
  });

  it('lets exactly one of many concurrent requests claim a key', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => idempotency.begin('s', 'race', 'h')));
    expect(results.filter((r) => r.state === 'started')).toHaveLength(1);
    expect(results.filter((r) => r.state === 'in_progress')).toHaveLength(9);
    expect(await idempotency.begin('s', 'race', 'other')).toEqual({ state: 'mismatch' });
  });

  it('compare-and-set transitions reject moves the status machine forbids', async () => {
    const h = harness({ store });
    const payment = await h.service.createPayment({ amount: 500, currency: 'USD', card: card(CARDS.declined), captureMethod: 'manual' });
    expect(payment.status).toBe('declined');
    expect(await store.transitionPayment(payment.id, 'authorized')).toBeNull();
    expect((await store.getPayment(payment.id))?.status).toBe('declined');
  });

  it('allows only one of two concurrent captures', async () => {
    const h = harness({ store });
    const payment = await h.service.createPayment({ amount: 500, currency: 'USD', card: card(), captureMethod: 'manual' });
    const results = await Promise.all([
      store.transitionPayment(payment.id, 'capture_pending'),
      store.transitionPayment(payment.id, 'capture_pending'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('keeps concurrent refunds within the captured amount', async () => {
    const h = harness({ store });
    const payment = await h.service.createPayment({ amount: 3000, currency: 'USD', card: card(), captureMethod: 'automatic' });
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => h.service.refund({ paymentId: payment.id, amount: 1000 })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(await store.getPayment(payment.id)).toMatchObject({ status: 'refunded', amountRefunded: 3000 });
  });

  it('records each webhook event once', async () => {
    expect(await store.recordWebhookEvent('stripe', 'evt_1', 'authorized', {})).toBe(true);
    expect(await store.recordWebhookEvent('stripe', 'evt_1', 'authorized', {})).toBe(false);
    expect(await store.recordWebhookEvent('adyen', 'evt_1', 'authorized', {})).toBe(true);
    await store.forgetWebhookEvent('stripe', 'evt_1');
    expect(await store.recordWebhookEvent('stripe', 'evt_1', 'authorized', {})).toBe(true);
  });

  it('aggregates attempt stats per PSP', async () => {
    const h = harness({ store });
    h.stripe.setBehavior({ mode: 'down' });
    await h.service.createPayment({ amount: 500, currency: 'USD', card: card(), captureMethod: 'manual' });
    const stats = await store.attemptStats(new Date(0));
    expect(stats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ psp: 'stripe', status: 'failed', count: 1 }),
        expect.objectContaining({ psp: 'checkout', status: 'authorized', count: 1 }),
      ]),
    );
  });
});
