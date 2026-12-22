import { z } from 'zod';

const optional = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: optional,
  REDIS_URL: optional,
  API_KEY: optional,
  ROUTING_RULES_PATH: z.string().default('config/routing.json'),
  DASHBOARD_DIR: z.string().default('dashboard/dist'),
  PSP_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
  CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(3),
  CIRCUIT_COOLDOWN_MS: z.coerce.number().int().min(1000).default(30_000),
  MOCK_WEBHOOK_SECRET: z.string().default('mock_whsec_local_only'),
  MOCK_LATENCY_MS: z.coerce.number().int().min(0).default(120),
  STRIPE_SECRET_KEY: optional,
  STRIPE_WEBHOOK_SECRET: optional,
  ADYEN_API_KEY: optional,
  ADYEN_MERCHANT_ACCOUNT: optional,
  ADYEN_HMAC_KEY: optional,
  ADYEN_BASE_URL: optional,
  CHECKOUT_SECRET_KEY: optional,
  CHECKOUT_PUBLIC_KEY: optional,
  CHECKOUT_PROCESSING_CHANNEL_ID: optional,
  CHECKOUT_WEBHOOK_SECRET: optional,
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return schema.parse(env);
}
