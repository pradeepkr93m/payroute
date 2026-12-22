import type { ErrorCode } from '../domain/errors.js';
import { findTestCard } from '../domain/cards.js';
import { asRecord, commonHttpOutcome, operationError, str, transportOperationOutcome, transportOutcome } from './common.js';
import { type FetchLike, hmacHex, pspRequest, safeEqual } from './http.js';
import {
  type AuthorizeOutcome,
  type AuthorizeRequest,
  type CaptureRequest,
  type Headers,
  type NormalizedWebhookEvent,
  type OperationOutcome,
  type PspAdapter,
  type RefundRequest,
  type StatusCheckOutcome,
  type VoidRequest,
  type WebhookParseResult,
  WebhookSignatureError,
  header,
} from './types.js';

/**
 * Stripe test mode, via the PaymentIntents API (https://docs.stripe.com/api).
 * Requests are form-encoded and carry an Idempotency-Key.
 */

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  baseUrl?: string;
  timeoutMs: number;
  fetch?: FetchLike;
  now?: () => number;
  /** Seconds a webhook timestamp may differ from now. */
  webhookToleranceSec?: number;
}

const API_VERSION = '2024-06-20';

export function mapStripeDeclineCode(code: string | null, declineCode: string | null): ErrorCode {
  const value = declineCode ?? code;
  switch (value) {
    case 'insufficient_funds':
      return 'insufficient_funds';
    case 'expired_card':
      return 'expired_card';
    case 'incorrect_cvc':
    case 'invalid_cvc':
      return 'incorrect_cvc';
    case 'do_not_honor':
      return 'do_not_honor';
    case 'fraudulent':
    case 'stolen_card':
    case 'lost_card':
    case 'pickup_card':
    case 'merchant_blacklist':
      return 'fraud_suspected';
    case 'authentication_required':
      return 'authentication_required';
    case 'processing_error':
      return 'processing_error';
    default:
      return 'card_declined';
  }
}

/** Maps a PaymentIntent (2xx response body) to a normalized outcome. */
export function mapStripePaymentIntent(body: unknown): AuthorizeOutcome {
  const pi = asRecord(body);
  const id = str(pi.id) ?? '';
  switch (pi.status) {
    case 'requires_capture':
      return { kind: 'authorized', pspReference: id, capture: 'none' };
    case 'succeeded':
      return { kind: 'authorized', pspReference: id, capture: 'done' };
    case 'requires_action':
      return { kind: 'requires_action', pspReference: id };
    case 'requires_payment_method': {
      const err = asRecord(pi.last_payment_error);
      const code = mapStripeDeclineCode(str(err.code), str(err.decline_code));
      return { kind: 'declined', pspReference: id, errorCode: code, message: str(err.message) ?? 'Declined' };
    }
    default:
      // "processing" and anything new: the final result arrives by webhook.
      return { kind: 'unknown', errorCode: 'processing_error', message: `PaymentIntent status ${String(pi.status)}` };
  }
}

/** Maps a non-2xx Stripe response to a normalized outcome. */
export function mapStripeError(status: number, body: unknown): AuthorizeOutcome {
  const err = asRecord(asRecord(body).error);
  const message = str(err.message) ?? `Stripe HTTP ${status}`;
  if (err.type === 'card_error') {
    const pi = asRecord(err.payment_intent);
    const code = mapStripeDeclineCode(str(err.code), str(err.decline_code));
    // Stripe reports processing_error as a card_error, but nothing was charged.
    if (code === 'processing_error') return { kind: 'failed', errorCode: code, message, retryable: false };
    return { kind: 'declined', pspReference: str(pi.id), errorCode: code, message };
  }
  // 409: the original request with this idempotency key is still running.
  if (status === 409) return { kind: 'unknown', errorCode: 'processing_error', message };
  const common = commonHttpOutcome(status, message);
  if (common) return common;
  return { kind: 'failed', errorCode: 'invalid_request', message, retryable: false };
}

function form(params: Record<string, string | number | boolean | undefined>): string {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) out.append(key, String(value));
  }
  return out.toString();
}

export function mapStripeEvent(event: Record<string, unknown>): NormalizedWebhookEvent | null {
  const object = asRecord(asRecord(event.data).object);
  const eventId = str(event.id) ?? '';
  const metadata = asRecord(object.metadata);
  const attemptId = str(metadata.payroute_attempt_id);
  switch (event.type) {
    case 'payment_intent.amount_capturable_updated':
      return { eventId, type: 'authorized', pspReference: str(object.id), merchantReference: attemptId };
    case 'payment_intent.succeeded':
      return {
        eventId,
        type: 'captured',
        pspReference: str(object.id),
        merchantReference: attemptId,
        amount: Number(object.amount_received ?? object.amount),
      };
    case 'payment_intent.payment_failed': {
      const err = asRecord(object.last_payment_error);
      return {
        eventId,
        type: 'declined',
        pspReference: str(object.id),
        merchantReference: attemptId,
        errorCode: mapStripeDeclineCode(str(err.code), str(err.decline_code)),
      };
    }
    case 'payment_intent.canceled':
      return { eventId, type: 'voided', pspReference: str(object.id), merchantReference: attemptId };
    case 'refund.updated':
    case 'charge.refund.updated': {
      if (object.status !== 'succeeded' && object.status !== 'failed') return null;
      return {
        eventId,
        type: object.status === 'succeeded' ? 'refunded' : 'refund_failed',
        pspReference: str(object.payment_intent),
        merchantReference: str(metadata.payroute_refund_id),
        refundPspReference: str(object.id),
        amount: Number(object.amount),
      };
    }
    default:
      return null;
  }
}

