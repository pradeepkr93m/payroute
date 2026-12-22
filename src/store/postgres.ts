import type { Pool, PoolClient } from 'pg';
import { sourcesOf, type PaymentStatus } from '../domain/status.js';
import type { Payment, PaymentAttempt, PspId, Refund } from '../domain/types.js';
import type {
  AttemptPatch,
  AttemptStat,
  PaymentPatch,
  PaymentStore,
  RefundPatch,
  ReserveRefundResult,
} from './store.js';

type Row = Record<string, unknown>;

const num = (v: unknown) => Number(v);
const strOrNull = (v: unknown) => (v === null || v === undefined ? null : String(v));

function toPayment(r: Row): Payment {
  return {
    id: String(r.id),
    merchantReference: strOrNull(r.merchant_reference),
    amount: num(r.amount),
    currency: String(r.currency),
    captureMethod: r.capture_method as Payment['captureMethod'],
    status: r.status as PaymentStatus,
    amountCaptured: num(r.amount_captured),
    amountRefunded: num(r.amount_refunded),
    card: r.card as Payment['card'],
    psp: strOrNull(r.psp),
    pspReference: strOrNull(r.psp_reference),
    attemptId: strOrNull(r.attempt_id),
    errorCode: strOrNull(r.error_code),
    errorMessage: strOrNull(r.error_message),
    routing: r.routing as Payment['routing'],
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  };
}

function toAttempt(r: Row): PaymentAttempt {
  return {
    id: String(r.id),
    paymentId: String(r.payment_id),
    psp: String(r.psp),
    status: r.status as PaymentAttempt['status'],
    pspReference: strOrNull(r.psp_reference),
    errorCode: strOrNull(r.error_code),
    errorMessage: strOrNull(r.error_message),
    latencyMs: r.latency_ms === null ? null : num(r.latency_ms),
    resolvedBy: (r.resolved_by as PaymentAttempt['resolvedBy']) ?? null,
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  };
}

function toRefund(r: Row): Refund {
  return {
    id: String(r.id),
    paymentId: String(r.payment_id),
    amount: num(r.amount),
    currency: String(r.currency),
    status: r.status as Refund['status'],
    reason: strOrNull(r.reason),
    psp: String(r.psp),
    pspReference: strOrNull(r.psp_reference),
    errorCode: strOrNull(r.error_code),
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  };
}

const PAYMENT_COLUMNS: Record<keyof PaymentPatch, string> = {
  psp: 'psp',
  pspReference: 'psp_reference',
  attemptId: 'attempt_id',
  errorCode: 'error_code',
  errorMessage: 'error_message',
  amountCaptured: 'amount_captured',
};

const ATTEMPT_COLUMNS: Record<keyof AttemptPatch, string> = {
  status: 'status',
  pspReference: 'psp_reference',
  errorCode: 'error_code',
  errorMessage: 'error_message',
  latencyMs: 'latency_ms',
  resolvedBy: 'resolved_by',
};

/** Builds "col = $n" pairs for the defined keys of a patch. */
function setClause<T extends object>(patch: T, columns: Record<keyof T, string>, offset: number) {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    values.push(value);
    sets.push(`${columns[key as keyof T]} = $${offset + values.length}`);
  }
  return { sets, values };
}

export class PostgresPaymentStore implements PaymentStore {
  constructor(private readonly pool: Pool) {}

  private async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async insertPayment(p: Payment): Promise<void> {
    await this.pool.query(
      `INSERT INTO payments (id, merchant_reference, amount, currency, capture_method, status, amount_captured,
         amount_refunded, card, psp, psp_reference, attempt_id, error_code, error_message, routing, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        p.id,
        p.merchantReference,
        p.amount,
        p.currency,
        p.captureMethod,
        p.status,
        p.amountCaptured,
        p.amountRefunded,
        JSON.stringify(p.card),
        p.psp,
        p.pspReference,
        p.attemptId,
        p.errorCode,
        p.errorMessage,
        JSON.stringify(p.routing),
        p.createdAt,
        p.updatedAt,
      ],
    );
  }

  async getPayment(id: string): Promise<Payment | null> {
    const { rows } = await this.pool.query('SELECT * FROM payments WHERE id = $1', [id]);
    return rows[0] ? toPayment(rows[0]) : null;
  }

  async transitionPayment(id: string, to: PaymentStatus, patch: PaymentPatch = {}): Promise<Payment | null> {
    // $1 id, $2 new status, $3.. patch values, then the allowed source statuses.
    const { sets, values } = setClause(patch, PAYMENT_COLUMNS, 2);
    const { rows } = await this.pool.query(
      `UPDATE payments SET status = $2, updated_at = now()${sets.length ? `, ${sets.join(', ')}` : ''}
       WHERE id = $1 AND status = ANY($${values.length + 3}::text[]) RETURNING *`,
      [id, to, ...values, sourcesOf(to)],
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }

  async listPayments(limit: number): Promise<Payment[]> {
    const { rows } = await this.pool.query('SELECT * FROM payments ORDER BY created_at DESC LIMIT $1', [limit]);
    return rows.map(toPayment);
  }

  async insertAttempt(a: PaymentAttempt): Promise<void> {
    await this.pool.query(
      `INSERT INTO payment_attempts (id, payment_id, psp, status, psp_reference, error_code, error_message,
         latency_ms, resolved_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        a.id,
        a.paymentId,
        a.psp,
        a.status,
        a.pspReference,
        a.errorCode,
        a.errorMessage,
        a.latencyMs,
        a.resolvedBy,
        a.createdAt,
        a.updatedAt,
      ],
    );
  }

