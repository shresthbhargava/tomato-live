import { Queue } from 'bullmq';
import { config } from '../../config.js';
import { newRedis } from '../../redis.js';

export const DISPATCH_QUEUE = 'dispatch';

let queue: Queue | null = null;
export function dispatchQueue(): Queue {
  if (!queue) {
    queue = new Queue(DISPATCH_QUEUE, {
      connection: newRedis(),
      defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 5000, attempts: 5, backoff: { type: 'exponential', delay: 500 } },
    });
  }
  return queue;
}

/**
 * Dispatch never runs inside an HTTP request: the request only enqueues.
 * Deduplication by order id collapses bursts (READY + an expiry at the same time) into one pending job;
 * correctness does not depend on it — the DB constraints do.
 */
export async function enqueueDispatch(orderId: string, reason: string, delayMs = 0): Promise<void> {
  // Retries are enqueued from inside the running job, so they must not be deduplicated against it.
  const dedupe = reason === 'ready' || reason === 'sweeper';
  await dispatchQueue().add('dispatch', { orderId, reason }, {
    delay: delayMs,
    ...(dedupe ? { deduplication: { id: `dispatch:${orderId}` } } : {}),
  });
}

export async function scheduleOfferExpiry(offerId: string, orderId: string): Promise<void> {
  await dispatchQueue().add('expire', { offerId, orderId }, {
    delay: config.offerTtlSec * 1000 + 50,
    jobId: `expire-${offerId}`,
  });
}

export async function closeQueue() { await queue?.close(); queue = null; }
