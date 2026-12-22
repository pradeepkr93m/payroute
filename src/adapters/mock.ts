import { findTestCard } from '../domain/cards.js';
import { ERROR_CODES } from '../domain/errors.js';
import { asRecord, str } from './common.js';
import { hmacHex, safeEqual } from './http.js';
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
 * An in-process PSP used when no sandbox keys are configured, and by the
 * tests. Its behavior can be switched at runtime (from the dashboard or the
 * /internal/mock endpoint) to rehearse outages and every kind of timeout.
 */

export const MOCK_MODES = [
  'normal',
  'down',
  'rate_limited',
  'timeout_before_processing',
  'timeout_after_processing',
  'timeout_unresolved',
] as const;
export type MockMode = (typeof MOCK_MODES)[number];

export interface MockBehavior {
  mode: MockMode;
  latencyMs: number;
  /** Chance, 0 to 1, that a request in normal mode fails as unavailable. */
  failureRate: number;
}

export interface MockPspOptions {
  id: string;
  displayName?: string;
  webhookSecret: string;
  currencies?: string[];
  behavior?: Partial<MockBehavior>;
  random?: () => number;
}

interface MockPayment {
  outcome: AuthorizeOutcome;
  amount: number;
  status: 'authorized' | 'captured' | 'voided' | 'declined' | 'requires_action';
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class MockPspAdapter implements PspAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly mode = 'simulated' as const;
  behavior: MockBehavior;
  readonly payments = new Map<string, MockPayment>();
  readonly calls: Array<{ op: string; attemptId?: string }> = [];
  private readonly currencies: Set<string> | null;
  private readonly random: () => number;
  private sequence = 0;

  constructor(private readonly options: MockPspOptions) {
    this.id = options.id;
    this.displayName = options.displayName ?? `${options.id} (simulated)`;
    this.currencies = options.currencies ? new Set(options.currencies) : null;
    this.random = options.random ?? Math.random;
    this.behavior = { mode: 'normal', latencyMs: 0, failureRate: 0, ...options.behavior };
  }

  setBehavior(patch: Partial<MockBehavior>): void {
    this.behavior = { ...this.behavior, ...patch };
  }

  supportsCurrency(currency: string): boolean {
    return this.currencies === null || this.currencies.has(currency);
  }

  private async delay(): Promise<void> {
    const { latencyMs } = this.behavior;
    if (latencyMs > 0) await sleep(latencyMs * (0.5 + this.random()));
  }

  private nextReference(): string {
    this.sequence += 1;
    return `${this.id}_${Date.now().toString(36)}_${this.sequence}`;
  }

  /** The result the issuer would give for this card, ignoring infrastructure. */
  private issuerOutcome(req: AuthorizeRequest): AuthorizeOutcome {
    const pspReference = this.nextReference();
    const scenario = findTestCard(req.card.number)?.scenario ?? 'success';
    if (scenario === 'success') {
      return { kind: 'authorized', pspReference, capture: req.captureMethod === 'automatic' ? 'done' : 'none' };
    }
    if (scenario === 'requires_action') return { kind: 'requires_action', pspReference };
    if (scenario === 'processing_error') {
      return { kind: 'failed', errorCode: 'processing_error', message: ERROR_CODES.processing_error.message, retryable: false };
    }
    return { kind: 'declined', pspReference, errorCode: scenario, message: ERROR_CODES[scenario].message };
  }

  private store(req: AuthorizeRequest, outcome: AuthorizeOutcome): void {
    const status =
      outcome.kind === 'authorized'
        ? outcome.capture === 'done'
          ? 'captured'
          : 'authorized'
        : outcome.kind === 'requires_action'
          ? 'requires_action'
          : 'declined';
    if (outcome.kind !== 'failed' && outcome.kind !== 'unknown') {
      this.payments.set(req.attemptId, { outcome, amount: req.amount, status });
    }
  }

