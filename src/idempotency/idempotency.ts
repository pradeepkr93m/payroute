import { createHash } from 'node:crypto';
import type { Pool } from 'pg';

/**
 * Client idempotency keys, like Stripe's Idempotency-Key header.
 *
 * `begin` atomically claims a key. The first request with a key does the
 * work; a retry with the same key and body gets the stored response back;
 * the same key with a different body is rejected, and a retry while the first
 * request is still running gets a 409 instead of running twice.
 */

export type BeginResult =
  | { state: 'started' }
  | { state: 'in_progress' }
  | { state: 'mismatch' }
  | { state: 'completed'; statusCode: number; body: unknown };

export interface IdempotencyStore {
  begin(scope: string, key: string, requestHash: string): Promise<BeginResult>;
  complete(scope: string, key: string, statusCode: number, body: unknown): Promise<void>;
  /** Frees a claimed key when the request failed before doing anything. */
  release(scope: string, key: string): Promise<void>;
}

export function hashRequest(method: string, path: string, body: unknown): string {
  return createHash('sha256')
    .update(`${method} ${path}\n${canonicalJson(body)}`)
    .digest('hex');
}

/** JSON with sorted keys, so property order does not change the hash. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

interface MemoryEntry {
  requestHash: string;
  status: 'in_progress' | 'completed';
  statusCode?: number;
  body?: unknown;
  expiresAt: number;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, MemoryEntry>();

  constructor(
    private readonly ttlMs = 24 * 3600_000,
    private readonly now: () => number = Date.now,
  ) {}

  async begin(scope: string, key: string, requestHash: string): Promise<BeginResult> {
    const id = `${scope}\u0000${key}`;
    const existing = this.entries.get(id);
    if (existing && existing.expiresAt > this.now()) {
      if (existing.requestHash !== requestHash) return { state: 'mismatch' };
      if (existing.status === 'in_progress') return { state: 'in_progress' };
      return { state: 'completed', statusCode: existing.statusCode ?? 200, body: structuredClone(existing.body) };
    }
    this.entries.set(id, { requestHash, status: 'in_progress', expiresAt: this.now() + this.ttlMs });
    return { state: 'started' };
  }

  async complete(scope: string, key: string, statusCode: number, body: unknown): Promise<void> {
    const entry = this.entries.get(`${scope}\u0000${key}`);
    if (entry) Object.assign(entry, { status: 'completed', statusCode, body: structuredClone(body) });
  }

  async release(scope: string, key: string): Promise<void> {
    this.entries.delete(`${scope}\u0000${key}`);
  }
}

export class PostgresIdempotencyStore implements IdempotencyStore {
  constructor(
    private readonly pool: Pool,
    private readonly ttlMs = 24 * 3600_000,
  ) {}

  async begin(scope: string, key: string, requestHash: string): Promise<BeginResult> {
    // Claim the key, or take over an expired row, in one statement. The
    // primary key makes two concurrent claims impossible.
    const claimed = await this.pool.query(
      `INSERT INTO idempotency_keys (scope, key, request_hash, status, expires_at)
       VALUES ($1, $2, $3, 'in_progress', now() + $4 * interval '1 millisecond')
       ON CONFLICT (scope, key) DO UPDATE
         SET request_hash = EXCLUDED.request_hash, status = 'in_progress', response_code = NULL,
             response_body = NULL, created_at = now(), completed_at = NULL, expires_at = EXCLUDED.expires_at
         WHERE idempotency_keys.expires_at <= now()
       RETURNING key`,
      [scope, key, requestHash, this.ttlMs],
    );
    if (claimed.rowCount === 1) return { state: 'started' };

    const { rows } = await this.pool.query(
      'SELECT request_hash, status, response_code, response_body FROM idempotency_keys WHERE scope = $1 AND key = $2',
      [scope, key],
    );
    const row = rows[0];
    // The row vanished between the two statements (released); let the client retry.
    if (!row) return { state: 'in_progress' };
    if (row.request_hash !== requestHash) return { state: 'mismatch' };
    if (row.status === 'in_progress') return { state: 'in_progress' };
    return { state: 'completed', statusCode: Number(row.response_code), body: row.response_body };
  }

  async complete(scope: string, key: string, statusCode: number, body: unknown): Promise<void> {
    await this.pool.query(
      `UPDATE idempotency_keys SET status = 'completed', response_code = $3, response_body = $4, completed_at = now()
       WHERE scope = $1 AND key = $2`,
      [scope, key, statusCode, JSON.stringify(body)],
    );
  }

  async release(scope: string, key: string): Promise<void> {
    await this.pool.query(`DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2 AND status = 'in_progress'`, [
      scope,
      key,
    ]);
  }
}
