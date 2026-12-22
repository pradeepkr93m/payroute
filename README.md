# PayRoute: Smart Payment Orchestration & Routing Engine

**A payment orchestration API in TypeScript: one API over Stripe, Adyen and Checkout.com, with rule-based routing, failover that never double-charges, idempotency keys, and webhook reconciliation.**

```mermaid
flowchart LR
    client([Merchant backend]) -->|"POST /v1/payments<br/>Idempotency-Key"| api

    subgraph payroute [PayRoute API · Fastify]
        api[HTTP layer<br/>validation · auth] --> idem{{Idempotency<br/>check}}
        idem --> orch[Orchestrator<br/>failover policy]
        orch --> router[Router<br/>rules · capabilities · health]
        orch --> adapters
        subgraph adapters [PSP adapters]
            stripe[Stripe]
            adyen[Adyen]
            cko[Checkout.com]
            mock[Simulated PSP]
        end
        wh[Webhook ingestion<br/>signature check · dedupe] --> orch
    end

    idem <--> pg[(PostgreSQL<br/>payments · attempts · refunds<br/>idempotency keys · webhook events)]
    orch <--> pg
    router <--> redis[(Redis<br/>PSP health · circuit breakers)]
    orch --> redis

    stripe & adyen & cko -->|test-mode APIs| psps([PSP sandboxes])
    psps -->|signed webhooks| wh
    dash([React dashboard]) -->|/internal| api
```

![Dashboard: Adyen's circuit is open, so a EUR payment that would go to Adyen is routed to Checkout.com](docs/dashboard.jpg)

## What it does

- **One API** for payments, captures and refunds: `POST /v1/payments`, `POST /v1/payments/:id/capture`, `POST /v1/refunds`. Statuses and error codes are the same whichever PSP handled the payment.
- **Rule-based routing** by currency, amount, card BIN country and card brand, from a JSON file ([config/routing.json](config/routing.json)). PSPs that cannot take the currency, or whose circuit breaker is open, are skipped. Every payment stores the decision and the reason each PSP was skipped.
- **Safe failover.** The next PSP is tried only when the previous one certainly did not process the payment. After a timeout or a 5xx, PayRoute checks the payment's status first (see below).
- **Idempotency keys** stored in Postgres. A retried request returns the first response instead of charging again.
- **Webhooks** for each PSP, with signature checks (Stripe `Stripe-Signature`, Adyen HMAC, Checkout.com `Cko-Signature`), duplicate dropping, and a status machine that ignores late or out-of-order events.
- **A dashboard** with each PSP's success rate, approval rate, latency and circuit state, recent payments with their routing decisions, and switches to simulate PSP outages and timeouts.
- **A simulated PSP**, so everything runs, and every test passes, with no keys.

## Decisions and trade-offs

**Failover only when the first PSP certainly did nothing.** The costly failure in payment orchestration is not a declined payment, it is a customer charged twice. Each adapter sorts a PSP response into one of these:

| Outcome | Example | What PayRoute does |
|---|---|---|
| `authorized`, `requires_action` | approved, 3-D Secure needed | done |
| `declined` | insufficient funds | done; **no failover** |
| `failed`, retryable | connection refused, HTTP 401/429 | the PSP never processed it: try the next PSP |
| `unknown` | read timeout, connection reset, HTTP 5xx | **check the status first** |

An issuer decline is final: sending the same card to another PSP reaches the same issuer, rarely changes the answer, and looks like card testing. A timeout is ambiguous: the PSP may have charged the card and lost the response. So after an `unknown`, the orchestrator runs a status check. If it finds a result, that is the outcome. Only a definite "this payment does not exist" allows failover. If the check cannot tell, the payment stops in status `unknown` (HTTP 202) and the PSP's webhook settles it later.

**The status check is an idempotent replay.** Stripe, Adyen and Checkout.com all take an idempotency key, and PayRoute sends each attempt's id as that key. Replaying the request with the same key either returns the stored result or, if the original never arrived, runs it once. It can never charge twice, but it never answers "not found" either, so with the real adapters a timeout never leads to failover. That is deliberate: a slower failure is better than a double charge. (Stripe's search API could answer "not found", but it is eventually consistent, so a miss would prove nothing.) The simulated PSP supports a definite lookup, which shows the not-found path.

**Late authorizations are voided.** If a PSP that PayRoute moved away from authorizes the payment after all, its webhook arrives for an attempt that is not the payment's outcome. PayRoute voids it (or refunds it, if it was captured), so the customer is not left with two holds.

