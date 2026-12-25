# Tomato Live

Order dispatch and live delivery tracking for the India AI Open Contest.

[Live API](https://tomato-live-dispatch-gray.vercel.app) · [Interactive docs](https://tomato-live-dispatch-gray.vercel.app/docs) · [OpenAPI 3.1](https://tomato-live-dispatch-gray.vercel.app/openapi.json) · [Health](https://tomato-live-dispatch-gray.vercel.app/health)

Node.js 24, Hono, PostgreSQL 17 with PostGIS, Vercel Queues and server-sent events. The Vercel functions and Neon database run in Singapore. All examples use synthetic actors and mock payments.

## Try a delivery

The fastest way to exercise the hosted API is to run the smoke client from a checkout. It provisions two riders, pays for an order, checks replay protection, waits for an offer, accepts it, verifies a moving ETA and completes delivery.

```sh
npm ci
BASE_URL=https://tomato-live-dispatch-gray.vercel.app \
WEBHOOK_SECRET=whsec_aiopen_r2_test TEST_TIMEOUT=true npm run smoke
```

With `TEST_TIMEOUT=true` the client deliberately lets the first offer expire. It checks for a 409 on late acceptance, then takes the next rider's offer. Omit this variable for the fast path. On PowerShell, set variables individually with `$env:NAME="value"` before running the npm command.

### HTTP walkthrough

Use `Content-Type: application/json`. All protected requests take `Authorization: Bearer <token>`. IDs are UUIDs. Each evaluation call creates an independent market so old runs cannot intercept the next run's offers.

1. Call `POST /api/eval/actors` without a token.

```json
{
  "riders": 2, "restaurants": 1, "customers": 1,
  "near": { "lat": 12.9716, "lng": 77.5946 },
  "rider_capacity": 2
}
```

The arrays `riders`, `restaurants` and `customers` contain `id` and `token`. Riders also have `capacity`. Their first position is `near`. Send new pings every five seconds. Tokens last 24 hours.

2. As the customer, call `POST /api/orders` with `Idempotency-Key: breakfast-01`.

```json
{
  "restaurant_id": "<restaurant UUID>",
  "items": [{ "name": "Masala dosa", "quantity": 2, "unit_price": 80 }],
  "delivery_location": { "lat": 12.985, "lng": 77.61 }
}
```

The response includes `id`, `total` (160), `status` (PLACED), `paid` and `rider_id`. Supply priced items or a positive `total`, with up to two decimal places. If both are present they must match. The restaurant's registered point is the pickup. The customer's registered point is the default destination. Identical retries return the existing order (200). A changed request with the same customer and key returns 409.

3. Send `POST /api/payments/webhook` with the exact raw JSON used to calculate `X-Signature`. This example runs in Node 24 with `BASE_URL`, `ORDER_ID` and `WEBHOOK_SECRET` set.

```js
import { createHmac, randomUUID } from 'node:crypto';
const t = Math.floor(Date.now() / 1000);
const body = JSON.stringify({
  id: randomUUID(), type: 'payment.succeeded',
  data: { order_id: process.env.ORDER_ID, amount: 160 }
});
const mac = createHmac('sha256', process.env.WEBHOOK_SECRET)
  .update(t + '.' + body).digest('hex');
const response = await fetch(process.env.BASE_URL + '/api/payments/webhook', {
  method: 'POST', body, headers: {
    'Content-Type': 'application/json', 'X-Signature': 't=' + t + ',v1=' + mac
  }
});
console.log(response.status, await response.json());
```

Amount uses the same units as the order total. The server compares the MAC in constant time and accepts at most 300 seconds of clock skew. Unique constraints on both event ID and order ID reject replays with 409. A successful payment sets `paid=true`. The restaurant still controls acceptance.

4. Use `POST /api/orders/{id}/status` with `{"status":"ACCEPTED"}`, then `{"status":"READY"}`. Follow these rules.

| Transition | Authorized actor |
| --- | --- |
| PLACED → ACCEPTED | Owning restaurant after payment |
| ACCEPTED → READY | Owning restaurant |
| READY → PICKED_UP | Assigned rider after accepting a live offer |
| PICKED_UP → DELIVERED | Assigned rider |
| PLACED or ACCEPTED → CANCELLED | Customer or restaurant |
| READY → CANCELLED | Restaurant |

Admins can perform the same transitions. Payment, assignment and state checks still apply. DELIVERED and CANCELLED are terminal. Cancellation releases reservations and revokes offers. The mock provider has no refund workflow.

5. Use the rider token for the following routes.

| Method and path | Purpose |
| --- | --- |
| `POST /api/riders/{id}/location` | Send `{"lat":12.973,"lng":77.60}` |
| `GET /api/riders/{id}/offers` | Read `offers[]` with `offer_id`, `order_id` and `expires_at` |
| `POST /api/riders/{id}/offers/{offerId}/accept` | Reserve the delivery permanently until completion or cancellation. No body required |
| `GET /api/riders/{id}/route` | Read grouped pickup stops and ordered drop-offs |

6. As the customer, fetch `GET /api/orders/{id}` for a snapshot or open an SSE stream.

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  "$BASE_URL/api/orders/$ORDER_ID/track"
```

The first event is `snapshot`. Later `status` and `location` events carry `order_id`, `status`, `paid`, `rider_id`, `location`, `online`, `last_seen_at`, `eta_seconds` and ISO timestamp `eta`. The stream uses a one-second database refresh and 15-second heartbeats. A single refresh may include multiple committed transitions in `changes`. Reconnect with the numeric `Last-Event-ID` to recover missed state changes. Positions are latest-value only. The stream closes on a terminal state or after 260 seconds. Use a bearer-capable SSE client or fetch streaming.

ETA uses the distance to pickup plus the delivery leg until pickup, then the remaining rider-to-customer distance. The estimate assumes 20 km/h, a 1.25 road multiplier and 90 seconds per handoff. It excludes traffic and other stops. Before assignment or while offline the ETA is null. Location sharing ends at delivery or cancellation.

7. Ask `POST /api/support/ask` with `{"order_id":"<UUID>","question":"Why is it late?"}` or `"Where is my order?"`. The customer must own the order. Admins can investigate across markets. A small local multinomial naive Bayes intent classifier selects a plan. The tools `get_order` and `dispatch_history` query authorized database records. The response includes `tool_calls`, `answer`, `status` and an operational `delay_reason` such as `OFFER_TIMEOUT`, `PREPARATION` or `RIDER_OFFLINE`. The answer reports observable blockers and does not infer traffic, driver intent or a missed promise. No external LLM key is needed.

Errors use `{"error":{"code":"INVALID_TRANSITION","message":"…"}}` with optional validation details. Invalid inputs return 400, authentication failures 401, denied roles or ownership 403, missing resources 404, state conflicts 409, oversized bodies 413 and throttling 429.

## Dispatch and failure handling

```mermaid
flowchart LR
  A[Order API] -->|READY in one transaction| B[(Orders + dispatch_jobs)]
  A -->|wake after commit| Q[Vercel Queues]
  Q --> W[Private dispatch worker]
  W -->|lock order and free slot| B
  W -->|delayed expiry or retry| Q
  R[Rider] -->|ping / accept| A
  B -->|latest position and event log| S[SSE gateway]
  S --> C[Customer]
```

* **No double assignment.** READY inserts one durable job in the same transaction as the state change. The API publishes a wake-up only. [The worker](api/dispatch.js) calls [dispatch_one](db/002_dispatch.sql) in a separate invocation. Duplicate deliveries serialize on the order row. A partial unique index permits one open or accepted offer per order.
* **No excess capacity.** Each rider gets exactly one row per slot. A nearest-neighbor query uses `FOR UPDATE OF s SKIP LOCKED`. The worker fills one free slot and inserts the offer atomically. One order can occupy only one slot. Acceptance keeps its existing slot. Delivery, expiry and cancellation release it.
* **Late acceptance.** Acceptance and expiry lock the same order first. Acceptance tests database wall time after acquiring the lock, validates the rider's freshness and requires the original reservation. At 30 seconds the old offer becomes unusable even if the timer is late. The next attempt skips that rider for 90 seconds.
* **Location scaling.** The ping path upserts a single row keyed by rider ID, independent of order history. PostGIS GiST, `ST_DWithin` and the `<->` operator filter and rank candidates. Pings older than or equal to 60 seconds are excluded without a cleanup sweep. A 5 km radius widens to 10 km after 45 seconds or at ten waiting orders.
* **Retries.** The broker delivers immediate and delayed signals. The database is authoritative for the due time. Failed publishes retry after the HTTP response. New supply can wake waiting jobs and recover missed signals. Empty markets back off, then stop scheduling repeated messages until activity resumes. The standalone worker polls the same durable queue.
* **Batching and throttling.** A rider can accept multiple orders up to capacity. The route groups pickups at the same restaurant and sorts its drop-offs by distance from pickup. This is a simple heuristic. Shared Postgres minute counters limit actor creation per IP and support requests per actor to 60 each.

## Run locally

Use Node.js 24 and a database with the PostGIS extension available. For example, start a disposable database with Docker.

```sh
docker run --name tomato-postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=tomato \
  -p 127.0.0.1:5432:5432 -d postgis/postgis:17-3.5
cp .env.example .env
npm ci
npm run migrate
npm start
```

Replace `JWT_SECRET` in `.env` with random bytes before starting. Generate a value with `node -p "require('crypto').randomBytes(48).toString('hex')"`. Start `npm run worker` in a second terminal, then open [local docs](http://localhost:3000/docs). The migration runner uses an advisory lock, transaction and checksums.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Pooled PostgreSQL URL for API and workers |
| `DIRECT_URL` | Direct URL for the migration runner, defaults to DATABASE_URL |
| `JWT_SECRET` | Private signing secret of at least 32 characters |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` on the contest deployment |
| `ENABLE_EVAL` | `true` enables the public synthetic-actor fixture |
| `INTEGRATION_TESTS` | Set to `true` only on a test database |
| `BASE_URL` | Client target, defaults to http://localhost:3000 |
| `PORT` | Local HTTP port, defaults to 3000 |

`npm run admin` prints a short-lived administrator JWT locally. Use it with `POST /api/admin/actors` to provision actors in the admin's market using the same body as the eval hook. Keep the token private. For real orders disable evaluation, replace the public test webhook secret and integrate a trusted menu price source and identity provider.

## Tests and simulator

### Hosted run on 25 December 2026

The simulator sent a burst of 300 orders and 500 location pings from 100 riders to the public Vercel alias. Each rider had two slots. All 300 orders reached DELIVERED in 25 seconds of client runtime, including the final heartbeat wait. The client measured 7.5 seconds at p95 from submitting READY through observing acceptance, including offer polling and simulated pickup scheduling. This measures a synthetic burst with accelerated deliveries. It does not establish a sustained daily throughput guarantee.

| Database check | Result |
| --- | ---: |
| Orders without exactly one accepted offer | 0 |
| Maximum simultaneous assignments for a rider | 2 |
| Capacity violations | 0 |
| Remaining reservations or dispatch jobs | 0 |

The separate expiry smoke check observed a first offer in 1.24 seconds, rejected the original rider after timeout and observed the second offer after 33 seconds. The stream reported a decreasing ETA and closed with DELIVERED.

### Reproduce locally

```sh
npm test
INTEGRATION_TESTS=true npm test
npm run smoke
npm run simulate
ORDERS=300 RIDERS=100 npm run simulate
```

Integration tests use a migrated test database with `ENABLE_EVAL=true`. They invoke the API and dispatch functions directly and need no running server. The smoke client and simulator require the server and worker, or a deployed `BASE_URL`. The default simulator uses 200 orders, 100 moving riders and two slots per rider. It submits signed payments, posts pings, accepts offers, completes deliveries and checks each final customer snapshot. `CONCURRENCY` controls parallel client requests per stage and defaults to 20.

## Vercel deployment

Create a dedicated PostgreSQL database, apply `npm run migrate` using the direct URL, and import this repo as a Vercel project with the Other preset. Set the production environment variables `DATABASE_URL`, `JWT_SECRET`, `WEBHOOK_SECRET` and `ENABLE_EVAL`. [vercel.json](vercel.json) declares the private queue trigger, function limits and API rewrites. The production API automatically uses the managed queue. The standalone process is for local development or an independent worker host. Use `npm run smoke` against the public alias after deploying.
