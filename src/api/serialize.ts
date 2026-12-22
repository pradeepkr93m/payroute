import type { PaymentView } from '../orchestrator/payments.js';
import type { Refund } from '../domain/types.js';

/** Public JSON shapes. Kept separate from storage types so either can change. */

export function paymentJson(p: PaymentView) {
  return {
    id: p.id,
    object: 'payment',
    status: p.status,
    amount: p.amount,
    currency: p.currency,
    captureMethod: p.captureMethod,
    amountCaptured: p.amountCaptured,
    amountRefunded: p.amountRefunded,
    merchantReference: p.merchantReference,
    psp: p.psp,
    pspReference: p.pspReference,
    error: p.errorCode ? { code: p.errorCode, message: p.errorMessage } : null,
    card: p.card,
    routing: p.routing,
    attempts: p.attempts.map((a) => ({
      id: a.id,
      psp: a.psp,
      status: a.status,
      pspReference: a.pspReference,
      errorCode: a.errorCode,
      errorMessage: a.errorMessage,
      latencyMs: a.latencyMs,
      resolvedBy: a.resolvedBy,
      createdAt: a.createdAt,
    })),
    refunds: p.refunds.map(refundJson),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function refundJson(r: Refund) {
  return {
    id: r.id,
    object: 'refund',
    paymentId: r.paymentId,
    status: r.status,
    amount: r.amount,
    currency: r.currency,
    reason: r.reason,
    psp: r.psp,
    pspReference: r.pspReference,
    errorCode: r.errorCode,
    createdAt: r.createdAt,
  };
}
