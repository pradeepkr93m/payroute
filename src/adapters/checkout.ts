import type { ErrorCode } from '../domain/errors.js';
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
 * Checkout.com sandbox, via the Payments API (https://api-reference.checkout.com).
 * The card is first tokenized with the public key, then paid with the token.
 */

export interface CheckoutConfig {
  secretKey: string;
  publicKey: string;
  processingChannelId?: string;
  webhookSecret: string;
  baseUrl?: string;
  timeoutMs: number;
  fetch?: FetchLike;
}

/** Checkout.com response codes (https://www.checkout.com/docs/resources/codes/api-response-codes). */
export function mapCheckoutResponseCode(code: string | null): ErrorCode {
  switch (code) {
    case '20051':
      return 'insufficient_funds';
    case '20054':
      return 'expired_card';
    case '20082':
      return 'incorrect_cvc';
    case '20005':
      return 'do_not_honor';
    case '20059':
    case '20063':
      return 'fraud_suspected';
    default:
      return 'card_declined';
  }
}

export function mapCheckoutPayment(status: number, body: unknown, captureMethod: 'automatic' | 'manual'): AuthorizeOutcome {
  const res = asRecord(body);
  const id = str(res.id) ?? '';
  // 202 Accepted: the payment needs a 3DS redirect.
  if (status === 202 || res.status === 'Pending') return { kind: 'requires_action', pspReference: id };
  if (res.approved === true) {
    if (res.status === 'Captured') return { kind: 'authorized', pspReference: id, capture: 'done' };
    // capture: true is processed asynchronously and confirmed by payment_captured.
    return { kind: 'authorized', pspReference: id, capture: captureMethod === 'automatic' ? 'pending' : 'none' };
  }
  return {
    kind: 'declined',
    pspReference: id || null,
    errorCode: mapCheckoutResponseCode(str(res.response_code)),
    message: str(res.response_summary) ?? 'Declined',
  };
}

export function mapCheckoutError(status: number, body: unknown): AuthorizeOutcome {
  const err = asRecord(body);
  const codes = Array.isArray(err.error_codes) ? err.error_codes.join(', ') : '';
  const message = codes || str(err.error_type) || `Checkout.com HTTP ${status}`;
  const common = commonHttpOutcome(status, message);
  if (common) return common;
  if (status === 409) return { kind: 'unknown', errorCode: 'processing_error', message };
  return { kind: 'failed', errorCode: 'invalid_request', message, retryable: false };
}

export function mapCheckoutEvent(event: Record<string, unknown>): NormalizedWebhookEvent | null {
  const data = asRecord(event.data);
  const base = {
    eventId: str(event.id) ?? '',
    pspReference: str(data.id),
    merchantReference: str(data.reference),
    amount: typeof data.amount === 'number' ? data.amount : undefined,
  };
  switch (event.type) {
    case 'payment_approved':
      return { ...base, type: 'authorized' };
    case 'payment_declined':
      return { ...base, type: 'declined', errorCode: mapCheckoutResponseCode(str(data.response_code)) };
    case 'payment_captured':
      return { ...base, type: 'captured', merchantReference: null };
    case 'payment_capture_declined':
      return { ...base, type: 'capture_failed', merchantReference: null };
    case 'payment_refunded':
      return { ...base, type: 'refunded', refundPspReference: str(data.action_id) };
    case 'payment_refund_declined':
      return { ...base, type: 'refund_failed', refundPspReference: str(data.action_id) };
    case 'payment_voided':
      return { ...base, type: 'voided', merchantReference: null };
    default:
      return null;
  }
}

export class CheckoutAdapter implements PspAdapter {
  readonly id = 'checkout';
  readonly displayName = 'Checkout.com';
  readonly mode = 'sandbox' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  /**
   * Card tokens are single use. A replay must send the same body as the
   * original request, so the token is kept for the attempt's lifetime.
   */
  private readonly tokens = new Map<string, string>();

  constructor(private readonly config: CheckoutConfig) {
    if (!config.secretKey.startsWith('sk_sbox_')) {
      throw new Error('PayRoute only runs against the Checkout.com sandbox: CHECKOUT_SECRET_KEY must start with sk_sbox_');
    }
    this.baseUrl = config.baseUrl ?? 'https://api.sandbox.checkout.com';
    this.fetchImpl = config.fetch ?? fetch;
  }

  supportsCurrency(): boolean {
    return true;
  }

  private request(path: string, body: unknown, auth: string, idempotencyKey?: string) {
    return pspRequest(
      this.fetchImpl,
      `${this.baseUrl}${path}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth}`,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Cko-Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
      },
      this.config.timeoutMs,
    );
  }

  private async tokenize(req: AuthorizeRequest): Promise<string | AuthorizeOutcome> {
    const cached = this.tokens.get(req.attemptId);
    if (cached) return cached;
    const result = await this.request(
      '/tokens',
      {
        type: 'card',
        number: req.card.number,
        expiry_month: req.card.expMonth,
        expiry_year: req.card.expYear,
        cvv: req.card.cvc,
      },
      this.config.publicKey,
    );
    // Tokenizing moves no money, so any failure here is safe to retry elsewhere.
    if (!result.ok) return { kind: 'failed', errorCode: 'psp_unavailable', message: result.message, retryable: true };
    const token = str(asRecord(result.body).token);
    if (result.status !== 201 || !token) {
      const err = mapCheckoutError(result.status, result.body);
      return err.kind === 'unknown' ? { ...err, kind: 'failed', retryable: true } : err;
    }
    this.tokens.set(req.attemptId, token);
    setTimeout(() => this.tokens.delete(req.attemptId), 15 * 60_000).unref();
    return token;
  }

  async authorize(req: AuthorizeRequest): Promise<AuthorizeOutcome> {
    const token = await this.tokenize(req);
    if (typeof token !== 'string') return token;
    const result = await this.request(
      '/payments',
      {
        source: { type: 'token', token },
        amount: req.amount,
        currency: req.currency,
        reference: req.attemptId,
        capture: req.captureMethod === 'automatic',
        description: req.description,
        metadata: { payroute_payment_id: req.paymentId },
        ...(this.config.processingChannelId ? { processing_channel_id: this.config.processingChannelId } : {}),
      },
      this.config.secretKey,
      req.attemptId,
    );
    if (!result.ok) return transportOutcome(result);
    if (result.status === 201 || result.status === 202) return mapCheckoutPayment(result.status, result.body, req.captureMethod);
    return mapCheckoutError(result.status, result.body);
  }

  /** Replays with the same Cko-Idempotency-Key; see StripeAdapter.checkStatus. */
  checkStatus(req: AuthorizeRequest): Promise<StatusCheckOutcome> {
    return this.authorize(req);
  }

  private async action(path: string, body: unknown, key: string): Promise<OperationOutcome> {
    const result = await this.request(path, body, this.config.secretKey, key);
    if (!result.ok) return transportOperationOutcome(result);
    if (result.status === 202) return { kind: 'pending', pspReference: str(asRecord(result.body).action_id) };
    return operationError(mapCheckoutError(result.status, result.body));
  }

  capture(req: CaptureRequest): Promise<OperationOutcome> {
    return this.action(
      `/payments/${encodeURIComponent(req.pspReference)}/captures`,
      { amount: req.amount, reference: req.operationId },
      req.operationId,
    );
  }

  refund(req: RefundRequest): Promise<OperationOutcome> {
    return this.action(
      `/payments/${encodeURIComponent(req.pspReference)}/refunds`,
      { amount: req.amount, reference: req.refundId },
      req.refundId,
    );
  }

  void(req: VoidRequest): Promise<OperationOutcome> {
    return this.action(`/payments/${encodeURIComponent(req.pspReference)}/voids`, { reference: req.operationId }, req.operationId);
  }

  /** Cko-Signature: HMAC-SHA256 of the raw body with the webhook secret, hex. */
  parseWebhook(rawBody: string, headers: Headers): WebhookParseResult {
    const signature = header(headers, 'cko-signature');
    if (!signature || !safeEqual(signature, hmacHex(this.config.webhookSecret, rawBody))) {
      throw new WebhookSignatureError('Checkout.com signature mismatch');
    }
    const event = mapCheckoutEvent(asRecord(JSON.parse(rawBody)));
    return { events: event ? [event] : [] };
  }
}
