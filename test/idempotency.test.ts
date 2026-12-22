import { describe, expect, it } from 'vitest';
import { canonicalJson, hashRequest, MemoryIdempotencyStore } from '../src/idempotency/idempotency.js';
import { appFor, CARDS, card, harness, paymentBody } from './helpers.js';

describe('idempotency store', () => {
  it('claims a key once', async () => {
    const store = new MemoryIdempotencyStore();
    expect(await store.begin('s', 'k', 'h1')).toEqual({ state: 'started' });
    expect(await store.begin('s', 'k', 'h1')).toEqual({ state: 'in_progress' });
  });

  it('replays the stored response', async () => {
    const store = new MemoryIdempotencyStore();
    await store.begin('s', 'k', 'h1');
    await store.complete('s', 'k', 201, { id: 'pay_1' });
    expect(await store.begin('s', 'k', 'h1')).toEqual({ state: 'completed', statusCode: 201, body: { id: 'pay_1' } });
  });

  it('rejects the same key with a different request', async () => {
    const store = new MemoryIdempotencyStore();
    await store.begin('s', 'k', 'h1');
    expect(await store.begin('s', 'k', 'h2')).toEqual({ state: 'mismatch' });
  });

  it('scopes keys', async () => {
    const store = new MemoryIdempotencyStore();
    await store.begin('merchant_a', 'k', 'h1');
    expect(await store.begin('merchant_b', 'k', 'h1')).toEqual({ state: 'started' });
  });

  it('lets a key be reused after it expires', async () => {
    let now = 0;
    const store = new MemoryIdempotencyStore(1000, () => now);
    await store.begin('s', 'k', 'h1');
    now = 1001;
    expect(await store.begin('s', 'k', 'h2')).toEqual({ state: 'started' });
  });

  it('hashes requests independently of key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(hashRequest('POST', '/v1/payments', { a: 1, b: 2 })).toBe(hashRequest('POST', '/v1/payments', { b: 2, a: 1 }));
    expect(hashRequest('POST', '/v1/payments', { a: 1 })).not.toBe(hashRequest('POST', '/v1/refunds', { a: 1 }));
  });
});

describe('idempotent API', () => {
  const post = (app: Awaited<ReturnType<typeof appFor>>, url: string, body: unknown, key?: string) =>
    app.inject({ method: 'POST', url, payload: body as object, headers: key ? { 'idempotency-key': key } : {} });

  it('requires an Idempotency-Key on POST /v1/payments', async () => {
    const app = await appFor(harness());
    const res = await post(app, '/v1/payments', paymentBody());
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('idempotency_key_required');
  });

  it('returns the same payment for a retried request and charges once', async () => {
    const h = harness();
    const app = await appFor(h);
    const first = await post(app, '/v1/payments', paymentBody(), 'order-1001-attempt');
    const second = await post(app, '/v1/payments', paymentBody(), 'order-1001-attempt');
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json().id).toBe(first.json().id);
    expect(h.stripe.calls.filter((c) => c.op === 'authorize')).toHaveLength(1);
  });

  it('replays a decline too, rather than retrying it', async () => {
    const h = harness();
    const app = await appFor(h);
    const body = paymentBody({ card: card(CARDS.declined) });
    const first = await post(app, '/v1/payments', body, 'order-1002-attempt');
    const second = await post(app, '/v1/payments', body, 'order-1002-attempt');
    expect(first.json().status).toBe('declined');
    expect(second.json()).toEqual(first.json());
  });

  it('rejects a reused key with a different body', async () => {
    const app = await appFor(harness());
    await post(app, '/v1/payments', paymentBody(), 'order-1003-attempt');
    const res = await post(app, '/v1/payments', paymentBody({ amount: 9999 }), 'order-1003-attempt');
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('idempotency_key_reused');
  });

  it('answers 409 to a retry that arrives while the first request is still running', async () => {
    const h = harness();
    h.stripe.setBehavior({ latencyMs: 50 });
    const app = await appFor(h);
    const [a, b] = await Promise.all([
      post(app, '/v1/payments', paymentBody(), 'order-1004-attempt'),
      post(app, '/v1/payments', paymentBody(), 'order-1004-attempt'),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    expect(h.stripe.calls.filter((c) => c.op === 'authorize')).toHaveLength(1);
  });

  it('does not store validation errors, so the client can fix the request', async () => {
    const app = await appFor(harness());
    const bad = await post(app, '/v1/payments', paymentBody({ amount: -1 }), 'order-1005-attempt');
    expect(bad.statusCode).toBe(400);
    const good = await post(app, '/v1/payments', paymentBody(), 'order-1005-attempt');
    expect(good.statusCode).toBe(201);
  });

  it('releases the key when the request was refused for its state', async () => {
    const h = harness();
    const app = await appFor(h);
    const payment = (await post(app, '/v1/payments', paymentBody({ captureMethod: 'automatic' }), 'order-1006-pay')).json();
    const refund = await post(app, '/v1/refunds', { paymentId: payment.id, amount: 999_999 }, 'order-1006-refund');
    expect(refund.statusCode).toBe(400);
    const retry = await post(app, '/v1/refunds', { paymentId: payment.id, amount: 500 }, 'order-1006-refund');
    expect(retry.statusCode).toBe(201);
  });

  it('makes capture idempotent', async () => {
    const h = harness();
    const app = await appFor(h);
    const payment = (await post(app, '/v1/payments', paymentBody(), 'order-1007-pay')).json();
    const first = await post(app, `/v1/payments/${payment.id}/capture`, {}, 'order-1007-capture');
    const second = await post(app, `/v1/payments/${payment.id}/capture`, {}, 'order-1007-capture');
    expect(first.statusCode).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json().status).toBe('captured');
    expect(h.stripe.calls.filter((c) => c.op === 'capture')).toHaveLength(1);
  });
});
