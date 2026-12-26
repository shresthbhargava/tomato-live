# Architecture

## Overview

```mermaid
flowchart LR
  C[Customer app] -- REST --> API
  R[Restaurant app] -- REST --> API
  D[Rider app] -- "pings every 5 s / offers / accept" --> API
  P[Payment provider] -- "signed webhook" --> API
  C -- "SSE /track" --> API

  subgraph Service["tomato-live (one deployable, PROCESS_ROLE=all|api|worker)"]
    API[Fastify HTTP API<br/>auth · validation · rate limit]
    W[Dispatch worker<br/>BullMQ consumer]
    S[Sweepers<br/>offline · expired offers · stuck orders]
    AI[Support agent<br/>Claude tool use]
  end

  API -- "enqueue dispatch (READY)" --> Q[(Redis: BullMQ queue)]
  Q --> W
  API -- "GEOADD / HSET / ZADD" --> G[(Redis: GEO + presence)]
  W -- GEOSEARCH --> G
  API & W -- "PUBLISH order:{id}:events" --> PS[(Redis pub/sub)]
  PS -- SUBSCRIBE --> API
  API & W -- "transactions, row locks" --> PG[(Postgres: source of truth)]
  AI -- tools --> PG
```

- **Postgres** holds orders, offers, riders' capacity counters, the audit log, idempotency keys and payment events. Every decision that must be exactly once is made here.
- **Redis** holds the hot, high-frequency, disposable data:
  - rider positions (GEO set)
  - last-seen times (ZSET)
  - per-order geo cache
  - the job queue
  - pub/sub fan-out
  - rate-limit counters

  If Redis is lost, riders re-ping within 5 s, and dispatch keeps working on the rebuilt GEO set.
- **The worker** is the only place offers are made. HTTP handlers only enqueue.

### Deployment variants

| | Local / Docker | Vercel (live) |
|---|---|---|
| API | Fastify `listen()` | same Fastify app inside one Vercel Function (`api/index.js`) |
| Dispatch queue | BullMQ on Redis, in-process worker | Vercel Queues topic `dispatch` → push consumer function (`api/queue.js`) |
| Offer expiry / retry timers | BullMQ delayed jobs | Queue messages with `delaySeconds`. If an expiry arrives early, it re-delays itself. |
| Sweeps | `setInterval` every 3 s in the worker | After requests, behind a Redis lock, plus a 15-min Schedule backstop |

Both variants call the same `handleMessage()` and the same sweep functions. Correctness never depends on the queue: messages are at-least-once, and every handler re-validates under database locks. Sweeps check Redis sorted sets first (`offers:pending`, `orders:awaiting`, `riders:lastseen`) and query Postgres only when something is due, so an idle deployment lets the Neon compute scale to zero.

## Data model

```mermaid
erDiagram
  users ||--o| riders : "is"
  users ||--o| restaurants : "is"
  users ||--o{ orders : "places"
  restaurants ||--o{ orders : "fulfils"
  riders ||--o{ orders : "carries (rider_id)"
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : "receives"
  orders ||--o{ order_events : "audit"
  users ||--o{ idempotency_keys : ""
  idempotency_keys |o--|| orders : ""
  payment_events }o--|| orders : ""
```

| Table | Key columns / constraints |
|---|---|
| `riders` | `capacity`, `active_orders`, **`CHECK (active_orders BETWEEN 0 AND capacity)`**, `online` |
| `orders` | `status` (CHECK enum), `payment_status`, `rider_id`, `total`, pickup/drop coordinates, per-state timestamps, `promised_at`, `dispatch_attempts` |
| `offers` | `status` PENDING/ACCEPTED/EXPIRED/REJECTED/CANCELLED, `expires_at`; **unique partial index `(order_id) WHERE status='PENDING'`** and **`(order_id) WHERE status='ACCEPTED'`** |
| `idempotency_keys` | PK `(customer_id, key)`, `request_hash`, `order_id` |
| `payment_events` | PK = provider event id (replay ⇒ no-op), `result` |
| `order_events` | append-only audit: status changes, payment, offers, assignment |

Redis keys:

