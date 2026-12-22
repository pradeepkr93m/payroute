import RedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { type HealthOptions, type HealthStore, MemoryHealthStore, RedisHealthStore } from '../src/health/health.js';

const implementations: Array<[string, (o: HealthOptions) => HealthStore]> = [
  ['memory', (o) => new MemoryHealthStore(o)],
  ['redis', (o) => new RedisHealthStore(new RedisMock() as unknown as Redis, o, `test:${Math.random()}`)],
];

describe.each(implementations)('%s health store', (_name, make) => {
  const setup = () => {
    const clock = { now: 1_000_000 };
    const store = make({ failureThreshold: 3, cooldownMs: 30_000, now: () => clock.now });
    return { clock, store };
  };

  it('starts closed with an empty window', async () => {
    const { store } = setup();
    expect(await store.get('stripe')).toMatchObject({ circuit: 'closed', window: { total: 0, avgLatencyMs: null } });
  });

  it('opens after consecutive infrastructure failures', async () => {
    const { store } = setup();
    await store.record('stripe', 'infra_failure', 100);
    await store.record('stripe', 'infra_failure', 100);
    expect((await store.get('stripe')).circuit).toBe('closed');
    await store.record('stripe', 'infra_failure', 100);
    expect(await store.get('stripe')).toMatchObject({ circuit: 'open', consecutiveFailures: 3 });
  });

  it('a success resets the failure streak', async () => {
    const { store } = setup();
    await store.record('stripe', 'infra_failure', 100);
    await store.record('stripe', 'infra_failure', 100);
    await store.record('stripe', 'success', 100);
    await store.record('stripe', 'infra_failure', 100);
    expect((await store.get('stripe')).circuit).toBe('closed');
  });

  it('declines do not open the circuit', async () => {
    const { store } = setup();
    for (let i = 0; i < 5; i++) await store.record('stripe', 'decline', 100);
    expect((await store.get('stripe')).circuit).toBe('closed');
  });

  it('goes half-open after the cooldown, then closes on success', async () => {
    const { store, clock } = setup();
    for (let i = 0; i < 3; i++) await store.record('stripe', 'infra_failure', 100);
    clock.now += 30_001;
    expect((await store.get('stripe')).circuit).toBe('half_open');
    await store.record('stripe', 'success', 100);
    expect((await store.get('stripe')).circuit).toBe('closed');
  });

  it('re-opens when the half-open probe fails', async () => {
    const { store, clock } = setup();
    for (let i = 0; i < 3; i++) await store.record('stripe', 'infra_failure', 100);
    clock.now += 30_001;
    await store.record('stripe', 'infra_failure', 100);
    expect((await store.get('stripe')).circuit).toBe('open');
  });

  it('keeps per-PSP rolling counts and latency', async () => {
    const { store } = setup();
    await store.record('adyen', 'success', 100);
    await store.record('adyen', 'decline', 300);
    await store.record('adyen', 'infra_failure', 200);
    expect((await store.get('adyen')).window).toEqual({ success: 1, decline: 1, infraFailure: 1, total: 3, avgLatencyMs: 200 });
    expect((await store.get('stripe')).window.total).toBe(0);
  });

  it('drops counts older than the window', async () => {
    const { store, clock } = setup();
    await store.record('adyen', 'success', 100);
    clock.now += 16 * 60_000;
    expect((await store.get('adyen')).window.total).toBe(0);
  });
});
