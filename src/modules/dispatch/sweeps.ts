import { retryKey } from './dispatcher.js';
import { q } from '../../db.js';
import { redis } from '../../redis.js';
import { sweepOffline } from '../riders/location.js';
import { enqueueDispatch } from './queue.js';

/**
 * Safety nets for lost / late queue messages. Every sweep first asks Redis whether anything is due,
 * so an idle system issues zero Postgres queries (the free Neon compute can scale to zero).
 */
export const sweepKeys = {
  pendingOffers: 'offers:pending',   // ZSET offerId -> expires_at (ms)
  awaiting: 'orders:awaiting',       // ZSET orderId -> time it became READY & unassigned (ms)
};

export async function trackPendingOffer(offerId: string, expiresAtMs: number) {
  await redis.zadd(sweepKeys.pendingOffers, expiresAtMs, offerId);
}
export async function untrackOffer(offerId: string) { await redis.zrem(sweepKeys.pendingOffers, offerId); }
export async function trackAwaiting(orderId: string) { await redis.zadd(sweepKeys.awaiting, 'NX', Date.now(), orderId); }
export async function untrackAwaiting(orderId: string) { await redis.zrem(sweepKeys.awaiting, orderId); }

export async function sweepRidersOffline(
  expire: (offerId: string) => Promise<boolean>,
  release: (riderIds: string[]) => Promise<string[]> = async () => [],
): Promise<number> {
  const gone = await sweepOffline(); // Redis-only unless someone actually went stale
  if (!gone.length) return 0;
  const rows = await q<{ id: string }>(
    `UPDATE offers SET expires_at = now() - interval '1 second' WHERE status='PENDING' AND rider_id = ANY($1::uuid[]) RETURNING id`, [gone]);
  for (const r of rows) await expire(r.id);
  await release(gone); // accepted but not yet picked up: hand back for re-dispatch
  return gone.length;
}

export async function sweepDueOffers(expire: (offerId: string) => Promise<boolean>): Promise<number> {
  const due = await redis.zrangebyscore(sweepKeys.pendingOffers, '-inf', Date.now() - 1000, 'LIMIT', 0, 500);
  let n = 0;
  for (const id of due) {
    if (await expire(id)) n++;          // no-op when already accepted / rejected / expired
    await untrackOffer(id);
  }
  return n;
}

export async function sweepAwaitingOrders(): Promise<number> {
  const ids = await redis.zrangebyscore(sweepKeys.awaiting, '-inf', Date.now() - 10_000, 'LIMIT', 0, 500);
  if (!ids.length) return 0;
  const rows = await q<{ id: string; status: string; rider_id: string | null; pending: boolean }>(
    `SELECT o.id, o.status, o.rider_id,
            EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING') AS pending
     FROM orders o WHERE o.id = ANY($1::uuid[])`, [ids]);
  // an order whose retry chain is alive is already being handled: don't add a second trigger
  const alive = await Promise.all(rows.map((r) => redis.exists(retryKey(r.id))));
  let n = 0;
  for (const [i, r] of rows.entries()) {
    if (r.status !== 'READY' || r.rider_id) { await untrackAwaiting(r.id); continue; }
    if (!r.pending && !alive[i]) { await enqueueDispatch(r.id, 'sweeper'); n++; }
  }
  const known = new Set(rows.map((r) => r.id));
  for (const id of ids) if (!known.has(id)) await untrackAwaiting(id);
  return n;
}

/**
 * Serverless instances that Vercel freezes keep their Redis TCP connections open, and the managed
 * Redis caps connections. Close connections idle for more than `idleSec` (never pub/sub ones,
 * never our own). A frozen instance whose socket was closed reconnects when it next runs.
 */
export async function reapIdleRedisClients(idleSec = 60): Promise<number> {
  const ok = await redis.set('lock:reap', '1', 'PX', 30_000, 'NX');
  if (!ok) return 0;
  const me = String(await redis.client('ID'));
  const list = String(await redis.client('LIST')).split('\n');
  const ids: string[] = [];
  for (const line of list) {
    const id = /\bid=(\d+)/.exec(line)?.[1];
    const idle = Number(/\bidle=(\d+)/.exec(line)?.[1] ?? 0);
    const flags = /\bflags=(\S+)/.exec(line)?.[1] ?? '';
    if (id && id !== me && idle > idleSec && !flags.includes('P')) ids.push(id);
  }
  if (!ids.length) return 0;
  const pipe = redis.pipeline();
  for (const id of ids) pipe.client('KILL', 'ID', id);
  await pipe.exec();
  return ids.length;
}
