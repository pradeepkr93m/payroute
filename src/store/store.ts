import type { PaymentStatus } from '../domain/status.js';
import type { Payment, PaymentAttempt, PspId, Refund } from '../domain/types.js';

export type PaymentPatch = Partial<
  Pick<Payment, 'psp' | 'pspReference' | 'attemptId' | 'errorCode' | 'errorMessage' | 'amountCaptured'>
>;

export type AttemptPatch = Partial<
  Pick<PaymentAttempt, 'status' | 'pspReference' | 'errorCode' | 'errorMessage' | 'latencyMs' | 'resolvedBy'>
>;

export type RefundPatch = Partial<Pick<Refund, 'pspReference' | 'errorCode'>>;

export type ReserveRefundResult = { ok: true } | { ok: false; reason: 'not_found' | 'not_captured' | 'exceeds_captured' };

export interface AttemptStat {
  psp: PspId;
  status: string;
  count: number;
  avgLatencyMs: number | null;
}

/**
 * Persistence for payments, attempts, refunds and webhook events.
 *
 * Status changes are compare-and-set: `transitionPayment` only succeeds when
 * the current status may move to the new one (see domain/status.ts). That is
 * what keeps a late webhook from undoing a newer state, and two concurrent
 * captures from both going through.
 */
export interface PaymentStore {
  insertPayment(payment: Payment): Promise<void>;
  getPayment(id: string): Promise<Payment | null>;
  transitionPayment(id: string, to: PaymentStatus, patch?: PaymentPatch): Promise<Payment | null>;
  listPayments(limit: number): Promise<Payment[]>;

  insertAttempt(attempt: PaymentAttempt): Promise<void>;
  updateAttempt(id: string, patch: AttemptPatch): Promise<void>;
  getAttempt(id: string): Promise<PaymentAttempt | null>;
  findAttemptByPspReference(psp: PspId, pspReference: string): Promise<PaymentAttempt | null>;
  listAttempts(paymentId: string): Promise<PaymentAttempt[]>;
  attemptStats(since: Date): Promise<AttemptStat[]>;

  /** Inserts a pending refund if it fits in the captured, not yet refunded amount. */
  reserveRefund(refund: Refund): Promise<ReserveRefundResult>;
  /** Moves a pending refund to succeeded and adds it to the payment's refunded amount. */
  completeRefund(id: string, patch?: RefundPatch): Promise<Refund | null>;
  /** Moves a pending refund to failed, which releases its reserved amount. */
  failRefund(id: string, errorCode: string): Promise<Refund | null>;
  setRefundReference(id: string, pspReference: string): Promise<void>;
  getRefund(id: string): Promise<Refund | null>;
  findRefundByPspReference(psp: PspId, pspReference: string): Promise<Refund | null>;
  listRefunds(paymentId: string): Promise<Refund[]>;

  /** Returns false when the event was already recorded. */
  recordWebhookEvent(psp: PspId, eventId: string, type: string, payload: unknown): Promise<boolean>;
  /** Removes a recorded event whose processing failed, so the PSP's retry is not dropped. */
  forgetWebhookEvent(psp: PspId, eventId: string): Promise<void>;

  close(): Promise<void>;
}
