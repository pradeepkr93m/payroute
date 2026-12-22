import { Redis } from 'ioredis';
import pg from 'pg';
import { buildAdapters } from './adapters/registry.js';
import { buildApp } from './api/app.js';
import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { type HealthStore, MemoryHealthStore, RedisHealthStore } from './health/health.js';
import { type IdempotencyStore, MemoryIdempotencyStore, PostgresIdempotencyStore } from './idempotency/idempotency.js';
import { PaymentService } from './orchestrator/payments.js';
import { loadRoutingConfig, Router } from './routing/router.js';
import { MemoryPaymentStore } from './store/memory.js';
import { PostgresPaymentStore } from './store/postgres.js';
import type { PaymentStore } from './store/store.js';

const config = loadConfig();
const adapters = buildAdapters(config);
const healthOptions = { failureThreshold: config.CIRCUIT_FAILURE_THRESHOLD, cooldownMs: config.CIRCUIT_COOLDOWN_MS };

let store: PaymentStore;
let idempotency: IdempotencyStore;
let pool: pg.Pool | null = null;
if (config.DATABASE_URL) {
  pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 });
  await migrate(pool, (msg) => console.log(msg));
  store = new PostgresPaymentStore(pool);
  idempotency = new PostgresIdempotencyStore(pool);
} else {
  console.warn('DATABASE_URL is not set: using in-memory storage (data is lost on restart)');
  store = new MemoryPaymentStore();
  idempotency = new MemoryIdempotencyStore();
}

let redis: Redis | null = null;
let health: HealthStore;
if (config.REDIS_URL) {
  redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
  health = new RedisHealthStore(redis, healthOptions);
} else {
  console.warn('REDIS_URL is not set: PSP health is kept in memory, per process');
  health = new MemoryHealthStore(healthOptions);
}

const router = new Router(loadRoutingConfig(config.ROUTING_RULES_PATH), adapters, health);
const service = new PaymentService({ store, router, adapters, health, maxAttempts: config.MAX_ATTEMPTS });

const app = await buildApp({
  service,
  store,
  idempotency,
  adapters,
  health,
  router,
  apiKey: config.API_KEY,
  dashboardDir: config.DASHBOARD_DIR,
  logLevel: config.LOG_LEVEL,
  ready: async () => {
    if (pool) await pool.query('SELECT 1');
    if (redis) await redis.ping();
    return true;
  },
});

for (const adapter of adapters.values()) app.log.info({ psp: adapter.id, mode: adapter.mode }, 'PSP adapter ready');

const shutdown = async () => {
  await app.close();
  await store.close();
  redis?.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
