import { config } from '../../config.js';
import { newRedis } from '../../redis.js';
import type { Queue } from 'bullmq';

/**
 * Dispatch never runs inside an HTTP request: requests only enqueue.
 * Two interchangeable drivers:
 *  - bullmq  (local, tests, Docker): Redis-backed queue consumed by the in-process worker
 *  - vercel  (Vercel deployment):    Vercel Queues topic, pushed to the api/queue consumer function
 * Messages are at-least-once in both; every handler re-validates under DB locks.
 */
export type DispatchMessage =
  | { kind: 'dispatch'; orderId: string; reason: string }
  | { kind: 'expire'; offerId: string; orderId: string };

export const DISPATCH_QUEUE = 'dispatch';
export const queueDriver: 'bullmq' | 'vercel' =
  (process.env.QUEUE_DRIVER as any) ?? (process.env.VERCEL ? 'vercel' : 'bullmq');

let bull: Queue | null = null;
async function bullQueue(): Promise<Queue> {
  if (!bull) {
    const { Queue } = await import('bullmq');
    bull = new Queue(DISPATCH_QUEUE, {
      connection: newRedis(),
      defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 5000, attempts: 5, backoff: { type: 'exponential', delay: 500 } },
    });
  }
  return bull;
}

async function publish(msg: DispatchMessage, delayMs: number, dedupeId?: string) {
  if (queueDriver === 'vercel') {
    const { send } = await import('@vercel/queue');
    await send(DISPATCH_QUEUE, msg, {
      ...(delayMs > 0 ? { delaySeconds: Math.max(1, Math.ceil(delayMs / 1000)) } : {}),
      ...(dedupeId ? { idempotencyKey: dedupeId } : {}),
    });
    return;
  }
  const q = await bullQueue();
  await q.add(msg.kind, msg, {
    delay: delayMs,
    ...(msg.kind === 'expire' ? { jobId: `expire-${msg.offerId}` } : {}),
    ...(dedupeId && msg.kind === 'dispatch' ? { deduplication: { id: `dispatch:${msg.orderId}` } } : {}),
  });
}

export async function enqueueDispatch(orderId: string, reason: string, delayMs = 0): Promise<void> {
  // Retries are enqueued from inside the running job, so they must not be deduplicated against it.
  const dedupe = reason === 'ready' ? `ready-${orderId}` : undefined;
  await publish({ kind: 'dispatch', orderId, reason }, delayMs, dedupe);
}

export async function scheduleOfferExpiry(offerId: string, orderId: string): Promise<void> {
  await publish({ kind: 'expire', offerId, orderId }, config.offerTtlSec * 1000 + 50, `expire-${offerId}`);
}

/** Re-delay an expiry that arrived before its deadline (no dedupe key: it must not collide with the first). */
export async function scheduleOfferExpiryIn(offerId: string, orderId: string, delayMs: number): Promise<void> {
  if (queueDriver === 'bullmq') {
    const qq = await bullQueue();
    await qq.add('expire', { kind: 'expire', offerId, orderId }, { delay: delayMs, jobId: `expire-${offerId}-${Date.now()}` });
    return;
  }
  await publish({ kind: 'expire', offerId, orderId }, delayMs);
}

export async function closeQueue() { await bull?.close(); bull = null; }