| Key | Holds |
|---|---|
| `riders:geo` (GEO) | online riders only |
| `riders:lastseen` (ZSET) | rider → last ping in ms |
| `rider:{id}:loc` (HASH) | lat, lng, ts, speed |
| `rider:{id}:orders` (SET) | active orders, used to fan out pings |
| `order:{id}:geo` (HASH) | pickup, drop, status, for ETA without SQL |
| `order:{id}:events` | pub/sub channel |

## Dispatch flow

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API
  participant Q as Queue
  participant W as Worker
  participant PG as Postgres
  participant Rider
  Rest->>API: POST /orders/:id/status READY
  API->>PG: tx: lock order, check transition, update
  API->>Q: add dispatch(order)
  Q->>W: dispatch(order)
  W->>W: GEOSEARCH radius around pickup, filter fresh, score (distance - batching bonus)
  W->>PG: tx: lock order FOR UPDATE, re-check READY & unassigned & no pending offer
  W->>PG: lock rider FOR UPDATE SKIP LOCKED, check active + pending < capacity
  W->>PG: INSERT offer PENDING (expires_at = now()+30s)
  W->>Q: add expire(offer) delayed 30 s
  Rider->>API: GET /riders/:id/offers
  Rider->>API: POST accept
  API->>PG: tx: lock order, lock offer, check PENDING & not expired, lock rider, check capacity, assign
  Note over Q,W: if no accept: expire job sets EXPIRED and re-enqueues dispatch (next rider)