export class StripeAdapter implements PspAdapter {
  readonly id = 'stripe';
  readonly displayName = 'Stripe';
  readonly mode = 'sandbox' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  constructor(private readonly config: StripeConfig) {
    if (!config.secretKey.startsWith('sk_test_')) {
      throw new Error('PayRoute only runs against Stripe test mode: STRIPE_SECRET_KEY must start with sk_test_');
    }
    this.baseUrl = config.baseUrl ?? 'https://api.stripe.com';
    this.fetchImpl = config.fetch ?? fetch;
    this.now = config.now ?? Date.now;
  }

  supportsCurrency(): boolean {
    return true;
  }

  private post(path: string, body: string, idempotencyKey: string) {
    return pspRequest(
      this.fetchImpl,
      `${this.baseUrl}${path}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.secretKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': idempotencyKey,
          'Stripe-Version': API_VERSION,
        },
        body,
      },
      this.config.timeoutMs,
    );
  }

  async authorize(req: AuthorizeRequest): Promise<AuthorizeOutcome> {
    const testCard = findTestCard(req.card.number);
    if (!testCard) {
      return { kind: 'failed', errorCode: 'unsupported_by_psp', message: 'No Stripe test PaymentMethod for this card', retryable: true };
    }
    const result = await this.post(
      '/v1/payment_intents',
      form({
        amount: req.amount,
        currency: req.currency.toLowerCase(),
        payment_method: testCard.stripePaymentMethod,
        confirm: true,
        capture_method: req.captureMethod,
        'automatic_payment_methods[enabled]': true,
        'automatic_payment_methods[allow_redirects]': 'never',
        description: req.description,
        'metadata[payroute_payment_id]': req.paymentId,
        'metadata[payroute_attempt_id]': req.attemptId,
      }),
      req.attemptId,
    );
    if (!result.ok) return transportOutcome(result);
    if (result.status >= 200 && result.status < 300) return mapStripePaymentIntent(result.body);
    return mapStripeError(result.status, result.body);
  }

  /**
   * Stripe has no read-after-write lookup by our reference (search is
   * eventually consistent), so the check replays the original request with
   * the same Idempotency-Key. Stripe then returns the stored result, or runs
   * the request once if the original never arrived. Either way the customer
   * is charged at most once, and this never returns not_found.
   */
  checkStatus(req: AuthorizeRequest): Promise<StatusCheckOutcome> {
    return this.authorize(req);
  }

  async capture(req: CaptureRequest): Promise<OperationOutcome> {
    const result = await this.post(
      `/v1/payment_intents/${encodeURIComponent(req.pspReference)}/capture`,
      form({ amount_to_capture: req.amount }),
      req.operationId,
    );
    if (!result.ok) return transportOperationOutcome(result);
    if (result.status >= 200 && result.status < 300) {
      const pi = asRecord(result.body);
      return pi.status === 'succeeded'
        ? { kind: 'succeeded', pspReference: str(pi.id) }
        : { kind: 'pending', pspReference: str(pi.id) };
    }
    return operationError(mapStripeError(result.status, result.body));
  }

  async refund(req: RefundRequest): Promise<OperationOutcome> {
    const result = await this.post(
      '/v1/refunds',
      form({
        payment_intent: req.pspReference,
        amount: req.amount,
        'metadata[payroute_refund_id]': req.refundId,
      }),
      req.refundId,
    );
    if (!result.ok) return transportOperationOutcome(result);
    if (result.status >= 200 && result.status < 300) {
      const refund = asRecord(result.body);
      if (refund.status === 'succeeded') return { kind: 'succeeded', pspReference: str(refund.id) };
      if (refund.status === 'failed') return { kind: 'failed', errorCode: 'processing_error', message: 'Refund failed' };
      return { kind: 'pending', pspReference: str(refund.id) };
    }
    return operationError(mapStripeError(result.status, result.body));
  }

  async void(req: VoidRequest): Promise<OperationOutcome> {
    const result = await this.post(`/v1/payment_intents/${encodeURIComponent(req.pspReference)}/cancel`, '', req.operationId);
    if (!result.ok) return transportOperationOutcome(result);
    if (result.status >= 200 && result.status < 300) return { kind: 'succeeded', pspReference: req.pspReference };
    return operationError(mapStripeError(result.status, result.body));
  }

  /** https://docs.stripe.com/webhooks#verify-manually */
  parseWebhook(rawBody: string, headers: Headers): WebhookParseResult {
    verifyStripeSignature(
      rawBody,
      header(headers, 'stripe-signature'),
      this.config.webhookSecret,
      this.now(),
      this.config.webhookToleranceSec ?? 300,
    );
    const event = mapStripeEvent(asRecord(JSON.parse(rawBody)));
    return { events: event ? [event] : [] };
  }
}

export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  nowMs: number,
  toleranceSec: number,
): void {
  if (!signatureHeader) throw new WebhookSignatureError('Missing Stripe-Signature header');
  const parts = signatureHeader.split(',').map((p) => p.split('=') as [string, string]);
  const timestamp = parts.find(([k]) => k === 't')?.[1];
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!timestamp || signatures.length === 0) throw new WebhookSignatureError('Malformed Stripe-Signature header');
  const expected = hmacHex(secret, `${timestamp}.${rawBody}`);
  if (!signatures.some((sig) => safeEqual(sig, expected))) throw new WebhookSignatureError('Stripe signature mismatch');
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > toleranceSec) {
    throw new WebhookSignatureError('Stripe webhook timestamp outside tolerance');
  }
}
