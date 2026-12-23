// Ops helper: cancel unfinished orders older than N minutes through the admin API (keeps the state
// machine, offers and rider counters consistent). Usage: node cancel-stale.mjs <base_url> <admin_key_file> [minutes]
import pg from 'pg';
import { readFileSync } from 'node:fs';
const [base, keyFile, minutes = '20'] = process.argv.slice(2);
const key = readFileSync(keyFile, 'utf8').trim();
const tok = await fetch(`${base}/api/auth/admin-token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ api_key: key }) });
if (!tok.ok) { console.log('admin-token failed', tok.status, await tok.text()); process.exit(1); }
const { token } = await tok.json();
const c = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED }); await c.connect();
const ids = (await c.query(`SELECT id FROM orders WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP')
   AND created_at < now() - make_interval(mins => $1::int)`, [Number(minutes)])).rows.map((r) => r.id);
await c.end();
const res = {};
for (let i = 0; i < ids.length; i += 10) {
  await Promise.all(ids.slice(i, i + 10).map(async (id) => {
    const r = await fetch(`${base}/api/orders/${id}/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ status: 'CANCELLED', reason: 'stale load-test order' }) });
    res[r.status] = (res[r.status] ?? 0) + 1;
  }));
}
console.log({ stale: ids.length, results: res });