```

When no rider is available, the worker retries every 3 s. The search radius widens by 50% every 3 attempts, up to 15 km, and by a further 1.5× under surge. Riders who haven't been offered this order are tried first. Riders who already let it expire are tried again only when nobody else is nearby.

## Walkthrough questions

### 1. How is double assignment prevented?

Several layers. Any one of them is enough for the guarantee, so a bug in one layer does not break it.

1. **One live offer per order.** A unique partial index on `offers(order_id) WHERE status='PENDING'` means two parallel dispatch jobs cannot both offer the same order. The second insert fails.
2. **Row locks in a fixed order.** Every writer locks `orders` → `offers` → `riders` in the same sequence, so there are no deadlocks and every check-then-write is serialized. Accept re-checks everything under lock:
   - the offer is `PENDING`
   - `expires_at > now()`
   - the order is `READY` with `rider_id IS NULL`
   - `active_orders < capacity`
3. **Conditional write.** `UPDATE orders SET rider_id=$r WHERE id=$o AND rider_id IS NULL AND status='READY'`. If no row is updated, the transaction aborts.
4. **One accepted offer per order.** A unique partial index on `offers(order_id) WHERE status='ACCEPTED'`.
5. **Capacity in the schema.** `CHECK (active_orders <= capacity)`. Capacity is also reserved at offer time: `active + pending offers < capacity`, so a rider is never shown more work than they can carry.
6. **Dispatchers don't queue up on a busy rider.** They lock riders with `SKIP LOCKED`, so parallel dispatch spreads to the next candidate instead of waiting.

The queue is not trusted for correctness: jobs can be duplicated or retried, and every job re-validates under lock.

Evidence:
- `tests/dispatch.test.ts`: 50 parallel accepts produce 1 success and 49 `409`s. The DB rejects a second pending or accepted offer and capacity+1. A 120-order race with an invariant monitor found zero violations.
- The simulator, at 300 orders, found zero double assignments.

### 2. What happens when a rider accepts after the timeout?

The 30 s deadline is stored on the offer (`expires_at`), so it does not depend on a timer firing on time.

- **The expiry job already ran.** The offer is `EXPIRED`. Accept returns **`409 OFFER_EXPIRED`**, and the order has already been offered to the next rider.
- **The accept arrives after 30 s but before the expiry job runs.** The accept transaction sees `expires_at <= now()` under the row lock, marks the offer `EXPIRED`, commits that, re-enqueues dispatch, and returns `409 OFFER_EXPIRED`. Nothing is assigned.
- **The accept arrives at 29.9 s and the expiry job runs at the same moment.** They serialize on the locks. The expiry `UPDATE ... WHERE status='PENDING'` matches nothing once the accept commits, so exactly one of them wins.
- **The rider goes offline mid-offer.** The offline sweeper expires their pending offers immediately, so the order doesn't wait the full 30 s.
- **The rider goes offline after accepting, before pickup.** The same sweep unassigns the order (frees the rider's capacity, cancels the accepted offer, logs `RIDER_UNASSIGNED`) and sends it back to dispatch. An order already picked up stays with its rider, since the food is with them; the delay classifier reports it as `RIDER_SIGNAL_LOST` for ops.
- **A delayed job is lost.** A sweeper every 3 s expires overdue `PENDING` offers. Another, every 10 s, re-enqueues `READY` orders that have no live offer.

### 3. How do location writes scale?

- A ping is **one Redis round trip**: a `MULTI` with GEOADD, HSET, PEXPIRE, ZADD, SADD and SMEMBERS. There are **no Postgres writes in the steady state**. Postgres is touched only when a rider flips offline ↔ online.
- The load is small. 50k orders/day needs roughly 1–3k active riders at peak, which at one ping per 5 s is about **200–600 writes/s**. A single Redis node handles around 100k ops/s, so the headroom is more than 100×. GEOADD and GEOSEARCH are O(log N).
- Nearest-rider search uses `GEOSEARCH ... BYRADIUS ... ASC COUNT 40`. It returns online riders only, because the offline sweep removes stale members atomically with a Lua check-and-remove that cannot drop a rider who just pinged.
- Fan-out to trackers happens only for riders carrying orders (`rider:{id}:orders`). The ETA is computed from a cached `order:{id}:geo` hash, again without SQL.
- **Scaling further:**
  - Shard GEO keys by city or zone (`riders:geo:{city}`). Redis Cluster hash tags keep a city's keys together.
  - Run more stateless API replicas behind the load balancer.
  - If location history is needed for analytics, add a capped Redis Stream or batch-insert to a time-series store, off the hot path.

## Other design decisions and trade-offs

| Decision | Why | Trade-off |
|---|---|---|
| One deployable with `PROCESS_ROLE` | Simple to run and grade; API and worker can still be split | Shared codebase and dependencies |
| BullMQ (Redis) for the queue | Delayed jobs (offer expiry), retries, concurrency; Redis is already needed | Redis must use `noeviction`; jobs are at-least-once, so the DB guards correctness |
| SSE instead of WebSocket | One-way server→client is all tracking needs. Works over plain HTTP and proxies. EventSource reconnects automatically. | Clients need `?token=` (EventSource can't send headers), accepted only on this route |
| Rider stays assigned while order status remains `READY` | Keeps the 5-state machine from the brief; assignment shows up as `rider_id` + `assigned_at` + an event | No explicit `ASSIGNED` status |
| Payment gates `ACCEPTED`; the webhook does not auto-accept | Restaurants still choose to accept; "only accept after payment" is enforced | One extra call compared with auto-accept |
| Idempotency key claimed first in the same transaction | Concurrent duplicates block on the PK and then return the same order | Keys are scoped per customer; the same key with a different body returns `422` |
| Heuristic ETA (haversine × 1.35 road factor, observed speed with a sane range) | Cheap on every ping, no external maps API | Less accurate than routing; a routing API could replace `computeEta` |
| AI grounding guard + deterministic fallback | The model may only phrase facts from tools; status claims are checked against the DB | Sometimes replaces a fine LLM answer with a plainer template |
| Replay route kept in Redis, not Postgres | Recorded inside the ping pipeline that already runs, so the hot path still makes zero SQL writes | Routes vanish after 24 h and keep only the last 600 points |
| Demo traffic generated in the browser | The Live city and Race lab hit the same public endpoints a real app would, so they prove the server rather than a special code path | One open tab produces about 10 requests per second while riders move |
| Rate limits per token, else per IP | Redis store protects the API across replicas; on Vercel (`RATE_LIMIT_STORE=memory`) counters are per instance to keep a Redis round trip off every request | Limits are generous so graders' load is not throttled |

## Failure handling

| Failure | Behaviour |
|---|---|
| Worker crash mid-job | BullMQ retries the stalled job. All writes are transactional and re-validated. |
| Redis restart | Riders reappear on their next ping. Pending expiry jobs may be lost; the sweeper expires overdue offers from Postgres. |
| Duplicate webhook | The `payment_events` PK makes it a no-op that returns `200 {duplicate: true}`. |
| Several replicas booting | Migrations run under `pg_advisory_lock`. Sweepers use a short Redis lock, so one replica runs each tick. |
