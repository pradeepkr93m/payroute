import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ZodError, type ZodType } from 'zod';
import { MockPspAdapter } from '../adapters/mock.js';
import { type PspAdapter, WebhookSignatureError } from '../adapters/types.js';
import { TEST_CARDS } from '../domain/cards.js';
import { ApiError } from '../domain/errors.js';
import type { HealthStore } from '../health/health.js';
import { hashRequest, type IdempotencyStore } from '../idempotency/idempotency.js';
import type { PaymentService } from '../orchestrator/payments.js';
import type { Router } from '../routing/router.js';
import type { PaymentStore } from '../store/store.js';
import { captureSchema, createPaymentSchema, createRefundSchema, mockBehaviorSchema } from './schemas.js';
import { paymentJson, refundJson } from './serialize.js';

export interface AppDeps {
  service: PaymentService;
  store: PaymentStore;
  idempotency: IdempotencyStore;
  adapters: ReadonlyMap<string, PspAdapter>;
  health: HealthStore;
  router: Router;
  apiKey?: string;
  dashboardDir?: string;
  logLevel?: string;
  /** Liveness of backing services, for /ready. */
  ready?: () => Promise<boolean>;
  now?: () => number;
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

function parse<T>(schema: ZodType<T>, value: unknown): T {
  return schema.parse(value ?? {});
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.logLevel === 'silent' ? false : { level: deps.logLevel ?? 'info' },
    // Webhooks from PSPs can be large; card data never reaches the logs.
    bodyLimit: 1024 * 1024,
  });

  // Keep the raw body: webhook signatures are computed over the exact bytes.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const text = body as string;
    req.rawBody = text;
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new ApiError(400, 'invalid_json', 'Request body is not valid JSON'), undefined);
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: 'validation_error',
          message: 'The request is invalid',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.code(status).send({ error: { code: 'bad_request', message: (err as Error).message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'internal_error', message: 'Internal error' } });
  });

  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/ready', async (_req, reply) => {
    const ok = deps.ready ? await deps.ready().catch(() => false) : true;
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ready' : 'unavailable' });
  });

  await app.register(async (v1) => {
    v1.addHook('onRequest', async (req) => {
      if (!deps.apiKey) return;
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${deps.apiKey}`) throw new ApiError(401, 'unauthorized', 'Missing or invalid API key');
    });
    registerPaymentRoutes(v1, deps);
  }, { prefix: '/v1' });

  registerWebhookRoutes(app, deps);
  registerInternalRoutes(app, deps);

  const dashboardDir = deps.dashboardDir ? resolve(deps.dashboardDir) : null;
  if (dashboardDir && existsSync(dashboardDir)) {
    await app.register(fastifyStatic, { root: dashboardDir, prefix: '/' });
  } else {
    app.get('/', async () => ({ name: 'payroute', dashboard: 'not built; run npm run build:dashboard' }));
  }

  return app;
}

/**
 * Runs a mutating request under the client's Idempotency-Key.
 *
 * Only outcomes are stored: a success, or a PSP's refusal. Errors where
 * nothing happened (validation, wrong state) release the key so the client
 * can fix the request and retry with it. An unexpected error is stored too,
 * because we cannot tell how far the request got, and re-running a payment
 * blind could charge the customer twice.
 */
async function idempotent(
  deps: AppDeps,
  req: FastifyRequest,
  reply: FastifyReply,
  run: (key: string) => Promise<{ statusCode: number; body: unknown }>,
) {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 8 || key.length > 255) {
    throw new ApiError(400, 'idempotency_key_required', 'Send an Idempotency-Key header (8 to 255 characters)');
  }
  const scope = deps.apiKey ? `key:${hashRequest('', '', deps.apiKey).slice(0, 16)}` : 'default';
  const requestHash = hashRequest(req.method, req.url.split('?')[0] ?? '', req.body);
  const begun = await deps.idempotency.begin(scope, key, requestHash);

  switch (begun.state) {
    case 'completed':
      return reply.code(begun.statusCode).header('idempotent-replayed', 'true').send(begun.body);
    case 'mismatch':
      throw new ApiError(422, 'idempotency_key_reused', 'This Idempotency-Key was used with a different request');
    case 'in_progress':
      throw new ApiError(409, 'idempotency_request_in_progress', 'A request with this Idempotency-Key is still running');
  }

  let result: { statusCode: number; body: unknown };
  try {
    result = await run(key);
  } catch (err) {
    if (err instanceof ApiError && err.statusCode < 500 && err.statusCode !== 402) {
      await deps.idempotency.release(scope, key);
      throw err;
    }
    const statusCode = err instanceof ApiError ? err.statusCode : 500;
    const body =
      err instanceof ApiError
        ? { error: { code: err.code, message: err.message } }
        : { error: { code: 'internal_error', message: 'Internal error; check the payment before retrying with a new key' } };
    await deps.idempotency.complete(scope, key, statusCode, body);
    if (!(err instanceof ApiError)) req.log.error({ err }, 'unhandled error under idempotency key');
    return reply.code(statusCode).send(body);
  }
  await deps.idempotency.complete(scope, key, result.statusCode, result.body);
  return reply.code(result.statusCode).send(result.body);
}

function registerPaymentRoutes(app: FastifyInstance, deps: AppDeps) {
  app.post('/payments', async (req, reply) => {
    const input = parse(createPaymentSchema, req.body);
    return idempotent(deps, req, reply, async () => {
      const payment = await deps.service.createPayment(input);
      // 202 when the outcome is not known yet; the resource exists either way.
      return { statusCode: payment.status === 'unknown' ? 202 : 201, body: paymentJson(payment) };
    });
  });

  app.get<{ Params: { id: string } }>('/payments/:id', async (req) => {
    const payment = await deps.service.getPaymentView(req.params.id);
    if (!payment) throw new ApiError(404, 'payment_not_found', `No payment ${req.params.id}`);
    return paymentJson(payment);
  });

  app.post<{ Params: { id: string } }>('/payments/:id/capture', async (req, reply) => {
    const input = parse(captureSchema, req.body);
    return idempotent(deps, req, reply, async (key) => {
      const payment = await deps.service.capture(req.params.id, input.amount, `cap_${key}`);
      return { statusCode: payment.status === 'captured' ? 200 : 202, body: paymentJson(payment) };
    });
  });

  app.post('/refunds', async (req, reply) => {
    const input = parse(createRefundSchema, req.body);
    return idempotent(deps, req, reply, async () => {
      const refund = await deps.service.refund(input);
      return { statusCode: refund.status === 'pending' ? 202 : 201, body: refundJson(refund) };
    });
  });

  app.get<{ Params: { id: string } }>('/refunds/:id', async (req) => {
    const refund = await deps.store.getRefund(req.params.id);
    if (!refund) throw new ApiError(404, 'refund_not_found', `No refund ${req.params.id}`);
    return refundJson(refund);
  });
}

function registerWebhookRoutes(app: FastifyInstance, deps: AppDeps) {
  app.post<{ Params: { psp: string } }>('/webhooks/:psp', async (req, reply) => {
    const { psp } = req.params;
    const adapter = deps.adapters.get(psp);
    if (!adapter) throw new ApiError(404, 'unknown_psp', `No PSP ${psp}`);
    if (!req.rawBody) throw new ApiError(400, 'empty_body', 'Webhook body is empty');

    let parsed;
    try {
      parsed = adapter.parseWebhook(req.rawBody, req.headers);
    } catch (err) {
      if (err instanceof WebhookSignatureError) {
        req.log.warn({ psp, reason: err.message }, 'rejected webhook');
        throw new ApiError(401, 'invalid_signature', 'Webhook signature verification failed');
      }
      throw new ApiError(400, 'invalid_webhook', 'Webhook body could not be parsed');
    }

    const results: Array<{ eventId: string; type: string; result: string }> = [];
    for (const event of parsed.events) {
      const fresh = await deps.store.recordWebhookEvent(psp, event.eventId, event.type, event);
      if (!fresh) {
        results.push({ eventId: event.eventId, type: event.type, result: 'duplicate' });
        continue;
      }
      try {
        const result = await deps.service.applyWebhookEvent(psp, event);
        results.push({ eventId: event.eventId, type: event.type, result });
      } catch (err) {
        // Forget the event so the PSP's retry is processed, then ask for one.
        await deps.store.forgetWebhookEvent(psp, event.eventId);
        throw err;
      }
    }
    req.log.info({ psp, results }, 'webhook processed');
    if (parsed.ack) return reply.type('text/plain').send(parsed.ack);
    return { received: true, results };
  });
}

function registerInternalRoutes(app: FastifyInstance, deps: AppDeps) {
  // Read-only data for the dashboard, plus the simulator controls. Meant for
  // local use: put it behind your own auth before exposing it anywhere.
  app.get('/internal/overview', async () => {
    const since = new Date((deps.now ?? Date.now)() - 24 * 3600_000);
    const stats = await deps.store.attemptStats(since);
    const psps = await Promise.all(
      [...deps.adapters.values()].map(async (adapter) => {
        const rows = stats.filter((s) => s.psp === adapter.id);
        const count = (status: string) => rows.find((r) => r.status === status)?.count ?? 0;
        const attempts = rows.reduce((sum, r) => sum + r.count, 0);
        const timed = rows.filter((r) => r.avgLatencyMs !== null);
        const avgLatencyMs = timed.length
          ? Math.round(timed.reduce((sum, r) => sum + r.avgLatencyMs! * r.count, 0) / timed.reduce((s, r) => s + r.count, 0))
          : null;
        const authorized = count('authorized') + count('voided');
        const declined = count('declined');
        return {
          id: adapter.id,
          displayName: adapter.displayName,
          mode: adapter.mode,
          behavior: adapter instanceof MockPspAdapter ? adapter.behavior : null,
          health: await deps.health.get(adapter.id),
          last24h: {
            attempts,
            authorized,
            declined,
            failed: count('failed'),
            unknown: count('unknown'),
            requiresAction: count('requires_action'),
            // Share of attempts the PSP processed (authorized or declined).
            successRate: attempts ? (authorized + declined + count('requires_action')) / attempts : null,
            // Share of processed attempts the issuer approved.
            approvalRate: authorized + declined ? authorized / (authorized + declined) : null,
            avgLatencyMs,
          },
        };
      }),
    );
    return { psps, routing: deps.router.rules, testCards: TEST_CARDS.map(({ number, brand, country, scenario }) => ({ number, brand, country, scenario })) };
  });

  app.get<{ Querystring: { limit?: string } }>('/internal/payments', async (req) => {
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 200);
    const payments = await deps.store.listPayments(limit);
    const views = await Promise.all(payments.map((p) => deps.service.getPaymentView(p.id)));
    return { data: views.filter((v) => v !== null).map(paymentJson) };
  });

  // Sends a batch of random test payments through the real orchestrator.
  app.post<{ Body: { count?: number } }>('/internal/demo', async (req) => {
    const count = Math.min(Math.max(Number(req.body?.count ?? 10) || 10, 1), 50);
    const currencies = ['USD', 'USD', 'GBP', 'EUR', 'EUR', 'JPY'];
    const pick = <T,>(items: readonly T[]) => items[Math.floor(Math.random() * items.length)]!;
    // Mostly cards that succeed, with some declines, like real traffic.
    const cards = [...TEST_CARDS.filter((c) => c.scenario === 'success'), ...TEST_CARDS];
    const created: string[] = [];
    for (let i = 0; i < count; i++) {
      const card = pick(cards);
      const currency = pick(currencies);
      const payment = await deps.service.createPayment({
        amount: currency === 'JPY' ? 500 + Math.floor(Math.random() * 20_000) : 100 + Math.floor(Math.random() * 150_000),
        currency,
        captureMethod: Math.random() < 0.5 ? 'automatic' : 'manual',
        card: { number: card.number, expMonth: 12, expYear: 2030, cvc: card.brand === 'amex' ? '1234' : '123' },
        description: 'dashboard demo',
      });
      created.push(payment.id);
    }
    return { created };
  });

  app.post<{ Params: { psp: string } }>('/internal/mock/:psp', async (req) => {
    const adapter = deps.adapters.get(req.params.psp);
    if (!(adapter instanceof MockPspAdapter)) {
      throw new ApiError(404, 'not_simulated', `${req.params.psp} is not a simulated PSP`);
    }
    adapter.setBehavior(parse(mockBehaviorSchema, req.body));
    if (adapter.behavior.mode === 'normal') await deps.health.reset(adapter.id);
    return { id: adapter.id, behavior: adapter.behavior };
  });
}
