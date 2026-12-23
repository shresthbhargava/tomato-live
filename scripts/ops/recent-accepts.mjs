// Ops helper: accepted offers in a window, split by when their order was created and its pickup distance from the rider.
import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED }); await c.connect();
const w = process.argv[2] ?? '10 minutes';
const r = await c.query(`SELECT (o.created_at > now() - interval '${w}') AS order_new, count(*)::int n,
   round(avg(f.distance_km)::numeric,2) avg_km, round(max(f.distance_km)::numeric,2) max_km, max(o.dispatch_attempts) max_attempts
   FROM offers f JOIN orders o ON o.id=f.order_id WHERE f.status='ACCEPTED' AND f.created_at > now() - interval '${w}' GROUP BY 1`);
console.table(r.rows);
await c.end();
