# Tomato Live: order dispatch and live tracking backend

One deployable Node.js service (Fastify + TypeScript) on **Postgres** and **Redis**. It has these modules:

| Module | What it does |
|---|---|
| `orders` | Order API, idempotent creation, state machine |
| `dispatch` | BullMQ worker: nearest-rider offers, 30 s timeout, re-offer, batching, surge |
| `riders` | Location ingestion into Redis GEO, offline detection, offers |
| `tracking` | Realtime gateway (SSE over Redis pub/sub), live ETA |
| `payments` | Signed, idempotent mock-provider webhook |
| `support` | AI support via Claude tool calls, delay classifier for ops |
| `eval` | Test hook for the automated graders |

Design, data model and trade-offs are in [ARCHITECTURE.md](ARCHITECTURE.md).

- **API docs (OpenAPI):** `GET /docs` (JSON at `/docs/json`)
- **Health:** `GET /health`
- **Tiny tracking viewer:** `GET /` (paste an order id and a customer token)

## Quick start (local)

Requirements: Node 22+, Docker.

```bash
cp .env.example .env
docker compose up -d postgres redis     # Postgres :55432, Redis :56379
npm ci
npm run dev                             # migrates, starts API + worker on $PORT
```

Or run the whole stack in containers with `docker compose up --build`, then open http://localhost:3000/docs.

### Tests

```bash
docker exec -it $(docker compose ps -q postgres) psql -U postgres -c "CREATE DATABASE tomato_test"
npm test
```

There are 39 tests: unit tests plus integration tests against real Postgres and Redis. The integration tests cover:
- the state machine over HTTP
- idempotency under 10 parallel duplicate requests
- forged, tampered, stale and replayed webhooks
- 50 parallel accepts of one offer
- timeout followed by a late accept
- capacity limits
- offline riders
- a 120-order / 40-rider greedy race with an invariant monitor
- SSE events with a shrinking ETA
- grounded AI answers

### Simulator (G2)

```bash
BASE_URL=http://localhost:3000 npm run simulate                        # 100 riders, 200 orders
BASE_URL=... ORDERS=300 ORDER_WINDOW_MS=110000 npm run simulate        # grader-like load
```

In the simulator, riders move, ping every 5 s, and poll for offers. They accept greedily: each accept is fired twice in parallel to provoke races. 10% of offers are ignored to exercise the timeout path. At the end the simulator checks the invariants. Local results on a laptop:

| Run | Result | Double assignments | Max orders per rider | Ready → assigned p50 / p95 |
|---|---|---|---|---|
| 100 riders, 200 orders | PASS, all delivered in 134 s | 0 | 2 | 645 ms / 1.5 s |
| 100 riders, 300 orders over 110 s | PASS, all delivered in 175 s | 0 | 2 | 642 ms / 2.0 s |

## Environment

See [.env.example](.env.example).

| Var | Purpose |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | Postgres / Redis. Redis must use `maxmemory-policy noeviction` (BullMQ). |
| `JWT_SECRET` | HS256 signing key for all tokens |
| `WEBHOOK_SECRET` | **`whsec_aiopen_r2_test`** on the evaluated deployment |
| `ENABLE_EVAL_HOOKS` | `true` enables `POST /api/eval/actors` (404 otherwise) |
| `ADMIN_API_KEY` | Exchanged for an admin JWT at `POST /api/auth/admin-token` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | Optional. Without a key, support answers use the deterministic grounded responder. |
| `PROCESS_ROLE` | `all` (default), `api` or `worker`, to scale API and dispatch separately |
| `OFFER_TTL_SECONDS` (30), `DISPATCH_RADIUS_KM` (5), `DISPATCH_MAX_RADIUS_KM` (15), `RIDER_OFFLINE_SECONDS` (60) | Dispatch tuning |
| `RATE_LIMIT_PER_MINUTE` | Global per-token/IP limit (default 1200). Pings are capped at 120/min/rider and support at 30/min. |

## Test logins

There are no passwords. Tokens are JWTs:

1. **Riders, restaurants and customers:** call the eval hook. It returns ids and tokens:
   ```bash
   curl -X POST $BASE/api/eval/actors -H 'content-type: application/json' \
     -d '{"riders":5,"restaurants":2,"customers":2,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
   ```
   The new riders get a first location ping automatically, so they can be dispatched to straight away.
2. **Admin:** `POST /api/auth/admin-token` with `{"api_key": "<ADMIN_API_KEY>"}`. The eval hook deliberately never hands out admin tokens, because it is enabled on the public deployment.

## API summary

All errors use one shape: `{"error": {"code": "ILLEGAL_TRANSITION", "message": "...", "details": {...}}}`.

