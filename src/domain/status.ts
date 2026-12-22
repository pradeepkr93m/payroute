/**
 * The payment status machine. All status changes go through `canTransition`,
 * both for synchronous API responses and for webhooks, which can arrive late,
 * twice, or out of order. A transition that is not listed here is ignored.
 */

export const PAYMENT_STATUSES = [
  'processing',
  'requires_action',
  'authorized',
  'declined',
  'failed',
  'unknown',
  'capture_pending',
  'captured',
  'partially_refunded',
  'refunded',
  'voided',
] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

const TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  // Sent to a PSP; the outcome is not known yet.
  processing: ['authorized', 'requires_action', 'declined', 'failed', 'unknown', 'capture_pending', 'captured'],
  // An ambiguous PSP response: only a status check or webhook may resolve it.
  unknown: ['authorized', 'requires_action', 'declined', 'failed', 'capture_pending', 'captured'],
  requires_action: ['authorized', 'declined', 'failed', 'capture_pending', 'captured'],
  authorized: ['capture_pending', 'captured', 'voided'],
  // A failed capture returns the payment to authorized.
  capture_pending: ['captured', 'authorized'],
  captured: ['partially_refunded', 'refunded'],
  partially_refunded: ['partially_refunded', 'refunded'],
  declined: [],
  failed: [],
  voided: [],
  refunded: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: PaymentStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

/** Statuses a status may be reached from; used for compare-and-set updates. */
export function sourcesOf(to: PaymentStatus): PaymentStatus[] {
  return PAYMENT_STATUSES.filter((from) => canTransition(from, to));
}

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: PaymentStatus,
    readonly to: PaymentStatus,
  ) {
    super(`Cannot move a payment from ${from} to ${to}`);
  }
}
