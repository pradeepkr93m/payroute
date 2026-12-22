/**
 * Sends a stream of test payments through the public API, to fill the
 * dashboard. Pass --outage to take a simulated PSP down halfway through.
 *
 *   npm run demo:traffic -- [--count 60] [--outage adyen] [--url http://localhost:3000]
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { TEST_CARDS } from '../src/domain/cards.js';

const { values } = parseArgs({
  options: {
    count: { type: 'string', default: '60' },
    outage: { type: 'string' },
    url: { type: 'string', default: process.env.PAYROUTE_URL ?? 'http://localhost:3000' },
  },
});

const count = Number(values.count);
const base = values.url;
const pick = <T>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)]!;
const cards = [...TEST_CARDS.filter((c) => c.scenario === 'success'), ...TEST_CARDS.filter((c) => c.scenario === 'success'), ...TEST_CARDS];
const tally: Record<string, number> = {};

for (let i = 0; i < count; i++) {
  if (values.outage && i === Math.floor(count / 2)) {
    await fetch(`${base}/internal/mock/${values.outage}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'down' }),
    });
    console.log(`-- ${values.outage} is now down --`);
  }
  const card = pick(cards);
  const currency = pick(['USD', 'USD', 'GBP', 'EUR', 'EUR', 'JPY']);
  const res = await fetch(`${base}/v1/payments`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      ...(process.env.API_KEY ? { authorization: `Bearer ${process.env.API_KEY}` } : {}),
    },
    body: JSON.stringify({
      amount: currency === 'JPY' ? 3000 : 500 + Math.floor(Math.random() * 120_000),
      currency,
      captureMethod: pick(['automatic', 'manual']),
      card: { number: card.number, expMonth: 12, expYear: 2030, cvc: card.brand === 'amex' ? '1234' : '123' },
    }),
  });
  const payment = (await res.json()) as {
    status: string;
    routing?: { rule: string };
    attempts?: Array<{ psp: string; status: string }>;
  };
  const path = payment.attempts?.map((a) => `${a.psp}:${a.status}`).join(' -> ');
  tally[payment.status] = (tally[payment.status] ?? 0) + 1;
  console.log(`${payment.status.padEnd(16)} ${currency} ${card.country} ${payment.routing?.rule ?? ''} | ${path}`);
}

if (values.outage) {
  await fetch(`${base}/internal/mock/${values.outage}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'normal' }),
  });
}
console.log(tally);