| Method & path | Role | Notes |
|---|---|---|
| `POST /api/orders` | customer | `Idempotency-Key` header is required. Body: `{restaurant_id, items:[{name,price,qty}], dropoff:{lat,lng}}`. Items and dropoff are optional. A replay returns `200` with `Idempotent-Replayed: true`; the same key with a different body returns `422`. |
| `GET /api/orders/:id` | owner / restaurant / assigned rider / admin | Order JSON (`id`, `status`, `total`, …) plus `rider_location` and `eta` |
| `POST /api/orders/:id/status` | depends | `{status, reason?}`. Illegal moves return `409 ILLEGAL_TRANSITION`; disallowed roles get `409 FORBIDDEN_TRANSITION`. |
| `GET /api/orders/:id/track` | as GET | **SSE** (see below) |
| `GET /api/orders/:id/events`, `/delay` | as GET | Audit timeline and delay classification |
| `POST /api/riders/:id/location` | rider (self) | `{lat, lng, speed_kmh?, heading?}`, returns `202` |
| `GET /api/riders/:id/offers` | rider (self) | `{"offers":[{"offer_id","order_id","expires_at",...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | rider (self) | `200`, or `409 OFFER_EXPIRED`, `ORDER_NOT_AVAILABLE`, `RIDER_AT_CAPACITY` or `OFFER_NOT_PENDING` |
| `POST /api/riders/:id/offers/:offerId/reject` | rider (self) | Moves the order to the next rider immediately |
| `GET /api/riders/:id/orders` | rider (self) | The rider's active orders |
| `POST /api/payments/webhook` | provider (HMAC) | `X-Signature: t=<unix>,v1=<hex>`. Returns `400` for a bad or stale signature; a replayed event id returns `200 {"duplicate": true}`. |
| `POST /api/support/ask` | customer / admin | `{question, order_id?}` |
| `GET /api/ops/delays`, `GET /api/ops/surge` | admin | Delay reasons across active orders; current surge factor |
| `POST /api/eval/actors` | none (flag-gated) | Test hook |

### State machine

```
PLACED ──(restaurant, requires PAID)──▶ ACCEPTED ──(restaurant)──▶ READY ──(assigned rider)──▶ PICKED_UP ──(assigned rider)──▶ DELIVERED
   │                                       │                         │                             │
   └─ CANCELLED: customer/restaurant/admin └─ restaurant/admin       └─ restaurant/admin           └─ admin only
```

Going to `READY` enqueues a dispatch job. The rider is assigned while the order stays `READY`. Delivery and cancellation free the rider's capacity.

### Live tracking (SSE)

```js
const es = new EventSource(`/api/orders/${id}/track?token=${customerToken}`); // or an Authorization header
es.addEventListener('snapshot', e => ...);       // order, rider position, eta (sent first)
es.addEventListener('status', e => ...);         // {status}
es.addEventListener('rider_assigned', e => ...); // {rider_id}
es.addEventListener('location', e => ...);       // {rider:{lat,lng}, eta:{eta_seconds, eta_at, phase, remaining_km}} on every ping
es.addEventListener('payment', e => ...);
es.addEventListener('dispatch', e => ...);       // offer attempts
```

The server sends a heartbeat every 15 s and closes the stream after `DELIVERED` or `CANCELLED`. It works across replicas because events go through Redis pub/sub.

### Payments

A `payment.succeeded` event marks the order `PAID`. The restaurant can accept only after that.
- `amount` must equal the order total, given either in rupees or in paise.
- Replayed event ids are acknowledged but never re-applied.
- A payment for an already-cancelled order becomes `REFUND_PENDING`.

## Feature status

| ID | Feature | Status |
|---|---|---|
| M1 | JWT roles (customer/restaurant/rider/admin), validation, one error format, OpenAPI `/docs` | Done |
| M2 | State machine with cancellation rules; idempotent creation (concurrency-safe) | Done |
| M3 | Redis GEO pings (no SQL per ping); offline after 60 s (atomic Lua sweep) | Done |
| M4 | Queue-driven dispatch, radius search, 30 s timeout → next rider, no double assignment, capacity enforced | Done |
| M5 | SSE tracking with location and live ETA | Done |
| M6 | HMAC webhook: forged, tampered and stale rejected; idempotent; payment gates acceptance | Done |
| M7 | `/api/support/ask` via tool calls with a grounding guard; delay classifier and `/api/ops/delays` | Done (uses Claude when `ANTHROPIC_API_KEY` is set) |
| G1 | Integration tests for dispatch races | Done |
| G2 | Simulator (200 orders, 100 moving riders) | Done |
| Bonus | Batching 2 orders on one route, surge-aware radius and batching, Redis-backed rate limiting, offer reject | Done |
| Frontend | Minimal SSE viewer at `/` | Minimal |

## Deployment

The service needs Postgres and Redis and must stay up until 31 Jan.

- **Railway (recommended):** create a project with the Postgres and Redis plugins, then deploy this repo using its Dockerfile. Set `DATABASE_URL` and `REDIS_URL` from the plugins, and set `JWT_SECRET`, `ADMIN_API_KEY`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true` and `ANTHROPIC_API_KEY`.
- **Render:** use [`render.yaml`](render.yaml). Render's free Postgres expires after 30 days, so use a paid plan.
- Migrations run automatically on boot, guarded by an advisory lock. To scale, run several `PROCESS_ROLE=api` replicas and one or more `PROCESS_ROLE=worker` instances.

## AI usage log

| Date | Tool | What it did | How it was checked |
|---|---|---|---|
| 2026-12-23 | Claude Code (Claude Opus 5.5) | Generated the scaffold, all `src/` modules, the SQL schema, tests, simulator, Docker/Render/CI files and the first drafts of README.md / ARCHITECTURE.md from the brief | 39/39 tests pass locally and in GitHub Actions; simulator PASS at 200 and 300 orders (0 double assignments) |
| 2026-12-23 | Claude Code | Proposed the concurrency design: row locks in a fixed order, partial unique indexes, capacity CHECK, `expires_at` checked under lock | Race tests in `tests/dispatch.test.ts` and the simulator |
| 2026-12-23 | Claude Code | Debugging found during testing: BullMQ dedup dropped self-enqueued retries (fixed); auth now runs before validation; eval hook no longer returns an admin token | Regression covered by the dispatch and flow tests |

Prompts given to the AI: the full brief, then "continue", "create and push", "do all".

*(Owner: add what you reviewed, changed or decided yourself, with dates.)*

## Project layout

```
src/
  app.ts, server.ts, config.ts, db.ts, redis.ts, errors.ts, migrate.ts
  modules/{auth,orders,riders,dispatch,tracking,payments,support,eval}/
migrations/*.sql
tests/*.test.ts
scripts/simulate.ts
```
