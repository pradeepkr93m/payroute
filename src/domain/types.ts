/**
 * Normalized domain model. Every PSP response is translated into these types
 * by its adapter, so nothing above the adapter layer knows PSP-specific codes.
 */

import type { PaymentStatus } from './status.js';

export type PspId = string;

export type CaptureMethod = 'automatic' | 'manual';

export interface CardInput {
  number: string;
  expMonth: number;
  expYear: number;
  cvc: string;
  holderName?: string;
}

export interface CardSummary {
  brand: string;
  last4: string;
  bin: string;
  binCountry: string | null;
}

export interface RoutingCandidate {
  psp: PspId;
  eligible: boolean;
  /** Why the candidate was skipped, or a note such as "half-open probe". */
  reason?: string;
}

export interface RoutingDecision {
  rule: string;
  candidates: RoutingCandidate[];
  /** Eligible PSPs in the order they will be tried. */
  order: PspId[];
}

export type AttemptStatus =
  | 'pending'
  | 'authorized'
  | 'requires_action'
  | 'declined'
  | 'failed'
  | 'unknown'
  | 'voided';

export interface PaymentAttempt {
  id: string;
  paymentId: string;
  psp: PspId;
  status: AttemptStatus;
  pspReference: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  latencyMs: number | null;
  /** Set when the outcome came from a status check after an ambiguous response. */
  resolvedBy: 'response' | 'status_check' | 'webhook' | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Payment {
  id: string;
  merchantReference: string | null;
  amount: number;
  currency: string;
  captureMethod: CaptureMethod;
  status: PaymentStatus;
  amountCaptured: number;
  amountRefunded: number;
  card: CardSummary;
  psp: PspId | null;
  pspReference: string | null;
  /** Attempt that produced the payment's outcome. */
  attemptId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  routing: RoutingDecision;
  createdAt: Date;
  updatedAt: Date;
}

export type RefundStatus = 'pending' | 'succeeded' | 'failed';

export interface Refund {
  id: string;
  paymentId: string;
  amount: number;
  currency: string;
  status: RefundStatus;
  reason: string | null;
  psp: PspId;
  pspReference: string | null;
  errorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}
