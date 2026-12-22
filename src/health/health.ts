import type { Redis } from 'ioredis';

/**
 * PSP health, kept per PSP:
 *
 * - Rolling counts per one-minute bucket (last 15 minutes) for the dashboard.
 * - A circuit breaker driven by consecutive infrastructure failures. Issuer
 *   declines are not failures: a PSP that says "insufficient funds" is
 *   working fine.
 *
 * The circuit opens after `failureThreshold` failures in a row and stays open
 * for `cooldownMs`. After that it is half-open: traffic is let through, the
 * next success closes it and the next failure opens it again.
 */

export type HealthOutcome = 'success' | 'decline' | 'infra_failure';
export type CircuitState = 'closed' | 'open' | 'half_open';

export interface PspHealth {
  psp: string;
  circuit: CircuitState;
  consecutiveFailures: number;
  window: { success: number; decline: number; infraFailure: number; total: number; avgLatencyMs: number | null };
}

export interface HealthStore {
  record(psp: string, outcome: HealthOutcome, latencyMs: number): Promise<void>;
  get(psp: string): Promise<PspHealth>;
  reset(psp: string): Promise<void>;
}

export interface HealthOptions {
  failureThreshold: number;
  cooldownMs: number;
  now?: () => number;
}

const BUCKET_MS = 60_000;
const WINDOW_BUCKETS = 15;

interface Bucket {
  success: number;
  decline: number;
  infraFailure: number;
  latencyTotal: number;
}

const FIELD: Record<HealthOutcome, keyof Omit<Bucket, 'latencyTotal'>> = {
  success: 'success',
  decline: 'decline',
  infra_failure: 'infraFailure',
};

function circuitState(consecutive: number, threshold: number, openUntil: number, now: number): CircuitState {
  if (consecutive < threshold) return 'closed';
  return now < openUntil ? 'open' : 'half_open';
}

function sumWindow(buckets: Bucket[]): PspHealth['window'] {
  const total = { success: 0, decline: 0, infraFailure: 0, latencyTotal: 0 };
  for (const b of buckets) {
    total.success += b.success;
    total.decline += b.decline;
    total.infraFailure += b.infraFailure;
    total.latencyTotal += b.latencyTotal;
  }
  const count = total.success + total.decline + total.infraFailure;
  return {
    success: total.success,
    decline: total.decline,
    infraFailure: total.infraFailure,
    total: count,
    avgLatencyMs: count ? Math.round(total.latencyTotal / count) : null,
  };
}

export class MemoryHealthStore implements HealthStore {
  private readonly state = new Map<string, { consecutive: number; openUntil: number; buckets: Map<number, Bucket> }>();
  private readonly now: () => number;

  constructor(private readonly options: HealthOptions) {
    this.now = options.now ?? Date.now;
  }

  private entry(psp: string) {
    let entry = this.state.get(psp);
    if (!entry) {
      entry = { consecutive: 0, openUntil: 0, buckets: new Map() };
      this.state.set(psp, entry);
    }
    return entry;
  }

  async record(psp: string, outcome: HealthOutcome, latencyMs: number): Promise<void> {
    const entry = this.entry(psp);
    const now = this.now();
    const key = Math.floor(now / BUCKET_MS);
    const bucket = entry.buckets.get(key) ?? { success: 0, decline: 0, infraFailure: 0, latencyTotal: 0 };
    bucket[FIELD[outcome]] += 1;
    bucket.latencyTotal += latencyMs;
    entry.buckets.set(key, bucket);
    for (const old of entry.buckets.keys()) if (old <= key - WINDOW_BUCKETS) entry.buckets.delete(old);

    if (outcome === 'infra_failure') {
      entry.consecutive += 1;
      // Open on reaching the threshold, and re-open on a failed half-open probe.
      if (entry.consecutive >= this.options.failureThreshold && now >= entry.openUntil) {
        entry.openUntil = now + this.options.cooldownMs;
      }
    } else {
      entry.consecutive = 0;
      entry.openUntil = 0;
    }
  }

