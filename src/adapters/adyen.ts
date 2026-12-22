import type { ErrorCode } from '../domain/errors.js';
import { type CardScenario, findTestCard } from '../domain/cards.js';
import { asRecord, commonHttpOutcome, operationError, str, transportOperationOutcome, transportOutcome } from './common.js';
import { type FetchLike, hmacBase64, pspRequest, safeEqual } from './http.js';
import {
  type AuthorizeOutcome,
  type AuthorizeRequest,
  type CaptureRequest,
  type NormalizedWebhookEvent,
  type OperationOutcome,
  type PspAdapter,
  type RefundRequest,
  type StatusCheckOutcome,
  type VoidRequest,
  type WebhookParseResult,
  WebhookSignatureError,
} from './types.js';

/**
 * Adyen test environment, via the Checkout API v71
 * (https://docs.adyen.com/api-explorer/Checkout/71/overview).
 * Captures, refunds and voids are asynchronous: Adyen answers "received"
 * and confirms with a webhook, so they map to pending.
 */

export interface AdyenConfig {
  apiKey: string;
  merchantAccount: string;
  /** Hex-encoded HMAC key from the Customer Area webhook settings. */
  hmacKey: string;
  baseUrl?: string;
  timeoutMs: number;
  fetch?: FetchLike;
}

/** Adyen refusalReasonCode values (https://docs.adyen.com/development-resources/refusal-reasons). */
export function mapAdyenRefusal(code: string | null): ErrorCode {
  switch (code) {
    case '5': // Blocked Card
    case '20': // FRAUD
    case '22': // FRAUD-CANCELLED
      return 'fraud_suspected';
    case '6':
      return 'expired_card';
    case '12':
      return 'insufficient_funds';
    case '24':
      return 'incorrect_cvc';
    case '11': // 3D Not Authenticated
      return 'authentication_required';
    case '27':
      return 'do_not_honor';
    default:
      return 'card_declined';
  }
}

export function mapAdyenPayment(body: unknown): AuthorizeOutcome {
  const res = asRecord(body);
  const pspReference = str(res.pspReference) ?? '';
  switch (res.resultCode) {
    case 'Authorised':
      return { kind: 'authorized', pspReference, capture: 'none' };
    case 'Refused':
    case 'Cancelled':
      return {
        kind: 'declined',
        pspReference,
        errorCode: mapAdyenRefusal(str(res.refusalReasonCode)),
        message: str(res.refusalReason) ?? 'Refused',
      };
    case 'RedirectShopper':
    case 'IdentifyShopper':
    case 'ChallengeShopper':
      return { kind: 'requires_action', pspReference };
    case 'Error':
      // A final result with no authorization, but not a definite "not processed".
      return { kind: 'failed', errorCode: 'processing_error', message: str(res.refusalReason) ?? 'Error', retryable: false };
    default:
      // Pending, Received: the final result comes by webhook.
      return { kind: 'unknown', errorCode: 'processing_error', message: `resultCode ${String(res.resultCode)}` };
  }
}

export function mapAdyenError(status: number, body: unknown): AuthorizeOutcome {
  const err = asRecord(body);
  const message = str(err.message) ?? `Adyen HTTP ${status}`;
  const common = commonHttpOutcome(status, message);
  if (common) return common;
  return { kind: 'failed', errorCode: 'invalid_request', message, retryable: false };
}

/**
 * Adyen test cards (https://docs.adyen.com/development-resources/testing/test-card-numbers).
 * Refusals are triggered by the cardholder name, per Adyen's result-code
 * testing guide.
 */
const ADYEN_TEST_CARD = { number: '4111111145551142', expMonth: '03', expYear: '2030', cvc: '737' };
const ADYEN_3DS_CARD = { number: '4917610000000000', expMonth: '03', expYear: '2030', cvc: '737' };
const ADYEN_REFUSAL_HOLDER: Partial<Record<CardScenario, string>> = {
  card_declined: 'DECLINED',
  insufficient_funds: 'NOT_ENOUGH_BALANCE',
  expired_card: 'EXPIRED_CARD',
  incorrect_cvc: 'CVC_DECLINED',
  fraud_suspected: 'FRAUD',
  processing_error: 'ERROR',
};

/** Signing string for HMAC validation of a NotificationRequestItem. */
export function adyenSigningString(item: Record<string, unknown>): string {
  const amount = asRecord(item.amount);
  return [
    item.pspReference ?? '',
    item.originalReference ?? '',
    item.merchantAccountCode ?? '',
    item.merchantReference ?? '',
    amount.value ?? '',
    amount.currency ?? '',
    item.eventCode ?? '',
    item.success ?? '',
  ].join(':');
}

export function signAdyenItem(item: Record<string, unknown>, hexKey: string): string {
  return hmacBase64(Buffer.from(hexKey, 'hex'), adyenSigningString(item));
}

export function mapAdyenNotification(item: Record<string, unknown>): NormalizedWebhookEvent | null {
  const success = item.success === 'true';
  const amount = Number(asRecord(item.amount).value);
  const eventId = `${String(item.eventCode)}:${String(item.pspReference)}:${String(item.success)}`;
  const reason = str(asRecord(item.additionalData).refusalReasonCode);
  switch (item.eventCode) {
    case 'AUTHORISATION':
      return {
        eventId,
        type: success ? 'authorized' : 'declined',
        pspReference: str(item.pspReference),
        merchantReference: str(item.merchantReference),
        amount,
        ...(success ? {} : { errorCode: mapAdyenRefusal(reason) }),
      };
    case 'CAPTURE':
      return {
        eventId,
        type: success ? 'captured' : 'capture_failed',
        pspReference: str(item.originalReference),
        merchantReference: null,
        amount,
      };
    case 'CAPTURE_FAILED':
      return { eventId, type: 'capture_failed', pspReference: str(item.originalReference), merchantReference: null };
    case 'REFUND':
    case 'REFUND_FAILED':
      return {
        eventId,
        type: success && item.eventCode === 'REFUND' ? 'refunded' : 'refund_failed',
        pspReference: str(item.originalReference),
        merchantReference: str(item.merchantReference),
        refundPspReference: str(item.pspReference),
        amount,
      };
    case 'CANCELLATION':
      return success
        ? { eventId, type: 'voided', pspReference: str(item.originalReference), merchantReference: null }
        : null;
    default:
      return null;
  }
}

