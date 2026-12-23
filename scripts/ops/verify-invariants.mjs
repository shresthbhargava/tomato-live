// Ops helper: verify dispatch invariants in the database (no double assignment, capacity never exceeded).
import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED }); await c.connect();
const q = async (s) => (await c.query(s)).rows;
const since = process.argv[2] ?? '3 hours';
const [dbl] = await q(`SELECT count(*)::int n FROM (SELECT order_id FROM offers WHERE status='ACCEPTED' AND created_at > now() - interval '${since}' GROUP BY order_id HAVING count(*) > 1) x`);
const [mismatch] = await q(`SELECT count(*)::int n FROM orders o JOIN offers f ON f.order_id=o.id AND f.status='ACCEPTED' WHERE f.rider_id <> o.rider_id AND o.created_at > now() - interval '${since}'`);
// max simultaneous orders per rider, from [assigned_at, delivered/cancelled or now)
const [overlap] = await q(`
  WITH iv AS (SELECT rider_id, assigned_at s, coalesce(delivered_at, cancelled_at, now()) e FROM orders
              WHERE rider_id IS NOT NULL AND assigned_at IS NOT NULL AND created_at > now() - interval '${since}'),
  pts AS (SELECT rider_id, s t, 1 d FROM iv UNION ALL SELECT rider_id, e, -1 FROM iv),
  run AS (SELECT rider_id, sum(d) OVER (PARTITION BY rider_id ORDER BY t, d) load FROM pts)
  SELECT max(load)::int max_load FROM run`);
const [cap] = await q(`SELECT max(capacity)::int cap, count(*) FILTER (WHERE active_orders > capacity)::int over_cap FROM riders`);
const [counter] = await q(`SELECT count(*)::int n FROM riders r WHERE r.active_orders <> (SELECT count(*) FROM orders o WHERE o.rider_id=r.id AND o.status IN ('READY','PICKED_UP'))`);
console.log({ window: since, double_accepted_offers: dbl.n, rider_mismatch: mismatch.n, max_simultaneous_orders_per_rider: overlap.max_load, rider_capacity: cap.cap, riders_over_capacity_now: cap.over_cap, riders_with_wrong_counter: counter.n });
await c.end();
