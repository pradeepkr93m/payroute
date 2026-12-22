import type { AuthorizeRequest, NormalizedWebhookEvent, PspAdapter, StatusCheckOutcome } from '../adapters/types.js';
import { summarizeCard } from '../domain/cards.js';
import { ApiError, ERROR_CODES, type ErrorCode } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { CaptureMethod, CardInput, Payment, PaymentAttempt, PspId, Refund } from '../domain/types.js';
import type { HealthOutcome, HealthStore } from '../health/health.js';
import type { Router } from '../routing/router.js';
import type { PaymentStore } from '../store/store.js';

/**
 * The orchestrator: routes a payment, calls PSPs in order, and decides after
 * each response whether trying the next PSP is safe.
 *
 *   authorized / requires_action  -> done
 *   declined (issuer said no)     -> done, no failover
 *   failed, retryable             -> not processed: try the next PSP
 *   failed, not retryable         -> done
 *   unknown (timeout, 5xx)        -> status check first:
 *       found a result            -> use it, no failover
 *       definite not_found        -> not processed: try the next PSP
 *       still unknown             -> stop; payment is "unknown" until a webhook resolves it
 *
 * If an attempt we gave up on turns out to have been authorized after all
 * (a late webhook), it is voided at once, so the customer is never left with
 * two holds on their card.
 */

export interface CreatePaymentInput {
  amount: number;
  currency: string;
  card: CardInput;
  captureMethod: CaptureMethod;
  merchantReference?: string | null;
  description?: string;
}

export interface PaymentView extends Payment {
  attempts: PaymentAttempt[];
  refunds: Refund[];
}

export interface PaymentServiceOptions {
  store: PaymentStore;
  router: Router;
  adapters: ReadonlyMap<PspId, PspAdapter>;
  health: HealthStore;
  /** Most PSPs to try for one payment. */
  maxAttempts?: number;
  /** Status checks after an ambiguous response, and the pause between them. */
  statusCheckAttempts?: number;
  statusCheckDelayMs?: number;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
  now?: () => number;
}

export type WebhookResult = 'applied' | 'ignored' | 'voided_orphan';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const noopLog = { info: () => {}, warn: () => {} };

export class PaymentService {
  private readonly store: PaymentStore;
  private readonly router: Router;
  private readonly adapters: ReadonlyMap<PspId, PspAdapter>;
  private readonly health: HealthStore;
  private readonly maxAttempts: number;
  private readonly statusCheckAttempts: number;
  private readonly statusCheckDelayMs: number;
  private readonly log: NonNullable<PaymentServiceOptions['log']>;
  private readonly now: () => number;

  constructor(options: PaymentServiceOptions) {
    this.store = options.store;
    this.router = options.router;
    this.adapters = options.adapters;
    this.health = options.health;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.statusCheckAttempts = options.statusCheckAttempts ?? 2;
    this.statusCheckDelayMs = options.statusCheckDelayMs ?? 250;
    this.log = options.log ?? noopLog;
    this.now = options.now ?? Date.now;
  }

  private adapter(psp: PspId): PspAdapter {
    const adapter = this.adapters.get(psp);
    if (!adapter) throw new ApiError(500, 'psp_not_configured', `PSP ${psp} is not configured`);
    return adapter;
  }

  async getPaymentView(id: string): Promise<PaymentView | null> {
    const payment = await this.store.getPayment(id);
    if (!payment) return null;
    const [attempts, refunds] = await Promise.all([this.store.listAttempts(id), this.store.listRefunds(id)]);
    return { ...payment, attempts, refunds };
  }

  private async requireView(id: string): Promise<PaymentView> {
    const view = await this.getPaymentView(id);
    if (!view) throw new ApiError(404, 'payment_not_found', `No payment ${id}`);
    return view;
  }

