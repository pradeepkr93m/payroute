/**
 * End-to-end check against a running instance (CI runs it against
 * `docker compose up`). Uses only the public HTTP API.
 *
 *   npx tsx scripts/smoke.ts [base-url]
 */
import { randomUUID } from 'node:crypto';

const base = process.argv[2] ?? process.env.PAYROUTE_URL ?? 'http://localhost:3000';
const apiKey = process.env.API_KEY;

async function call(method: string, path: string, body?: unknown, idempotencyKey?: string) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

function check(condition: unknown, message: string): void {
  if (!condition) {
    console.error(`FAIL ${message}`);
    process.exit(1);
  }
  console.log(`ok   ${message}`);
}

const card = { number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123' };

const ready = await call('GET', '/ready');
check(ready.status === 200, 'API is ready');

const key = randomUUID();
const created = await call('POST', '/v1/payments', { amount: 4200, currency: 'USD', card }, key);
check(created.status === 201 && created.body.status === 'authorized', `payment authorized via ${created.body?.psp}`);

const replay = await call('POST', '/v1/payments', { amount: 4200, currency: 'USD', card }, key);
check(replay.headers.get('idempotent-replayed') === 'true' && replay.body.id === created.body.id, 'retry with same key replays');

const captured = await call('POST', `/v1/payments/${created.body.id}/capture`, {}, randomUUID());
check(captured.body.status === 'captured', 'payment captured');

const refund = await call('POST', '/v1/refunds', { paymentId: created.body.id, amount: 1200 }, randomUUID());
check(refund.body.status === 'succeeded', 'partial refund succeeded');

const declined = await call(
  'POST',
  '/v1/payments',
  { amount: 1000, currency: 'USD', card: { ...card, number: '4000000000009995' } },
  randomUUID(),
);
check(declined.body.status === 'declined' && declined.body.attempts.length === 1, 'issuer decline is not retried elsewhere');

// Failover: take the simulated Stripe down; a US card should land on the next PSP.
const outage = await call('POST', '/internal/mock/stripe', { mode: 'down' });
if (outage.status === 200) {
  const failover = await call('POST', '/v1/payments', { amount: 900, currency: 'USD', card }, randomUUID());
  check(
    failover.body.status === 'authorized' && failover.body.attempts[0].status === 'failed' && failover.body.psp !== 'stripe',
    `fails over from Stripe to ${failover.body.psp}`,
  );
  await call('POST', '/internal/mock/stripe', { mode: 'normal' });
} else {
  console.log('skip failover check: Stripe is not simulated');
}

const overview = await call('GET', '/internal/overview');
check(Array.isArray(overview.body.psps) && overview.body.psps.length === 3, 'dashboard data available');

const dashboard = await fetch(`${base}/`);
check((await dashboard.text()).includes('<div id="root">'), 'dashboard is served');

console.log('smoke test passed');
