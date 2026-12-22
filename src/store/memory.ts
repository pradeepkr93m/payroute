import { canTransition, type PaymentStatus } from '../domain/status.js';
import type { Payment, PaymentAttempt, PspId, Refund } from '../domain/types.js';
import type {
  AttemptPatch,
  AttemptStat,
  PaymentPatch,
  PaymentStore,
  RefundPatch,
  ReserveRefundResult,
} from './store.js';

/**
 * In-memory store for tests and for running without Postgres. Node runs this
 * code on one thread and no method awaits midway, so each method is atomic.
 */
export class MemoryPaymentStore implements PaymentStore {
  private readonly payments = new Map<string, Payment>();
  private readonly attempts = new Map<string, PaymentAttempt>();
  private readonly refunds = new Map<string, Refund>();
  private readonly webhookEvents = new Set<string>();

  async insertPayment(payment: Payment): Promise<void> {
    this.payments.set(payment.id, structuredClone(payment));
  }

  async getPayment(id: string): Promise<Payment | null> {
    const payment = this.payments.get(id);
    return payment ? structuredClone(payment) : null;
  }

  async transitionPayment(id: string, to: PaymentStatus, patch: PaymentPatch = {}): Promise<Payment | null> {
    const payment = this.payments.get(id);
    if (!payment || !canTransition(payment.status, to)) return null;
    Object.assign(payment, patch, { status: to, updatedAt: new Date() });
    return structuredClone(payment);
  }

  async listPayments(limit: number): Promise<Payment[]> {
    return [...this.payments.values()]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((p) => structuredClone(p));
  }

  async insertAttempt(attempt: PaymentAttempt): Promise<void> {
    this.attempts.set(attempt.id, structuredClone(attempt));
  }

  async updateAttempt(id: string, patch: AttemptPatch): Promise<void> {
    const attempt = this.attempts.get(id);
    if (attempt) Object.assign(attempt, patch, { updatedAt: new Date() });
  }

  async getAttempt(id: string): Promise<PaymentAttempt | null> {
    const attempt = this.attempts.get(id);
    return attempt ? structuredClone(attempt) : null;
  }

  async findAttemptByPspReference(psp: PspId, pspReference: string): Promise<PaymentAttempt | null> {
    for (const attempt of this.attempts.values()) {
      if (attempt.psp === psp && attempt.pspReference === pspReference) return structuredClone(attempt);
    }
    return null;
  }

  async listAttempts(paymentId: string): Promise<PaymentAttempt[]> {
    return [...this.attempts.values()]
      .filter((a) => a.paymentId === paymentId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((a) => structuredClone(a));
  }

  async attemptStats(since: Date): Promise<AttemptStat[]> {
    const groups = new Map<string, { psp: string; status: string; count: number; latency: number; timed: number }>();
    for (const a of this.attempts.values()) {
      if (a.createdAt < since) continue;
      const key = `${a.psp}:${a.status}`;
      const group = groups.get(key) ?? { psp: a.psp, status: a.status, count: 0, latency: 0, timed: 0 };
      group.count += 1;
      if (a.latencyMs !== null) {
        group.latency += a.latencyMs;
        group.timed += 1;
      }
      groups.set(key, group);
    }
    return [...groups.values()].map((g) => ({
      psp: g.psp,
      status: g.status,
      count: g.count,
      avgLatencyMs: g.timed ? Math.round(g.latency / g.timed) : null,
    }));
  }

  async reserveRefund(refund: Refund): Promise<ReserveRefundResult> {
    const payment = this.payments.get(refund.paymentId);
    if (!payment) return { ok: false, reason: 'not_found' };
    if (payment.status !== 'captured' && payment.status !== 'partially_refunded') return { ok: false, reason: 'not_captured' };
    const reserved = [...this.refunds.values()]
      .filter((r) => r.paymentId === refund.paymentId && r.status !== 'failed')
      .reduce((sum, r) => sum + r.amount, 0);
    if (reserved + refund.amount > payment.amountCaptured) return { ok: false, reason: 'exceeds_captured' };
    this.refunds.set(refund.id, structuredClone(refund));
    return { ok: true };
  }

  async completeRefund(id: string, patch: RefundPatch = {}): Promise<Refund | null> {
    const refund = this.refunds.get(id);
    if (!refund || refund.status !== 'pending') return null;
    const payment = this.payments.get(refund.paymentId);
    if (!payment) return null;
    Object.assign(refund, patch, { status: 'succeeded', updatedAt: new Date() });
    payment.amountRefunded += refund.amount;
    payment.status = payment.amountRefunded >= payment.amountCaptured ? 'refunded' : 'partially_refunded';
    payment.updatedAt = new Date();
    return structuredClone(refund);
  }

  async failRefund(id: string, errorCode: string): Promise<Refund | null> {
    const refund = this.refunds.get(id);
    if (!refund || refund.status !== 'pending') return null;
    Object.assign(refund, { status: 'failed', errorCode, updatedAt: new Date() });
    return structuredClone(refund);
  }

  async setRefundReference(id: string, pspReference: string): Promise<void> {
    const refund = this.refunds.get(id);
    if (refund) refund.pspReference = pspReference;
  }

  async getRefund(id: string): Promise<Refund | null> {
    const refund = this.refunds.get(id);
    return refund ? structuredClone(refund) : null;
  }

  async findRefundByPspReference(psp: PspId, pspReference: string): Promise<Refund | null> {
    for (const refund of this.refunds.values()) {
      if (refund.psp === psp && refund.pspReference === pspReference) return structuredClone(refund);
    }
    return null;
  }

  async listRefunds(paymentId: string): Promise<Refund[]> {
    return [...this.refunds.values()].filter((r) => r.paymentId === paymentId).map((r) => structuredClone(r));
  }

  async recordWebhookEvent(psp: PspId, eventId: string): Promise<boolean> {
    const key = `${psp}:${eventId}`;
    if (this.webhookEvents.has(key)) return false;
    this.webhookEvents.add(key);
    return true;
  }

  async forgetWebhookEvent(psp: PspId, eventId: string): Promise<void> {
    this.webhookEvents.delete(`${psp}:${eventId}`);
  }

  async close(): Promise<void> {}
}