  async authorize(req: AuthorizeRequest): Promise<AuthorizeOutcome> {
    this.calls.push({ op: 'authorize', attemptId: req.attemptId });
    await this.delay();
    // Idempotent, like the real PSPs: the same attempt id returns the same result.
    const existing = this.payments.get(req.attemptId);
    if (existing) return existing.outcome;

    const { mode, failureRate } = this.behavior;
    if (mode === 'down' || (mode === 'normal' && this.random() < failureRate)) {
      return { kind: 'failed', errorCode: 'psp_unavailable', message: 'Connection refused (simulated)', retryable: true };
    }
    if (mode === 'rate_limited') {
      return { kind: 'failed', errorCode: 'rate_limited', message: 'Too many requests (simulated)', retryable: true };
    }
    if (mode === 'timeout_after_processing') {
      // The PSP charged the card, but the response never reached us.
      this.store(req, this.issuerOutcome(req));
      return { kind: 'unknown', errorCode: 'psp_timeout', message: 'Read timeout (simulated)' };
    }
    if (mode === 'timeout_before_processing' || mode === 'timeout_unresolved') {
      return { kind: 'unknown', errorCode: 'psp_timeout', message: 'Read timeout (simulated)' };
    }
    const outcome = this.issuerOutcome(req);
    this.store(req, outcome);
    return outcome;
  }

  /**
   * Unlike the real adapters, the mock can look an attempt up by reference
   * and give a definite not_found. That is the one case where failover after
   * a timeout is allowed.
   */
  async checkStatus(req: AuthorizeRequest): Promise<StatusCheckOutcome> {
    this.calls.push({ op: 'checkStatus', attemptId: req.attemptId });
    if (this.behavior.mode === 'timeout_unresolved' || this.behavior.mode === 'down') {
      return { kind: 'unknown', errorCode: 'psp_timeout', message: 'Status check timed out (simulated)' };
    }
    const existing = this.payments.get(req.attemptId);
    return existing ? existing.outcome : { kind: 'not_found' };
  }

  private find(pspReference: string): MockPayment | undefined {
    for (const payment of this.payments.values()) {
      if ('pspReference' in payment.outcome && payment.outcome.pspReference === pspReference) return payment;
    }
    return undefined;
  }

  private unavailable(): OperationOutcome | null {
    return this.behavior.mode === 'down'
      ? { kind: 'failed', errorCode: 'psp_unavailable', message: 'Connection refused (simulated)' }
      : null;
  }

  async capture(req: CaptureRequest): Promise<OperationOutcome> {
    this.calls.push({ op: 'capture', attemptId: req.attemptId });
    await this.delay();
    const down = this.unavailable();
    if (down) return down;
    const payment = this.find(req.pspReference);
    if (!payment || payment.status !== 'authorized') {
      return { kind: 'failed', errorCode: 'invalid_request', message: 'Payment is not capturable' };
    }
    payment.status = 'captured';
    return { kind: 'succeeded', pspReference: req.pspReference };
  }

  async refund(req: RefundRequest): Promise<OperationOutcome> {
    this.calls.push({ op: 'refund' });
    await this.delay();
    return this.unavailable() ?? { kind: 'succeeded', pspReference: `${this.id}_refund_${req.refundId}` };
  }

  async void(req: VoidRequest): Promise<OperationOutcome> {
    this.calls.push({ op: 'void', attemptId: req.attemptId });
    const down = this.unavailable();
    if (down) return down;
    const payment = this.find(req.pspReference);
    if (payment) payment.status = 'voided';
    return { kind: 'succeeded', pspReference: req.pspReference };
  }

  /** Signs a body the way this mock PSP signs its webhooks. */
  sign(rawBody: string): string {
    return hmacHex(this.options.webhookSecret, rawBody);
  }

  parseWebhook(rawBody: string, headers: Headers): WebhookParseResult {
    const signature = header(headers, 'x-mock-signature');
    if (!signature || !safeEqual(signature, this.sign(rawBody))) {
      throw new WebhookSignatureError('Mock PSP signature mismatch');
    }
    const body = asRecord(JSON.parse(rawBody));
    const event: NormalizedWebhookEvent = {
      eventId: str(body.id) ?? '',
      type: body.type as NormalizedWebhookEvent['type'],
      pspReference: str(body.pspReference),
      merchantReference: str(body.merchantReference),
      refundPspReference: str(body.refundPspReference),
      ...(typeof body.amount === 'number' ? { amount: body.amount } : {}),
    };
    return { events: [event] };
  }
}
