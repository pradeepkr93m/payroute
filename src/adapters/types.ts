import type { ErrorCode } from '../domain/errors.js';
import type { CaptureMethod, CardInput, PspId } from '../domain/types.js';

/**
 * The contract every PSP adapter implements. Adapters translate requests out
 * and normalize responses back; they hold no payment state of their own.
 */

export interface AuthorizeRequest {
  /** Our attempt id. Sent as the PSP's idempotency key and merchant reference. */
  attemptId: string;
  paymentId: string;
  amount: number;
  currency: string;
  captureMethod: CaptureMethod;
  card: CardInput;
  description?: string;
}

/**
 * The result of an authorization, from the orchestrator's point of view.
 *
 * `failed` means the PSP did not process the payment: no money can have moved,
 * so trying another PSP is safe when `retryable` is true. `unknown` means we
 * cannot tell (a timeout, a dropped connection, a 5xx after the request was
 * sent). An `unknown` result must never lead straight to another PSP.
 */
export type AuthorizeOutcome =
  | {
      kind: 'authorized';
      pspReference: string;
      /** none: needs a capture call; pending: auto-capture confirmed by webhook; done: captured. */
      capture: 'none' | 'pending' | 'done';
    }
  | { kind: 'requires_action'; pspReference: string }
  | { kind: 'declined'; pspReference: string | null; errorCode: ErrorCode; message: string }
  | { kind: 'failed'; errorCode: ErrorCode; message: string; retryable: boolean }
  | { kind: 'unknown'; errorCode: ErrorCode; message: string };

/**
 * A status check after an `unknown` outcome. `not_found` is only returned when
 * the PSP gives a definite answer that no payment exists for the attempt.
 */
export type StatusCheckOutcome = AuthorizeOutcome | { kind: 'not_found' };

export interface CaptureRequest {
  attemptId: string;
  pspReference: string;
  amount: number;
  currency: string;
  /** Our idempotency key for this operation. */
  operationId: string;
}

export interface RefundRequest {
  refundId: string;
  pspReference: string;
  amount: number;
  currency: string;
  reason?: string | null;
}

export interface VoidRequest {
  attemptId: string;
  pspReference: string;
  operationId: string;
}

/** Captures, refunds and voids. PSPs that confirm these by webhook return pending. */
export type OperationOutcome =
  | { kind: 'succeeded'; pspReference: string | null }
  | { kind: 'pending'; pspReference: string | null }
  | { kind: 'failed'; errorCode: ErrorCode; message: string }
  | { kind: 'unknown'; errorCode: ErrorCode; message: string };

export type WebhookEventType =
  | 'authorized'
  | 'declined'
  | 'captured'
  | 'capture_failed'
  | 'refunded'
  | 'refund_failed'
  | 'voided';

export interface NormalizedWebhookEvent {
  /** PSP event id, used to drop duplicates. */
  eventId: string;
  type: WebhookEventType;
  /** The PSP's id for the payment (authorization). */
  pspReference: string | null;
  /** Our reference echoed back: attempt id for payments, refund id for refunds. */
  merchantReference: string | null;
  /** The PSP's id for a refund, when the event is about one. */
  refundPspReference?: string | null;
  amount?: number;
  errorCode?: ErrorCode;
}

export type Headers = Record<string, string | string[] | undefined>;

export interface WebhookParseResult {
  events: NormalizedWebhookEvent[];
  /** Body to send back; some PSPs (Adyen) expect a fixed acknowledgement. */
  ack?: string;
}

export interface PspAdapter {
  readonly id: PspId;
  readonly displayName: string;
  /** sandbox: calls the PSP's real test API. simulated: the in-process mock. */
  readonly mode: 'sandbox' | 'simulated';
  supportsCurrency(currency: string): boolean;

  authorize(req: AuthorizeRequest): Promise<AuthorizeOutcome>;
  checkStatus(req: AuthorizeRequest): Promise<StatusCheckOutcome>;
  capture(req: CaptureRequest): Promise<OperationOutcome>;
  refund(req: RefundRequest): Promise<OperationOutcome>;
  void(req: VoidRequest): Promise<OperationOutcome>;

  /** Throws WebhookSignatureError when the signature is missing or wrong. */
  parseWebhook(rawBody: string, headers: Headers): WebhookParseResult;
}

export class WebhookSignatureError extends Error {}

export function header(headers: Headers, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}
