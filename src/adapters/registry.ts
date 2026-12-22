import type { Config } from '../config.js';
import { AdyenAdapter } from './adyen.js';
import { CheckoutAdapter } from './checkout.js';
import { MockPspAdapter } from './mock.js';
import { StripeAdapter } from './stripe.js';
import type { PspAdapter } from './types.js';

/**
 * Builds one adapter per PSP id. A PSP with sandbox keys in the environment
 * gets its real adapter; any other gets a simulated one under the same id, so
 * routing rules and the dashboard work the same with or without keys.
 */
export function buildAdapters(config: Config): Map<string, PspAdapter> {
  const timeoutMs = config.PSP_TIMEOUT_MS;
  const mock = (id: string, displayName: string, failureRate: number, currencies?: string[]) =>
    new MockPspAdapter({
      id,
      displayName: `${displayName} (simulated)`,
      webhookSecret: config.MOCK_WEBHOOK_SECRET,
      currencies,
      behavior: { latencyMs: config.MOCK_LATENCY_MS, failureRate },
    });

  const adapters: PspAdapter[] = [
    config.STRIPE_SECRET_KEY
      ? new StripeAdapter({
          secretKey: config.STRIPE_SECRET_KEY,
          webhookSecret: required(config.STRIPE_WEBHOOK_SECRET, 'STRIPE_WEBHOOK_SECRET'),
          timeoutMs,
        })
      : mock('stripe', 'Stripe', 0.02),
    config.ADYEN_API_KEY
      ? new AdyenAdapter({
          apiKey: config.ADYEN_API_KEY,
          merchantAccount: required(config.ADYEN_MERCHANT_ACCOUNT, 'ADYEN_MERCHANT_ACCOUNT'),
          hmacKey: required(config.ADYEN_HMAC_KEY, 'ADYEN_HMAC_KEY'),
          baseUrl: config.ADYEN_BASE_URL,
          timeoutMs,
        })
      : mock('adyen', 'Adyen', 0.03),
    config.CHECKOUT_SECRET_KEY
      ? new CheckoutAdapter({
          secretKey: config.CHECKOUT_SECRET_KEY,
          publicKey: required(config.CHECKOUT_PUBLIC_KEY, 'CHECKOUT_PUBLIC_KEY'),
          processingChannelId: config.CHECKOUT_PROCESSING_CHANNEL_ID,
          webhookSecret: required(config.CHECKOUT_WEBHOOK_SECRET, 'CHECKOUT_WEBHOOK_SECRET'),
          timeoutMs,
        })
      : // The simulated Checkout.com takes fewer currencies, to show capability filtering.
        mock('checkout', 'Checkout.com', 0.02, ['GBP', 'EUR', 'USD']),
  ];
  return new Map(adapters.map((a) => [a.id, a]));
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required when that PSP's API key is set`);
  return value;
}