  async createPayment(input: CreatePaymentInput): Promise<PaymentView> {
    const card = summarizeCard(input.card);
    const routing = await this.router.decide({ amount: input.amount, currency: input.currency, card });
    const now = new Date(this.now());
    const payment: Payment = {
      id: newId('pay'),
      merchantReference: input.merchantReference ?? null,
      amount: input.amount,
      currency: input.currency,
      captureMethod: input.captureMethod,
      status: 'processing',
      amountCaptured: 0,
      amountRefunded: 0,
      card,
      psp: null,
      pspReference: null,
      attemptId: null,
      errorCode: null,
      errorMessage: null,
      routing,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.insertPayment(payment);

    let lastFailure: { code: ErrorCode; message: string } = {
      code: 'unsupported_by_psp',
      message: 'No configured PSP can take this payment',
    };

    for (const psp of routing.order.slice(0, this.maxAttempts)) {
      const adapter = this.adapter(psp);
      const attempt = await this.newAttempt(payment.id, psp);
      const request: AuthorizeRequest = {
        attemptId: attempt.id,
        paymentId: payment.id,
        amount: input.amount,
        currency: input.currency,
        captureMethod: input.captureMethod,
        card: input.card,
        description: input.description,
      };

      const started = this.now();
      let outcome: StatusCheckOutcome = await this.safeCall(() => adapter.authorize(request));
      let resolvedBy: PaymentAttempt['resolvedBy'] = 'response';
      await this.health.record(psp, healthOutcome(outcome), this.now() - started);

      if (outcome.kind === 'unknown') {
        this.log.warn({ paymentId: payment.id, psp, errorCode: outcome.errorCode }, 'ambiguous PSP response, checking status');
        const first = outcome;
        outcome = await this.checkStatus(adapter, request);
        resolvedBy = 'status_check';
        if (outcome.kind === 'not_found') {
          // The PSP confirmed it never processed the attempt: failover is safe.
          await this.store.updateAttempt(attempt.id, {
            status: 'failed',
            errorCode: first.errorCode,
            errorMessage: `${first.message}; status check confirmed not processed`,
            latencyMs: this.now() - started,
            resolvedBy,
          });
          lastFailure = { code: first.errorCode, message: first.message };
          continue;
        }
      }
      const latencyMs = this.now() - started;

      switch (outcome.kind) {
        case 'unknown':
          await this.store.updateAttempt(attempt.id, {
            status: 'unknown',
            errorCode: outcome.errorCode,
            errorMessage: outcome.message,
            latencyMs,
            resolvedBy: null,
          });
          return this.finish(payment.id, 'unknown', {
            psp,
            attemptId: attempt.id,
            errorCode: outcome.errorCode,
            errorMessage: `${outcome.message}. Outcome unknown; awaiting PSP webhook.`,
          });

        case 'authorized': {
          await this.store.updateAttempt(attempt.id, {
            status: 'authorized',
            pspReference: outcome.pspReference,
            latencyMs,
            resolvedBy,
          });
          const status = outcome.capture === 'done' ? 'captured' : outcome.capture === 'pending' ? 'capture_pending' : 'authorized';
          return this.finish(payment.id, status, {
            psp,
            attemptId: attempt.id,
            pspReference: outcome.pspReference,
            amountCaptured: status === 'captured' ? input.amount : 0,
          });
        }

        case 'requires_action':
          await this.store.updateAttempt(attempt.id, {
            status: 'requires_action',
            pspReference: outcome.pspReference,
            latencyMs,
            resolvedBy,
          });
          return this.finish(payment.id, 'requires_action', { psp, attemptId: attempt.id, pspReference: outcome.pspReference });

        case 'declined':
          await this.store.updateAttempt(attempt.id, {
            status: 'declined',
            pspReference: outcome.pspReference,
            errorCode: outcome.errorCode,
            errorMessage: outcome.message,
            latencyMs,
            resolvedBy,
          });
          return this.finish(payment.id, 'declined', {
            psp,
            attemptId: attempt.id,
            pspReference: outcome.pspReference,
            errorCode: outcome.errorCode,
            errorMessage: outcome.message,
          });

        case 'failed':
          await this.store.updateAttempt(attempt.id, {
            status: 'failed',
            errorCode: outcome.errorCode,
            errorMessage: outcome.message,
            latencyMs,
            resolvedBy,
          });
          lastFailure = { code: outcome.errorCode, message: outcome.message };
          if (outcome.retryable) continue;
          return this.finish(payment.id, 'failed', { errorCode: outcome.errorCode, errorMessage: outcome.message });
      }
    }

    return this.finish(payment.id, 'failed', {
      errorCode: lastFailure.code,
      errorMessage:
        routing.order.length === 0 ? lastFailure.message : `All PSPs failed; last error: ${lastFailure.message}`,
    });
  }

  private async newAttempt(paymentId: string, psp: PspId): Promise<PaymentAttempt> {
    const now = new Date(this.now());
    const attempt: PaymentAttempt = {
      id: newId('att'),
      paymentId,
      psp,
      status: 'pending',
      pspReference: null,
      errorCode: null,
      errorMessage: null,
      latencyMs: null,
      resolvedBy: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.insertAttempt(attempt);
    return attempt;
  }

  /** An adapter that throws is treated as ambiguous: we cannot know how far it got. */
  private async safeCall<T extends StatusCheckOutcome>(fn: () => Promise<T>): Promise<StatusCheckOutcome> {
    try {
      return await fn();
    } catch (err) {
      return { kind: 'unknown', errorCode: 'processing_error', message: (err as Error).message };
    }
  }

  private async checkStatus(adapter: PspAdapter, request: AuthorizeRequest): Promise<StatusCheckOutcome> {
    let result: StatusCheckOutcome = { kind: 'unknown', errorCode: 'psp_timeout', message: 'status check not run' };
    for (let i = 0; i < this.statusCheckAttempts; i++) {
      if (i > 0 && this.statusCheckDelayMs > 0) await sleep(this.statusCheckDelayMs * i);
      result = await this.safeCall(() => adapter.checkStatus(request));
      if (result.kind !== 'unknown') return result;
    }
    return result;
  }

  private async finish(
    id: string,
    status: Payment['status'],
    patch: Parameters<PaymentStore['transitionPayment']>[2],
  ): Promise<PaymentView> {
    const updated = await this.store.transitionPayment(id, status, patch);
    if (!updated) this.log.warn({ paymentId: id, status }, 'payment status changed concurrently');
    return this.requireView(id);
  }

  async capture(paymentId: string, amount: number | undefined, operationId: string): Promise<PaymentView> {
    const payment = await this.requireView(paymentId);
    if (payment.status !== 'authorized') {
      throw new ApiError(409, 'invalid_state', `Payment is ${payment.status}; only authorized payments can be captured`);
    }
    const captureAmount = amount ?? payment.amount;
    if (captureAmount > payment.amount) {
      throw new ApiError(400, 'amount_too_large', 'Capture amount exceeds the authorized amount');
    }
    // Claim the capture; a concurrent capture loses here instead of at the PSP.
    if (!(await this.store.transitionPayment(paymentId, 'capture_pending'))) {
      throw new ApiError(409, 'invalid_state', 'Payment is being captured by another request');
    }
    const adapter = this.adapter(payment.psp!);
    const outcome = await adapter
      .capture({
        attemptId: payment.attemptId!,
        pspReference: payment.pspReference!,
        amount: captureAmount,
        currency: payment.currency,
        operationId,
      })
      .catch((err: Error) => ({ kind: 'unknown' as const, errorCode: 'processing_error' as const, message: err.message }));

    switch (outcome.kind) {
      case 'succeeded':
        await this.store.transitionPayment(paymentId, 'captured', { amountCaptured: captureAmount });
        break;
      case 'failed':
        await this.store.transitionPayment(paymentId, 'authorized', {
          errorCode: outcome.errorCode,
          errorMessage: outcome.message,
        });
        throw new ApiError(402, outcome.errorCode, `Capture failed: ${outcome.message}`);
      // pending and unknown: stays capture_pending until the PSP's webhook.
    }
    return this.requireView(paymentId);
  }

  async refund(input: { paymentId: string; amount?: number; reason?: string | null }, refundId = newId('re')): Promise<Refund> {
    const payment = await this.requireView(input.paymentId);
    const amount = input.amount ?? payment.amountCaptured - payment.amountRefunded;
    if (amount <= 0) throw new ApiError(409, 'nothing_to_refund', 'The payment has no captured amount left to refund');
    const now = new Date(this.now());
    const refund: Refund = {
      id: refundId,
      paymentId: payment.id,
      amount,
      currency: payment.currency,
      status: 'pending',
      reason: input.reason ?? null,
      psp: payment.psp!,
      pspReference: null,
      errorCode: null,
      createdAt: now,
      updatedAt: now,
    };
    const reserved = await this.store.reserveRefund(refund);
    if (!reserved.ok) {
      if (reserved.reason === 'not_captured') {
        throw new ApiError(409, 'invalid_state', `Payment is ${payment.status}; only captured payments can be refunded`);
      }
      throw new ApiError(400, 'amount_too_large', 'Refund exceeds the captured amount not yet refunded');
    }

    const outcome = await this.adapter(refund.psp)
      .refund({ refundId, pspReference: payment.pspReference!, amount, currency: payment.currency, reason: refund.reason })
      .catch((err: Error) => ({ kind: 'unknown' as const, errorCode: 'processing_error' as const, message: err.message }));

    switch (outcome.kind) {
      case 'succeeded':
        await this.store.completeRefund(refundId, { pspReference: outcome.pspReference });
        break;
      case 'pending':
        if (outcome.pspReference) await this.store.setRefundReference(refundId, outcome.pspReference);
        break;
      case 'failed':
        await this.store.failRefund(refundId, outcome.errorCode);
        break;
      // unknown: stays pending (and reserved) until the webhook settles it.
    }
    return (await this.store.getRefund(refundId))!;
  }

  /** Applies one verified, de-duplicated webhook event. */
  async applyWebhookEvent(psp: PspId, event: NormalizedWebhookEvent): Promise<WebhookResult> {
    if (event.type === 'refunded' || event.type === 'refund_failed') {
      const refund =
        (event.merchantReference ? await this.store.getRefund(event.merchantReference) : null) ??
        (event.refundPspReference ? await this.store.findRefundByPspReference(psp, event.refundPspReference) : null);
      if (!refund || refund.psp !== psp) return 'ignored';
      const done =
        event.type === 'refunded'
          ? await this.store.completeRefund(refund.id, { pspReference: event.refundPspReference ?? undefined })
          : await this.store.failRefund(refund.id, event.errorCode ?? 'processing_error');
      return done ? 'applied' : 'ignored';
    }

    const attempt = await this.findAttempt(psp, event);
    if (!attempt) return 'ignored';
    const payment = await this.store.getPayment(attempt.paymentId);
    if (!payment) return 'ignored';
    const isCurrent = payment.attemptId === attempt.id;

    switch (event.type) {
      case 'authorized':
      case 'captured': {
        if (!isCurrent) return this.voidOrphan(payment, attempt, event);
        await this.store.updateAttempt(attempt.id, {
          status: 'authorized',
          pspReference: event.pspReference ?? attempt.pspReference,
          resolvedBy: attempt.status === 'unknown' ? 'webhook' : attempt.resolvedBy,
        });
        const pspReference = event.pspReference ?? payment.pspReference;
        const moved =
          event.type === 'authorized'
            ? await this.store.transitionPayment(payment.id, 'authorized', { pspReference, errorCode: null, errorMessage: null })
            : await this.store.transitionPayment(payment.id, 'captured', {
                pspReference,
                amountCaptured: event.amount ?? payment.amount,
                errorCode: null,
                errorMessage: null,
              });
        return moved ? 'applied' : 'ignored';
      }
      case 'declined': {
        if (!isCurrent) return 'ignored';
        await this.store.updateAttempt(attempt.id, { status: 'declined', errorCode: event.errorCode ?? 'card_declined' });
        const code = event.errorCode ?? 'card_declined';
        const moved = await this.store.transitionPayment(payment.id, 'declined', {
          errorCode: code,
          errorMessage: ERROR_CODES[code].message,
        });
        return moved ? 'applied' : 'ignored';
      }
      case 'capture_failed': {
        if (!isCurrent) return 'ignored';
        const moved = await this.store.transitionPayment(payment.id, 'authorized', {
          errorCode: 'processing_error',
          errorMessage: 'Capture failed at the PSP',
        });
        return moved ? 'applied' : 'ignored';
      }
      case 'voided': {
        await this.store.updateAttempt(attempt.id, { status: 'voided' });
        if (!isCurrent) return 'applied';
        return (await this.store.transitionPayment(payment.id, 'voided')) ? 'applied' : 'ignored';
      }
    }
    return 'ignored';
  }

  private async findAttempt(psp: PspId, event: NormalizedWebhookEvent): Promise<PaymentAttempt | null> {
    if (event.merchantReference) {
      const attempt = await this.store.getAttempt(event.merchantReference);
      if (attempt && attempt.psp === psp) return attempt;
    }
    if (event.pspReference) return this.store.findAttemptByPspReference(psp, event.pspReference);
    return null;
  }

  /**
   * An authorization for an attempt that is not the payment's outcome: we
   * failed over from it, or the payment already ended. Release the hold so
   * the customer is not charged twice.
   */
  private async voidOrphan(payment: Payment, attempt: PaymentAttempt, event: NormalizedWebhookEvent): Promise<WebhookResult> {
    const pspReference = event.pspReference ?? attempt.pspReference;
    if (attempt.status === 'voided' || !pspReference) return 'ignored';
    this.log.warn({ paymentId: payment.id, attemptId: attempt.id, psp: attempt.psp }, 'late authorization on abandoned attempt; voiding');
    const adapter = this.adapter(attempt.psp);
    // A captured payment can no longer be voided; it has to be refunded.
    const outcome =
      event.type === 'captured'
        ? await adapter.refund({
            refundId: `orphan_${attempt.id}`,
            pspReference,
            amount: event.amount ?? payment.amount,
            currency: payment.currency,
            reason: 'duplicate',
          })
        : await adapter.void({ attemptId: attempt.id, pspReference, operationId: `void_${attempt.id}` });
    if (outcome.kind === 'failed' || outcome.kind === 'unknown') {
      // Leave it for an operator; never mark it voided without the PSP's word.
      await this.store.updateAttempt(attempt.id, {
        status: 'authorized',
        pspReference,
        errorCode: outcome.errorCode,
        errorMessage: `Orphaned authorization; void failed: ${outcome.message}`,
      });
      return 'ignored';
    }
    await this.store.updateAttempt(attempt.id, { status: 'voided', pspReference, resolvedBy: 'webhook' });
    return 'voided_orphan';
  }
}

function healthOutcome(outcome: StatusCheckOutcome): HealthOutcome {
  switch (outcome.kind) {
    case 'authorized':
    case 'requires_action':
      return 'success';
    case 'declined':
      return 'decline';
    case 'failed':
      // Our own bad request says nothing about the PSP's health.
      return outcome.errorCode === 'invalid_request' ? 'decline' : 'infra_failure';
    default:
      return 'infra_failure';
  }
}