**Status changes are compare-and-set.** `UPDATE ... WHERE status = ANY(<states allowed to move here>)` enforces the [status machine](src/domain/status.ts) in the database. Two concurrent captures cannot both proceed, and an `authorized` webhook arriving after `captured` changes nothing. Refunds lock the payment row while they reserve their amount, so concurrent refunds cannot exceed the captured amount.

**Idempotency records outcomes, not failures to start.** A key is claimed atomically (`INSERT ... ON CONFLICT`) before any work. A retry while the first request is running gets 409; the same key with a different body gets 422. Validation and wrong-state errors release the key, so the client can fix the request. An unexpected server error is stored, as Stripe does, because PayRoute cannot know how far the request got.

**Circuit breakers count infrastructure failures only.** A PSP that says "insufficient funds" is healthy. Three consecutive timeouts or connection failures open its circuit for 30 seconds; it is then half-open and is tried after the healthy PSPs. If every circuit is open, routing fails open rather than refusing all payments. State lives in Redis, so all API instances agree.

**Test cards only.** The API accepts only published test card numbers and rejects live keys at startup. A production orchestrator would never see a card number; it would take a vault token or network token from a PCI-compliant vault and pass it on. Here each adapter maps a test card to its sandbox's test method: a Stripe test PaymentMethod, Adyen's `test_` card values, a Checkout.com card token.

**What is out of scope:** 3-D Secure redirects (payments stop at `requires_action`), a reconciliation job for payments left `unknown` (webhooks settle them), multiple merchants, and deleting expired idempotency keys. Internal dashboard routes have no authentication and are meant for local use.

**Fastify, raw `fetch`, no PSP SDKs.** Adapters call the PSP APIs directly, so the request mapping, idempotency headers and timeout handling are visible in 250 to 300 lines per PSP, and nothing hides how a timeout is classified.

## Setup

You need Docker. Node.js 22+ is only needed to run tests or the demo scripts outside Docker.

```bash
git clone https://github.com/pradeepkr93m/payroute.git
```

```bash
cd payroute && docker compose up --build
```

Open http://localhost:3000 for the dashboard and press **Send 15 test payments**. Use the **Simulate** menus to take a PSP down or make it time out, and open a payment to see its routing decision.

To use real sandboxes, copy `.env.example` to `.env` and fill in test keys for any PSP. A PSP with keys uses its sandbox; the others stay simulated.

### Try the API

```bash
curl -s http://localhost:3000/v1/payments \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-1001' \
  -d '{"amount": 2500, "currency": "EUR", "card": {"number": "4242424242424242", "expMonth": 12, "expYear": 2030, "cvc": "123"}}'
```

Amounts are in minor units (2500 is €25.00). Send the same request again with the same key and you get the same payment back, with an `Idempotent-Replayed: true` header. Then capture and refund it:

```bash
curl -s -X POST http://localhost:3000/v1/payments/<id>/capture -H 'Idempotency-Key: order-1001-capture'
```

```bash
curl -s http://localhost:3000/v1/refunds -H 'Content-Type: application/json' -H 'Idempotency-Key: order-1001-refund' -d '{"paymentId": "<id>", "amount": 1000}'
```

Test cards: `4242424242424242` (US, approved), `4000008260000000` (GB), `4000002760000016` (DE), `4000000000009995` (insufficient funds), `4000000000000002` (declined), `4000002760003184` (3-D Secure). The full list is in [src/domain/cards.ts](src/domain/cards.ts).

Webhooks go to `POST /webhooks/{stripe|adyen|checkout}`.

### Develop and test

```bash
npm install && npm install --prefix dashboard
```

```bash
npm test
```

```bash
npm run dev
```

`npm run dev` runs the API with in-memory storage when `DATABASE_URL` is not set. For the dashboard with hot reload, run `npm run dev --prefix dashboard` and open http://localhost:5173.

The Postgres tests run when `DATABASE_URL` points at a database (CI provides one):

```bash
DATABASE_URL=postgres://payroute:payroute@localhost:5432/payroute npm test
```

Fill the dashboard with traffic, taking Adyen down halfway:

```bash
npm run demo:traffic -- --count 60 --outage adyen
```

## Project layout

```
src/
  adapters/      one file per PSP, plus the simulated PSP and the adapter contract
  routing/       routing rules and the router
  orchestrator/  payment flow, failover policy, webhook handling
  domain/        status machine, error codes, test cards and BIN lookup
  health/        PSP health and circuit breakers (memory and Redis)
  idempotency/   idempotency keys (memory and Postgres)
  store/         persistence (memory and Postgres)
  api/           HTTP routes and schemas
migrations/      SQL schema
dashboard/       React dashboard (Vite)
test/            Vitest: routing, failover, idempotency, status mapping, webhooks, health, Postgres
scripts/         smoke test (used by CI) and demo traffic
```

## License

MIT