  async get(psp: string): Promise<PspHealth> {
    const entry = this.entry(psp);
    const now = this.now();
    const minKey = Math.floor(now / BUCKET_MS) - WINDOW_BUCKETS;
    const buckets = [...entry.buckets.entries()].filter(([k]) => k > minKey).map(([, b]) => b);
    return {
      psp,
      circuit: circuitState(entry.consecutive, this.options.failureThreshold, entry.openUntil, now),
      consecutiveFailures: entry.consecutive,
      window: sumWindow(buckets),
    };
  }

  async reset(psp: string): Promise<void> {
    this.state.delete(psp);
  }
}

/**
 * The same model in Redis, so every API instance sees the same circuit state.
 * Each change is a short MULTI so counters and circuit fields stay consistent.
 */
export class RedisHealthStore implements HealthStore {
  private readonly now: () => number;

  constructor(
    private readonly redis: Redis,
    private readonly options: HealthOptions,
    private readonly prefix = 'payroute:health',
  ) {
    this.now = options.now ?? Date.now;
  }

  private circuitKey(psp: string) {
    return `${this.prefix}:${psp}:circuit`;
  }

  private bucketKey(psp: string, bucket: number) {
    return `${this.prefix}:${psp}:bucket:${bucket}`;
  }

  async record(psp: string, outcome: HealthOutcome, latencyMs: number): Promise<void> {
    const now = this.now();
    const bucket = Math.floor(now / BUCKET_MS);
    const bucketKey = this.bucketKey(psp, bucket);
    const circuitKey = this.circuitKey(psp);
    const tx = this.redis
      .multi()
      .hincrby(bucketKey, FIELD[outcome], 1)
      .hincrby(bucketKey, 'latencyTotal', Math.round(latencyMs))
      .pexpire(bucketKey, (WINDOW_BUCKETS + 1) * BUCKET_MS);
    if (outcome !== 'infra_failure') {
      await tx.hset(circuitKey, { consecutive: 0, openUntil: 0 }).exec();
      return;
    }
    const results = await tx.hincrby(circuitKey, 'consecutive', 1).hget(circuitKey, 'openUntil').exec();
    const consecutive = Number(results?.[3]?.[1] ?? 0);
    const openUntil = Number(results?.[4]?.[1] ?? 0);
    if (consecutive >= this.options.failureThreshold && now >= openUntil) {
      await this.redis.hset(circuitKey, 'openUntil', now + this.options.cooldownMs);
    }
  }

  async get(psp: string): Promise<PspHealth> {
    const now = this.now();
    const current = Math.floor(now / BUCKET_MS);
    const pipeline = this.redis.pipeline().hgetall(this.circuitKey(psp));
    for (let i = 0; i < WINDOW_BUCKETS; i++) pipeline.hgetall(this.bucketKey(psp, current - i));
    const results = (await pipeline.exec()) ?? [];
    const circuit = (results[0]?.[1] ?? {}) as Record<string, string>;
    const buckets = results.slice(1).map(([, value]) => {
      const raw = (value ?? {}) as Record<string, string>;
      return {
        success: Number(raw.success ?? 0),
        decline: Number(raw.decline ?? 0),
        infraFailure: Number(raw.infraFailure ?? 0),
        latencyTotal: Number(raw.latencyTotal ?? 0),
      };
    });
    const consecutive = Number(circuit.consecutive ?? 0);
    return {
      psp,
      circuit: circuitState(consecutive, this.options.failureThreshold, Number(circuit.openUntil ?? 0), now),
      consecutiveFailures: consecutive,
      window: sumWindow(buckets),
    };
  }

  async reset(psp: string): Promise<void> {
    const keys = await this.redis.keys(`${this.prefix}:${psp}:*`);
    if (keys.length) await this.redis.del(...keys);
  }
}
