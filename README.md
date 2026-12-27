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

**Live:** https://tomato-live-peach.vercel.app (docs at [/docs](https://tomato-live-peach.vercel.app/docs)). It runs on Vercel Functions in `iad1`, with Neon Postgres and Redis Cloud in us-east-1, and Vercel Queues for dispatch.

- **API docs (OpenAPI):** `GET /docs` (JSON at `/docs/json`)
- **Health:** `GET /health`
- **Tiny tracking viewer:** `GET /` (paste an order id and a customer token)

## Demo console

https://tomato-live-peach.vercel.app has three pages, all driving the real API:

| Page | What it shows |
|---|---|
| [`/`](https://tomato-live-peach.vercel.app) **One order** | Press **Play the whole journey**: idempotent checkout (sent twice, one order), the kitchen refused before payment, the signed webhook, the 30 s offer to the nearest rider with a double-tapped accept, the ride with a live ETA over SSE, grounded support, then **Replay this order**. |
| [`/city`](https://tomato-live-peach.vercel.app/city) **Live city** | 10 riders, 4 kitchens and a rush of 20 orders. The browser plays the riders and kitchens; the server dispatches. Live counters read from the database: time from ready to first offer (median, p95), expired offers re-dispatched, surge, and two that must stay at zero: double assignments (accepted offers per order) and riders over capacity. Turn the riders' answer rate down to watch expiry and re-dispatch; carrying riders pick up batched orders. Any delivered order can be replayed. |
| [`/race`](https://tomato-live-peach.vercel.app/race) **Race lab** | Three races fired at the same instant, each verified in the database afterwards: 20 identical checkouts (1 order), one payment event delivered 20 times (applied once), and 70 accept taps on one offer, 40 from its rider and 30 from other riders (1 assignment; the rest get 409 or 404). |

**Replay.** While a rider carries an order, each location ping is also appended to a capped Redis list for that order (600 points, kept 24 h), in the same round trip that fans the ping out to SSE. `GET /api/orders/:id/replay` returns the event timeline plus that route, and the console scrubs through both.

The pages are plain HTML, CSS and JS in `web/` (no build step), embedded into the function bundle at build time. Their colours are the dark tokens of the [Swiss Red](https://21st.dev/community/themes/swiss-red) theme on 21st.dev (by serafimcloud), used as published. Demo-only hooks (`/api/eval/*`) exist only when `ENABLE_EVAL_HOOKS=true`: `/api/eval/pay` signs the webhook on the server so the browser never holds the secret, and `/api/eval/city` returns state for eval-created actors only (their names start with `eval-`).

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
| **Live** (Vercel Hobby + free Neon/Redis), 100 riders, 300 orders over 110 s, client in India | PASS, all 300 delivered in 217 s | 0 (also checked in the DB) | 2 | 1.5 s / 7.1 s |

About the live run: the free tiers add latency. About 6% of requests took over 3 s, and 126 client requests timed out or reset. Order creation is retried with the same `Idempotency-Key`, and status changes are checked with GET after a lost response, so no order was duplicated or lost. The simulator made 3 client retries in total. `scripts/ops/verify-invariants.mjs` checks the database independently: no order had two accepted offers, no rider ever held more than 2 at once, and the counters match.

Fixes made while getting the live run to pass:
- Functions ran in `bom1`, far from the databases; they are now pinned to `iad1`.
- The request-path Redis client retried forever; it now fails fast.
- Frozen instances left idle Redis connections open; a reaper now closes them.
- Every cold start opened a direct Postgres connection for migrations; it now only does so when a migration is pending.
- No-rider retries had no backoff; they now back off to 60 s.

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
| `GET /api/orders/:id/replay` | as GET | Event timeline plus the rider's recorded route (24 h) |
| `POST /api/eval/actors` | none (flag-gated) | Test hook |
| `POST /api/eval/pay` | customer (flag-gated) | Demo checkout: signs a `payment.succeeded` event and sends it through the real webhook; `copies` (≤ 25) delivers the same event that many times at once |
| `POST /api/eval/city` | none (flag-gated) | Live state of eval-created riders, kitchens and orders (pending offer, timings, offer counts) for the Live city page |

### State machine

```
PLACED ──(restaurant, requires PAID)──▶ ACCEPTED ──(restaurant)──▶ READY ──(assigned rider)──▶ PICKED_UP ──(assigned rider)──▶ DELIVERED
   │                                       │                         │                             │
   └─ CANCELLED: customer/restaurant/admin └─ restaurant/admin       └─ restaurant/admin           └─ admin only
```

Going to `READY` enqueues a dispatch job. The rider is assigned while the order stays `READY`. Delivery and cancellation free the rider's capacity.

### Live tracking (SSE)

```js
// EventSource can't send headers, so exchange the login token for a 10-minute token bound to this order
const { track_url } = await (await fetch(`/api/orders/${id}/track-token`, {
  method: 'POST', headers: { authorization: `Bearer ${customerToken}` } })).json();
const es = new EventSource(track_url);           // or a client that sends an Authorization header
es.addEventListener('snapshot', e => ...);       // order, rider position, eta (sent first)
es.addEventListener('status', e => ...);         // {status}
es.addEventListener('rider_assigned', e => ...); // {rider_id}
es.addEventListener('location', e => ...);       // {rider:{lat,lng}, eta:{eta_seconds, eta_at, phase, remaining_km}} on every ping
es.addEventListener('payment', e => ...);
es.addEventListener('dispatch', e => ...);       // offer attempts
```

Why a separate token: URLs end up in logs, proxies and browser history, so a URL should not carry the 30-day login token. A tracking token:
- lasts 10 minutes;
- opens only `/api/orders/{id}/track`, for one order;
- is refused by every other route (it has its own JWT audience);
- is issued only to someone who can already see the order.

`?token=<login token>` still works for backward compatibility, but it is discouraged.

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
| M3 | Redis GEO pings (no SQL per ping); offline after 60 s (atomic Lua sweep). An order whose rider goes offline before pickup goes back to dispatch | Done |
| M4 | Queue-driven dispatch, radius search, 30 s timeout → next rider, no double assignment, capacity enforced | Done |
| M5 | SSE tracking with location and live ETA | Done |
| M6 | HMAC webhook: forged, tampered and stale rejected; idempotent; payment gates acceptance | Done |
| M7 | `/api/support/ask` via tool calls with a grounding guard; delay classifier and `/api/ops/delays` | Done (uses Claude when `ANTHROPIC_API_KEY` is set) |
| G1 | Integration tests for dispatch races | Done |
| G2 | Simulator (200–300 orders, 100 moving riders), PASS locally and against the live URL | Done |
| Bonus | Batching 2 orders on one route, surge-aware radius and batching, rate limiting (per token, else per IP; shared in Redis locally and in Docker, per instance on Vercel to keep Redis off every request), offer reject | Done |
| Frontend | Demo console: one-order journey, live city ops view, race lab, order replay | Done |

## Deployment

### Live deployment: Vercel (Hobby plan)

| Piece | Runs as |
|---|---|
| HTTP API (all routes, SSE) | `api/index.js`: one Vercel Function wrapping the Fastify app; `vercel.json` rewrites every path to it |
| Dispatch worker | `api/queue.js`: a Vercel Queues **push consumer** for topic `dispatch`. Offers, 30 s expiry and 3 s retries are queue messages, with `delaySeconds` for the timers. It runs the same handler as the local BullMQ worker. |
| Sweeps (offline riders, overdue offers, stuck orders) | Run after API requests behind a Redis lock (rider pings keep this going every ~3 s whenever anyone is active), plus a private 15-minute Vercel Schedule (`api/sweep.js`) as a backstop. All three check Redis first, so an idle app never queries Postgres. |
| Postgres / Redis | Neon and Redis Cloud from the Vercel Marketplace, us-east-1. Functions are pinned to `iad1` next to them. |

Why not an always-on worker? On Hobby, a Vercel Daemon would run out of its monthly memory quota around 18 January. The Queues design costs $0 and has no long-lived process. Locally, in tests and in Docker, `QUEUE_DRIVER=bullmq` keeps the in-process BullMQ worker.

To redeploy:

```bash
vercel link --project tomato-live
vercel deploy --prod
```

Production env vars:
- From the integrations: `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `REDIS_URL`.
- Set by hand: `JWT_SECRET`, `ADMIN_API_KEY`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`, `RATE_LIMIT_STORE=memory`, `NODEJS_HELPERS=0`, `LOG_LEVEL=warn`.
- Optional: `ANTHROPIC_API_KEY`.

SSE streams on Vercel Functions last up to 300 s (`maxDuration`). EventSource then reconnects by itself (`retry: 3000`) and gets a fresh `snapshot`.

### Docker / any VM

`docker compose up --build` runs everything in one container (API + BullMQ worker) with Postgres and Redis. [`render.yaml`](render.yaml) is a Render blueprint for the same image; Render's free Postgres expires after 30 days. To scale, run several `PROCESS_ROLE=api` replicas and one or more `PROCESS_ROLE=worker` instances. Migrations are embedded at build time and run on boot under an advisory lock.

## AI usage log

| Date | Tool | What it did | How it was checked |
|---|---|---|---|
| 2026-12-23 | Claude Code (Claude Opus 5.5) | Generated the scaffold, all `src/` modules, the SQL schema, tests, simulator, Docker/Render/CI files and the first drafts of README.md / ARCHITECTURE.md from the brief | 39/39 tests pass locally and in GitHub Actions; simulator PASS at 200 and 300 orders (0 double assignments) |
| 2026-12-23 | Claude Code | Proposed the concurrency design: row locks in a fixed order, partial unique indexes, capacity CHECK, `expires_at` checked under lock | Race tests in `tests/dispatch.test.ts` and the simulator |
| 2026-12-23 | Claude Code | Debugging found during testing: BullMQ dedup dropped self-enqueued retries (fixed); auth now runs before validation; eval hook no longer returns an admin token | Regression covered by the dispatch and flow tests |
| 2026-12-23 | Claude Code | Ported the deployment to Vercel Hobby: queue adapter (BullMQ / Vercel Queues), Redis-gated sweeps, embedded migrations, CommonJS pins for the Vercel runtime. Diagnosed a live-load stall (functions in bom1 vs databases in us-east-1, Redis client retrying forever) and fixed it. | Live simulator against the production URL, local test suite |
| 2026-12-23 | Claude Code (agent-skills code-review / security skills) | Reviewed its own code on five axes. Found and fixed: rate-limit key taken from an unverified JWT (forged tokens bypassed the 10/min admin-key limit); accept window compared the DB clock with the function clock; unthrottled public eval hook; zero-total orders allowed; 5 dependency advisories (zod, minimatch) | Regression test for each fix (41/41), the rate-limit test mutation-checked against the old code, `npm audit` clean, live check: forged guesses get 429 after 10 |
| 2026-12-23 | Claude Code | Added short-lived, order-bound SSE tracking tokens (`POST /api/orders/:id/track-token`) so stream URLs don't carry the 30-day login token; updated the landing viewer | Tests for order binding, refusal as a login token, expiry and backward compatibility; both guards mutation-checked |
| 2026-12-24 | Claude Code (frontend-design, 21st check / design-sync skills) | Built the demo console (`web/index.html`) and `POST /api/eval/pay`; exported the palette as a shadcn theme file | Ran the whole journey in a browser locally and on the live URL; fixed 6 UI bugs found that way; 43/43 tests |
| 2026-12-24 | Claude Code (frontend-design skill, 21st theme) | Built the Live city ops view, the Race lab and order replay; added `/api/orders/:id/replay`, `/api/eval/city` and `copies` on `/api/eval/pay`; moved the console to the Swiss Red dark tokens with shared CSS/JS | 4 new tests (47/47); ran each page in a browser locally: 20-order rush with re-dispatches and replays, all three races verified in the database; fixed 3 UI bugs found that way (clock skew, sub-second units, status labels) |
| 2026-12-25 | Claude Code | Added `.claude/` (local tool settings) to `.gitignore` so per-machine settings can't be committed | `git status` no longer lists it |
| 2026-12-26 | Claude Code (code-review skill) | Reviewed the whole project. Fixed: an order stayed assigned forever when its rider went offline before pickup (now handed back to dispatch); an offer cancellation in accept was rolled back by the error after it; production now refuses to start without `JWT_SECRET`; README rate-limit claim corrected | Reproduced the stuck order on the live site first (still assigned 100 s after the rider went silent); 2 new tests in `tests/dispatch.test.ts`; re-ran the probe on the live site after deploying |

Prompts given to the AI: the full brief, then "continue", "create and push", "do all", "no railway", "rework for Hobby".

### What I decided and checked myself

- **2026-12-23:** Turned down the first hosting plan (Railway) and asked for the deployment to be reworked to run on Vercel Hobby at $0; accepted the Vercel terms and connected the Neon and Redis Cloud databases myself.
- **2026-12-23:** Asked the AI to review its own code with the code-review and security skills, and to use the available plugins and connectors to look for its own mistakes, before going further; the fixes it found are in the log above.
- **2026-12-24:** Asked for a walkthrough of the dispatcher code so I could follow how offers, locks and expiry work.
- **2026-12-24:** Asked for a demo frontend, published its first palette as a theme on 21st.dev, then chose the published Swiss Red theme over a custom palette, using my own 21st API key.
- **2026-12-24:** Chose which features to add to stand out: the Live city ops view, the Race lab and order replay, in a dark live-ops look. Asked for decorative, generic-looking UI elements to be removed, and for the background to be redone as a full field of city streets instead of boxes.
- **2026-12-26:** Asked for a full review of the project and approved all four fixes, including the order that stayed stuck when its rider went offline.
- **2026-12-27:** Tested the whole project myself, end to end: placing an order, paying, the kitchen accepting and marking it ready, the rider offer, pickup and delivery; the new features (Live city, Race lab, order replay); the README and ARCHITECTURE docs; and the API docs at `/docs`. I have gone through each function and can explain what it does.
- **2026-12-27:** Wrote this section.

## Project layout

```
src/
  app.ts, server.ts, config.ts, db.ts, redis.ts, errors.ts, migrate.ts
  modules/{auth,orders,riders,dispatch,tracking,payments,support,eval}/
migrations/*.sql
tests/*.test.ts
scripts/simulate.ts
```
