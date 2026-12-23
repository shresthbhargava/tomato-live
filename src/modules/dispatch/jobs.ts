import { redis } from '../../redis.js';
import type { DispatchMessage } from './queue.js';
import { dispatchOrder, expireOffer } from './dispatcher.js';
import { sweepAwaitingOrders, sweepDueOffers, sweepRidersOffline } from './sweeps.js';

/** Shared by the BullMQ worker and the Vercel Queues consumer. */
export async function handleMessage(msg: DispatchMessage) {
  if (msg.kind === 'dispatch') return dispatchOrder(msg.orderId, msg.reason);
  if (msg.kind === 'expire') return expireOffer(msg.offerId);
  throw new Error(`unknown message ${(msg as any).kind}`);
}

/**
 * Run all sweeps at most once per `everyMs` across all instances (Redis lock).
 * Cheap enough to call opportunistically after requests: when nothing is due it is 3 Redis reads.
 */
export async function maybeSweep(everyMs = 3000): Promise<boolean> {
  const ok = await redis.set('lock:sweeps', String(process.pid), 'PX', everyMs, 'NX').catch(() => null);
  if (!ok) return false;
  await runSweeps();
  return true;
}

export async function runSweeps() {
  const results = await Promise.allSettled([
    sweepRidersOffline(expireOffer),
    sweepDueOffers(expireOffer),
    sweepAwaitingOrders(),
  ]);
  return results.map((r) => (r.status === 'fulfilled' ? r.value : `error: ${(r.reason as Error).message}`));
}
