import { q } from '../../db.js';
import { redis } from '../../redis.js';
import { scheduleOfferExpiryIn } from './queue.js';
import type { DispatchMessage } from './queue.js';
import { dispatchOrder, expireOffer, releaseRiderOrders } from './dispatcher.js';
import { queueDriver } from './queue.js';
import { reapIdleRedisClients, sweepAwaitingOrders, sweepDueOffers, sweepRidersOffline } from './sweeps.js';

/** Shared by the BullMQ worker and the Vercel Queues consumer. */
export async function handleMessage(msg: DispatchMessage) {
  if (msg.kind === 'dispatch') return dispatchOrder(msg.orderId, msg.reason);
  if (msg.kind === 'expire') {
    if (await expireOffer(msg.offerId)) return true;
    // Delivered early (queue delays are approximate)? Re-delay instead of dropping it, or the offer
    // would stay PENDING until a sweep notices.
    const [o] = await q<{ ms: number }>(
      `SELECT (extract(epoch FROM expires_at - now()) * 1000)::int AS ms FROM offers WHERE id=$1 AND status='PENDING'`, [msg.offerId]);
    if (o) await scheduleOfferExpiryIn(msg.offerId, msg.orderId, Math.max(0, o.ms) + 500);
    return false;
  }
  throw new Error(`unknown message ${(msg as any).kind}`);
}

/**
 * Run all sweeps at most once per `everyMs` across all instances (Redis lock).
 * Cheap enough to call opportunistically after requests: when nothing is due it is 3 Redis reads.
 */
let lastLocalAttempt = 0;
export async function maybeSweep(everyMs = 3000): Promise<boolean> {
  // cheap in-instance throttle first, so busy instances don't hit Redis on every request
  const now = Date.now();
  if (now - lastLocalAttempt < everyMs) return false;
  lastLocalAttempt = now;
  const ok = await redis.set('lock:sweeps', String(process.pid), 'PX', everyMs, 'NX').catch(() => null);
  if (!ok) return false;
  await runSweeps();
  return true;
}

export async function runSweeps() {
  const results = await Promise.allSettled([
    sweepRidersOffline(expireOffer, releaseRiderOrders),
    sweepDueOffers(expireOffer),
    sweepAwaitingOrders(),
    queueDriver === 'vercel' ? reapIdleRedisClients() : Promise.resolve(0),
  ]);
  return results.map((r) => (r.status === 'fulfilled' ? r.value : `error: ${(r.reason as Error).message}`));
}