  async updateAttempt(id: string, patch: AttemptPatch): Promise<void> {
    const { sets, values } = setClause(patch, ATTEMPT_COLUMNS, 1);
    if (!sets.length) return;
    await this.pool.query(`UPDATE payment_attempts SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, [
      id,
      ...values,
    ]);
  }

  async getAttempt(id: string): Promise<PaymentAttempt | null> {
    const { rows } = await this.pool.query('SELECT * FROM payment_attempts WHERE id = $1', [id]);
    return rows[0] ? toAttempt(rows[0]) : null;
  }

  async findAttemptByPspReference(psp: PspId, pspReference: string): Promise<PaymentAttempt | null> {
    const { rows } = await this.pool.query('SELECT * FROM payment_attempts WHERE psp = $1 AND psp_reference = $2', [
      psp,
      pspReference,
    ]);
    return rows[0] ? toAttempt(rows[0]) : null;
  }

  async listAttempts(paymentId: string): Promise<PaymentAttempt[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM payment_attempts WHERE payment_id = $1 ORDER BY seq',
      [paymentId],
    );
    return rows.map(toAttempt);
  }

  async attemptStats(since: Date): Promise<AttemptStat[]> {
    const { rows } = await this.pool.query(
      `SELECT psp, status, count(*)::int AS count, round(avg(latency_ms))::int AS avg_latency
         FROM payment_attempts WHERE created_at >= $1 GROUP BY psp, status`,
      [since],
    );
    return rows.map((r) => ({
      psp: String(r.psp),
      status: String(r.status),
      count: num(r.count),
      avgLatencyMs: r.avg_latency === null ? null : num(r.avg_latency),
    }));
  }

  async reserveRefund(refund: Refund): Promise<ReserveRefundResult> {
    return this.tx(async (client) => {
      // The row lock serializes refunds for one payment.
      const { rows } = await client.query('SELECT status, amount_captured FROM payments WHERE id = $1 FOR UPDATE', [
        refund.paymentId,
      ]);
      const payment = rows[0];
      if (!payment) return { ok: false, reason: 'not_found' } as const;
      if (payment.status !== 'captured' && payment.status !== 'partially_refunded') {
        return { ok: false, reason: 'not_captured' } as const;
      }
      const reserved = await client.query(
        `SELECT coalesce(sum(amount), 0) AS total FROM refunds WHERE payment_id = $1 AND status <> 'failed'`,
        [refund.paymentId],
      );
      if (num(reserved.rows[0].total) + refund.amount > num(payment.amount_captured)) {
        return { ok: false, reason: 'exceeds_captured' } as const;
      }
      await client.query(
        `INSERT INTO refunds (id, payment_id, amount, currency, status, reason, psp, psp_reference, error_code, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          refund.id,
          refund.paymentId,
          refund.amount,
          refund.currency,
          refund.status,
          refund.reason,
          refund.psp,
          refund.pspReference,
          refund.errorCode,
          refund.createdAt,
          refund.updatedAt,
        ],
      );
      return { ok: true } as const;
    });
  }

  async completeRefund(id: string, patch: RefundPatch = {}): Promise<Refund | null> {
    return this.tx(async (client) => {
      const { rows } = await client.query(
        `UPDATE refunds SET status = 'succeeded', updated_at = now(),
           psp_reference = coalesce($2, psp_reference)
         WHERE id = $1 AND status = 'pending' RETURNING *`,
        [id, patch.pspReference ?? null],
      );
      if (!rows[0]) return null;
      const refund = toRefund(rows[0]);
      await client.query(
        `UPDATE payments SET amount_refunded = amount_refunded + $2, updated_at = now(),
           status = CASE WHEN amount_refunded + $2 >= amount_captured THEN 'refunded' ELSE 'partially_refunded' END
         WHERE id = $1`,
        [refund.paymentId, refund.amount],
      );
      return refund;
    });
  }

  async failRefund(id: string, errorCode: string): Promise<Refund | null> {
    const { rows } = await this.pool.query(
      `UPDATE refunds SET status = 'failed', error_code = $2, updated_at = now()
       WHERE id = $1 AND status = 'pending' RETURNING *`,
      [id, errorCode],
    );
    return rows[0] ? toRefund(rows[0]) : null;
  }

  async setRefundReference(id: string, pspReference: string): Promise<void> {
    await this.pool.query('UPDATE refunds SET psp_reference = $2, updated_at = now() WHERE id = $1', [id, pspReference]);
  }

  async getRefund(id: string): Promise<Refund | null> {
    const { rows } = await this.pool.query('SELECT * FROM refunds WHERE id = $1', [id]);
    return rows[0] ? toRefund(rows[0]) : null;
  }

  async findRefundByPspReference(psp: PspId, pspReference: string): Promise<Refund | null> {
    const { rows } = await this.pool.query('SELECT * FROM refunds WHERE psp = $1 AND psp_reference = $2', [
      psp,
      pspReference,
    ]);
    return rows[0] ? toRefund(rows[0]) : null;
  }

  async listRefunds(paymentId: string): Promise<Refund[]> {
    const { rows } = await this.pool.query('SELECT * FROM refunds WHERE payment_id = $1 ORDER BY created_at', [
      paymentId,
    ]);
    return rows.map(toRefund);
  }

  async recordWebhookEvent(psp: PspId, eventId: string, type: string, payload: unknown): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO webhook_events (psp, event_id, type, payload) VALUES ($1, $2, $3, $4)
       ON CONFLICT (psp, event_id) DO NOTHING`,
      [psp, eventId, type, JSON.stringify(payload)],
    );
    return result.rowCount === 1;
  }

  async forgetWebhookEvent(psp: PspId, eventId: string): Promise<void> {
    await this.pool.query('DELETE FROM webhook_events WHERE psp = $1 AND event_id = $2', [psp, eventId]);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
