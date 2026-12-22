import { describe, expect, it } from 'vitest';
import type { AuthorizeOutcome } from '../src/adapters/types.js';
import { PaymentService } from '../src/orchestrator/payments.js';
import { CARDS, card, harness } from './helpers.js';

// US cards route stripe -> checkout -> adyen.
const pay = (h: ReturnType<typeof harness>, number: string = CARDS.visaUs) =>
  h.service.createPayment({ amount: 2500, currency: 'USD', card: card(number), captureMethod: 'manual' });

const authorizeCalls = (h: ReturnType<typeof harness>) =>
  [h.stripe, h.checkout, h.adyen].flatMap((a) => a.calls.filter((c) => c.op === 'authorize').map(() => a.id));

describe('failover', () => {
  it('uses the first PSP when it works', async () => {
    const h = harness();
    const payment = await pay(h);
    expect(payment.status).toBe('authorized');
    expect(payment.psp).toBe('stripe');
    expect(payment.attempts).toHaveLength(1);
  });

  it('fails over when the PSP could not be reached', async () => {
    const h = harness();
    h.stripe.setBehavior({ mode: 'down' });
    const payment = await pay(h);
    expect(payment.status).toBe('authorized');
    expect(payment.psp).toBe('checkout');
    expect(payment.attempts.map((a) => [a.psp, a.status, a.errorCode])).toEqual([
      ['stripe', 'failed', 'psp_unavailable'],
      ['checkout', 'authorized', null],
    ]);
  });

  it('fails over on a rate limit', async () => {
    const h = harness();
    h.stripe.setBehavior({ mode: 'rate_limited' });
    const payment = await pay(h);
    expect(payment.psp).toBe('checkout');
    expect(payment.attempts[0]?.errorCode).toBe('rate_limited');
  });

  it('never fails over on an issuer decline', async () => {
    const h = harness();
    const payment = await pay(h, CARDS.insufficientFunds);
    expect(payment.status).toBe('declined');
    expect(payment.errorCode).toBe('insufficient_funds');
    expect(payment.attempts).toHaveLength(1);
    expect(authorizeCalls(h)).toEqual(['stripe']);
  });

  it('does not fail over when the card needs 3-D Secure', async () => {
    const h = harness();
    const payment = await pay(h, CARDS.threeDs);
    expect(payment.status).toBe('requires_action');
    expect(payment.attempts).toHaveLength(1);
  });

  it('fails the payment when every PSP is down', async () => {
    const h = harness();
    for (const psp of [h.stripe, h.checkout, h.adyen]) psp.setBehavior({ mode: 'down' });
    const payment = await pay(h);
    expect(payment.status).toBe('failed');
    expect(payment.errorCode).toBe('psp_unavailable');
    expect(payment.attempts).toHaveLength(3);
  });

  it('respects the attempt limit', async () => {
    const h = harness();
    for (const psp of [h.stripe, h.checkout, h.adyen]) psp.setBehavior({ mode: 'down' });
    const service = new PaymentService({
      store: h.store,
      router: h.router,
      adapters: h.adapters,
      health: h.health,
      maxAttempts: 2,
      statusCheckDelayMs: 0,
    });
    const payment = await service.createPayment({ amount: 100, currency: 'USD', card: card(), captureMethod: 'manual' });
    expect(payment.attempts).toHaveLength(2);
  });

  it('does not fail over on a non-retryable PSP error', async () => {
    const h = harness();
    const failing: AuthorizeOutcome = { kind: 'failed', errorCode: 'invalid_request', message: 'bad', retryable: false };
    h.stripe.authorize = async () => failing;
    const payment = await pay(h);
    expect(payment.status).toBe('failed');
    expect(payment.attempts).toHaveLength(1);
  });

  it('opens the circuit after repeated failures, so later payments skip the PSP', async () => {
    const h = harness();
    h.stripe.setBehavior({ mode: 'down' });
    for (let i = 0; i < 3; i++) await pay(h);
    h.stripe.calls.length = 0;
    const payment = await pay(h);
    expect(payment.psp).toBe('checkout');
    expect(payment.attempts.map((a) => a.psp)).toEqual(['checkout']);
    expect(h.stripe.calls).toHaveLength(0);
  });
});

