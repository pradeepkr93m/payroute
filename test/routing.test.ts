import { describe, expect, it } from 'vitest';
import { summarizeCard } from '../src/domain/cards.js';
import { ruleMatches, type RoutingRule } from '../src/routing/router.js';
import { CARDS, card, harness } from './helpers.js';

const input = (overrides: Partial<{ amount: number; currency: string; number: string }> = {}) => ({
  amount: overrides.amount ?? 2500,
  currency: overrides.currency ?? 'USD',
  card: summarizeCard(card(overrides.number ?? CARDS.visaUs)),
});

describe('rule matching', () => {
  const rule = (when: RoutingRule['when']): RoutingRule => ({ name: 'r', when, route: ['stripe'] });

  it('matches on currency', () => {
    expect(ruleMatches(rule({ currencies: ['EUR'] }), input({ currency: 'EUR' }))).toBe(true);
    expect(ruleMatches(rule({ currencies: ['EUR'] }), input({ currency: 'USD' }))).toBe(false);
  });

  it('matches on amount bounds, inclusive', () => {
    const r = rule({ minAmount: 1000, maxAmount: 5000 });
    expect(ruleMatches(r, input({ amount: 1000 }))).toBe(true);
    expect(ruleMatches(r, input({ amount: 5000 }))).toBe(true);
    expect(ruleMatches(r, input({ amount: 999 }))).toBe(false);
    expect(ruleMatches(r, input({ amount: 5001 }))).toBe(false);
  });

  it('matches on the BIN country of the card', () => {
    const r = rule({ binCountries: ['GB'] });
    expect(ruleMatches(r, input({ number: CARDS.visaGb }))).toBe(true);
    expect(ruleMatches(r, input({ number: CARDS.visaUs }))).toBe(false);
  });

  it('requires every condition of a rule to hold', () => {
    const r = rule({ currencies: ['GBP'], minAmount: 100_000 });
    expect(ruleMatches(r, input({ currency: 'GBP', amount: 100_000 }))).toBe(true);
    expect(ruleMatches(r, input({ currency: 'GBP', amount: 99_999 }))).toBe(false);
    expect(ruleMatches(r, input({ currency: 'EUR', amount: 100_000 }))).toBe(false);
  });
});

describe('router', () => {
  it('uses the first matching rule, in order', async () => {
    const h = harness();
    // A US card paying in EUR matches both rules; "EUR to Adyen" comes first.
    const decision = await h.router.decide(input({ currency: 'EUR' }));
    expect(decision.rule).toBe('EUR to Adyen');
    expect(decision.order).toEqual(['adyen', 'checkout', 'stripe']);
  });

  it('routes by BIN country', async () => {
    const decision = await harness().router.decide(input({ number: CARDS.visaUs }));
    expect(decision.rule).toBe('US cards to Stripe');
    expect(decision.order[0]).toBe('stripe');
  });

  it('falls back to the default route', async () => {
    const decision = await harness().router.decide(input({ number: CARDS.visaGb, currency: 'GBP' }));
    expect(decision.rule).toBe('default');
    expect(decision.order).toEqual(['stripe', 'adyen', 'checkout']);
  });

  it('skips PSPs that do not support the currency', async () => {
    const h = harness({ checkoutCurrencies: ['GBP'] });
    const decision = await h.router.decide(input({ currency: 'EUR' }));
    expect(decision.order).toEqual(['adyen', 'stripe']);
    expect(decision.candidates).toContainEqual({ psp: 'checkout', eligible: false, reason: 'does not support EUR' });
  });

  it('skips PSPs that are not configured', async () => {
    const h = harness({ routing: { rules: [], defaultRoute: ['paypal', 'stripe'] } });
    const decision = await h.router.decide(input());
    expect(decision.order).toEqual(['stripe']);
    expect(decision.candidates[0]).toEqual({ psp: 'paypal', eligible: false, reason: 'not configured' });
  });

  it('skips a PSP whose circuit is open', async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) await h.health.record('stripe', 'infra_failure', 100);
    const decision = await h.router.decide(input());
    expect(decision.order).toEqual(['checkout', 'adyen']);
    expect(decision.candidates[0]).toMatchObject({ psp: 'stripe', eligible: false });
    expect(decision.candidates[0]?.reason).toMatch(/circuit open/);
  });

  it('does not count issuer declines against PSP health', async () => {
    const h = harness();
    for (let i = 0; i < 10; i++) await h.health.record('stripe', 'decline', 100);
    expect((await h.router.decide(input())).order[0]).toBe('stripe');
  });

  it('tries a half-open PSP after the healthy ones', async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) await h.health.record('stripe', 'infra_failure', 100);
    h.clock.now += 31_000;
    const decision = await h.router.decide(input());
    expect(decision.order).toEqual(['checkout', 'adyen', 'stripe']);
    expect(decision.candidates[0]).toMatchObject({ psp: 'stripe', eligible: true, reason: 'circuit half-open, probing' });
  });

  it('fails open when every circuit is open', async () => {
    const h = harness();
    for (const psp of ['stripe', 'adyen', 'checkout']) {
      for (let i = 0; i < 3; i++) await h.health.record(psp, 'infra_failure', 100);
    }
    const decision = await h.router.decide(input());
    expect(decision.order).toEqual(['stripe', 'checkout', 'adyen']);
    expect(decision.candidates.every((c) => c.eligible && c.reason === 'all circuits open, trying anyway')).toBe(true);
  });

  it('records the decision on the payment', async () => {
    const h = harness();
    const payment = await h.service.createPayment({ amount: 1000, currency: 'EUR', card: card(), captureMethod: 'manual' });
    expect(payment.routing.rule).toBe('EUR to Adyen');
    expect(payment.psp).toBe('adyen');
  });
});