export class AdyenAdapter implements PspAdapter {
  readonly id = 'adyen';
  readonly displayName = 'Adyen';
  readonly mode = 'sandbox' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly config: AdyenConfig) {
    this.baseUrl = config.baseUrl ?? 'https://checkout-test.adyen.com';
    if (!this.baseUrl.includes('-test.')) {
      throw new Error('PayRoute only runs against the Adyen test environment');
    }
    this.fetchImpl = config.fetch ?? fetch;
  }

  supportsCurrency(): boolean {
    return true;
  }

  private post(path: string, body: unknown, idempotencyKey: string) {
    return pspRequest(
      this.fetchImpl,
      `${this.baseUrl}/v71${path}`,
      {
        method: 'POST',
        headers: {
          'X-API-Key': this.config.apiKey,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(body),
      },
      this.config.timeoutMs,
    );
  }

  async authorize(req: AuthorizeRequest): Promise<AuthorizeOutcome> {
    const scenario = findTestCard(req.card.number)?.scenario ?? 'success';
    const testCard = scenario === 'requires_action' ? ADYEN_3DS_CARD : ADYEN_TEST_CARD;
    const result = await this.post(
      '/payments',
      {
        merchantAccount: this.config.merchantAccount,
        reference: req.attemptId,
        amount: { value: req.amount, currency: req.currency },
        paymentMethod: {
          type: 'scheme',
          // Adyen accepts "test_" prefixed values in place of client-side encryption.
          encryptedCardNumber: `test_${testCard.number}`,
          encryptedExpiryMonth: `test_${testCard.expMonth}`,
          encryptedExpiryYear: `test_${testCard.expYear}`,
          encryptedSecurityCode: `test_${testCard.cvc}`,
          holderName: ADYEN_REFUSAL_HOLDER[scenario] ?? req.card.holderName ?? 'Test Shopper',
        },
        shopperInteraction: 'Ecommerce',
        metadata: { payrouteAttemptId: req.attemptId },
        ...(req.captureMethod === 'manual' ? { additionalData: { manualCapture: 'true' } } : { captureDelayHours: 0 }),
      },
      req.attemptId,
    );
    if (!result.ok) return transportOutcome(result);
    if (result.status >= 200 && result.status < 300) {
      const outcome = mapAdyenPayment(result.body);
      // With automatic capture Adyen captures later and sends a CAPTURE webhook.
      if (outcome.kind === 'authorized' && req.captureMethod === 'automatic') return { ...outcome, capture: 'pending' };
      return outcome;
    }
    return mapAdyenError(result.status, result.body);
  }

  /** Replays the request with the same Idempotency-Key; see StripeAdapter.checkStatus. */
  checkStatus(req: AuthorizeRequest): Promise<StatusCheckOutcome> {
    return this.authorize(req);
  }

  private async modification(path: string, body: unknown, key: string): Promise<OperationOutcome> {
    const result = await this.post(path, { merchantAccount: this.config.merchantAccount, ...asRecord(body) }, key);
    if (!result.ok) return transportOperationOutcome(result);
    if (result.status >= 200 && result.status < 300) {
      return { kind: 'pending', pspReference: str(asRecord(result.body).pspReference) };
    }
    return operationError(mapAdyenError(result.status, result.body));
  }

  capture(req: CaptureRequest): Promise<OperationOutcome> {
    return this.modification(
      `/payments/${encodeURIComponent(req.pspReference)}/captures`,
      { amount: { value: req.amount, currency: req.currency }, reference: req.operationId },
      req.operationId,
    );
  }

  refund(req: RefundRequest): Promise<OperationOutcome> {
    return this.modification(
      `/payments/${encodeURIComponent(req.pspReference)}/refunds`,
      { amount: { value: req.amount, currency: req.currency }, reference: req.refundId },
      req.refundId,
    );
  }

  void(req: VoidRequest): Promise<OperationOutcome> {
    return this.modification(
      `/payments/${encodeURIComponent(req.pspReference)}/cancels`,
      { reference: req.operationId },
      req.operationId,
    );
  }

  /** https://docs.adyen.com/development-resources/webhooks/verify-hmac-signatures */
  parseWebhook(rawBody: string): WebhookParseResult {
    const body = asRecord(JSON.parse(rawBody));
    const items = Array.isArray(body.notificationItems) ? body.notificationItems : [];
    const events: NormalizedWebhookEvent[] = [];
    for (const wrapper of items) {
      const item = asRecord(asRecord(wrapper).NotificationRequestItem);
      const signature = str(asRecord(item.additionalData).hmacSignature);
      if (!signature || !safeEqual(signature, signAdyenItem(item, this.config.hmacKey))) {
        throw new WebhookSignatureError('Adyen HMAC signature mismatch');
      }
      const event = mapAdyenNotification(item);
      if (event) events.push(event);
    }
    return { events, ack: '[accepted]' };
  }
}
