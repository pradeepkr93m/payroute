import { MockPspAdapter } from '../src/adapters/mock.js';
import type { PspAdapter } from '../src/adapters/types.js';
import { buildApp } from '../src/api/app.js';
import type { CardInput } from '../src/domain/types.js';
import { type HealthStore, MemoryHealthStore } from '../src/health/health.js';
import { type IdempotencyStore, MemoryIdempotencyStore } from '../src/idempotency/idempotency.js';
import { PaymentService } from '../src/orchestrator/payments.js';
import { Router, type RoutingConfig } from '../src/routing/router.js';
import { MemoryPaymentStore } from '../src/store/memory.js';
import type { PaymentStore } from '../src/store/store.js';

export const WEBHOOK_SECRET = 'test_webhook_secret';

export const CARDS = {
  visaUs: '4242424242424242',
  visaGb: '4000008260000000',
  visaDe: '4000002760000016',
  declined: '4000000000000002',
  insufficientFunds: '4000000000009995',
  threeDs: '4000002760003184',
} as const;

export function card(number: string = CARDS.visaUs): CardInput {
  return { number, expMonth: 12, expYear: 2030, cvc: '123' };
}

export const DEFAULT_ROUTING: RoutingConfig = {
  rules: [
    { name: 'EUR to Adyen', when: { currencies: ['EUR'] }, route: ['adyen', 'checkout', 'stripe'] },
    { name: 'US cards to Stripe', when: { binCountries: ['US'] }, route: ['stripe', 'checkout', 'adyen'] },
  ],
  defaultRoute: ['stripe', 'adyen', 'checkout'],
};

export interface Harness {
  stripe: MockPspAdapter;
  adyen: MockPspAdapter;
  checkout: MockPspAdapter;
  adapters: Map<string, PspAdapter>;
  store: PaymentStore;
  idempotency: IdempotencyStore;
  health: HealthStore;
  router: Router;
  service: PaymentService;
  clock: { now: number };
}

export function harness(
  options: {
    routing?: RoutingConfig;
    store?: PaymentStore;
    idempotency?: IdempotencyStore;
    checkoutCurrencies?: string[];
    failureThreshold?: number;
  } = {},
): Harness {
  const clock = { now: Date.UTC(2026, 0, 15, 12, 0, 0) };
  const mock = (id: string, currencies?: string[]) =>
    new MockPspAdapter({ id, webhookSecret: WEBHOOK_SECRET, currencies, random: () => 0.5 });
  const stripe = mock('stripe');
  const adyen = mock('adyen');
  const checkout = mock('checkout', options.checkoutCurrencies);
  const adapters = new Map<string, PspAdapter>([
    ['stripe', stripe],
    ['adyen', adyen],
    ['checkout', checkout],
  ]);
  const store = options.store ?? new MemoryPaymentStore();
  const idempotency = options.idempotency ?? new MemoryIdempotencyStore();
  const health = new MemoryHealthStore({
    failureThreshold: options.failureThreshold ?? 3,
    cooldownMs: 30_000,
    now: () => clock.now,
  });
  const router = new Router(options.routing ?? DEFAULT_ROUTING, adapters, health);
  const service = new PaymentService({
    store,
    router,
    adapters,
    health,
    statusCheckDelayMs: 0,
    now: () => clock.now,
  });
  return { stripe, adyen, checkout, adapters, store, idempotency, health, router, service, clock };
}

export async function appFor(h: Harness, apiKey?: string) {
  return buildApp({
    service: h.service,
    store: h.store,
    idempotency: h.idempotency,
    adapters: h.adapters,
    health: h.health,
    router: h.router,
    apiKey,
    logLevel: 'silent',
    now: () => h.clock.now,
  });
}

export function paymentBody(overrides: Record<string, unknown> = {}) {
  return { amount: 2500, currency: 'USD', card: card(), ...overrides };
}