describe('failover after an ambiguous response (no double charge)', () => {
  it('uses the status check result when the PSP processed the payment', async () => {
    const h = harness();
    h.stripe.setBehavior({ mode: 'timeout_after_processing' });
    const payment = await pay(h);
    // Stripe charged the card even though we timed out: stay on Stripe.
    expect(payment.status).toBe('authorized');
    expect(payment.psp).toBe('stripe');
    expect(payment.attempts).toHaveLength(1);
    expect(payment.attempts[0]?.resolvedBy).toBe('status_check');
    expect(authorizeCalls(h)).toEqual(['stripe']);
  });

  it('fails over only when the status check confirms nothing was processed', async () => {
    const h = harness();
    h.stripe.setBehavior({ mode: 'timeout_before_processing' });
    const payment = await pay(h);
    expect(payment.status).toBe('authorized');
    expect(payment.psp).toBe('checkout');
    expect(payment.attempts[0]).toMatchObject({ psp: 'stripe', status: 'failed', errorCode: 'psp_timeout', resolvedBy: 'status_check' });
    expect(h.stripe.calls.map((c) => c.op)).toEqual(['authorize', 'checkStatus']);
  });

  it('stops with status unknown when the status check cannot tell', async () => {
    const h = harness();
    h.stripe.setBehavior({ mode: 'timeout_unresolved' });
    const payment = await pay(h);
    expect(payment.status).toBe('unknown');
    expect(payment.psp).toBe('stripe');
    expect(payment.attempts).toHaveLength(1);
    // No other PSP was called: the first may still have charged the card.
    expect(authorizeCalls(h)).toEqual(['stripe']);
    // Two status checks were tried before giving up.
    expect(h.stripe.calls.filter((c) => c.op === 'checkStatus')).toHaveLength(2);
  });

  it('treats an adapter that throws as ambiguous, not as a failure', async () => {
    const h = harness();
    h.stripe.authorize = async () => {
      throw new Error('socket hang up');
    };
    h.stripe.checkStatus = async () => ({ kind: 'unknown', errorCode: 'psp_timeout', message: 'still unknown' });
    const payment = await pay(h);
    expect(payment.status).toBe('unknown');
    expect(authorizeCalls(h)).toEqual([]);
  });

  it('voids a late authorization on an attempt it failed over from', async () => {
    const h = harness();
    h.stripe.setBehavior({ mode: 'timeout_before_processing' });
    const payment = await pay(h);
    expect(payment.psp).toBe('checkout');
    const abandoned = payment.attempts[0]!;

    // Stripe processes the "lost" request after all and tells us by webhook.
    const result = await h.service.applyWebhookEvent('stripe', {
      eventId: 'evt_late',
      type: 'authorized',
      pspReference: 'pi_late',
      merchantReference: abandoned.id,
    });
    expect(result).toBe('voided_orphan');
    expect(h.stripe.calls.at(-1)).toMatchObject({ op: 'void', attemptId: abandoned.id });
    const after = await h.service.getPaymentView(payment.id);
    expect(after?.status).toBe('authorized');
    expect(after?.psp).toBe('checkout');
    expect(after?.attempts[0]?.status).toBe('voided');
  });

  it('resolves an unknown payment from the PSP webhook', async () => {
    const h = harness();
    h.stripe.setBehavior({ mode: 'timeout_unresolved' });
    const payment = await pay(h);
    const result = await h.service.applyWebhookEvent('stripe', {
      eventId: 'evt_1',
      type: 'authorized',
      pspReference: 'pi_123',
      merchantReference: payment.attempts[0]!.id,
    });
    expect(result).toBe('applied');
    const after = await h.service.getPaymentView(payment.id);
    expect(after).toMatchObject({ status: 'authorized', pspReference: 'pi_123', errorCode: null });
    expect(after?.attempts[0]).toMatchObject({ status: 'authorized', resolvedBy: 'webhook' });
  });
});
