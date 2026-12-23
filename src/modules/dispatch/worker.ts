import { Worker, type Job } from 'bullmq';
import { config } from '../../config.js';
import { newRedis, redis } from '../../redis.js';
import { sweepOffline } from '../riders/location.js';
import { DISPATCH_QUEUE } from './queue.js';
import { dispatchOrder, expireOffer, sweepExpiredOffers, sweepStuckOrders } from './dispatcher.js';
import { q } from '../../db.js';

let worker: Worker | null = null;
const timers: NodeJS.Timeout[] = [];

export function startWorker(log: (msg: string, extra?: object) => void = console.log) {
  worker = new Worker(DISPATCH_QUEUE, async (job: Job) => {
    if (job.name === 'dispatch') return dispatchOrder(job.data.orderId);
    if (job.name === 'expire') return expireOffer(job.data.offerId);
    throw new Error(`unknown job ${job.name}`);
  }, { connection: newRedis(), concurrency: config.dispatchConcurrency });
  worker.on('failed', (job, err) => log('dispatch job failed', { job: job?.name, id: job?.id, err: err.message }));

  // Periodic maintenance. A short Redis lock keeps it to one replica per tick.
  const every = (name: string, ms: number, fn: () => Promise<unknown>) => {
    timers.push(setInterval(async () => {
      const ok = await redis.set(`lock:${name}`, process.pid, 'PX', ms - 100, 'NX').catch(() => null);
      if (!ok) return;
      try { await fn(); } catch (e: any) { log(`${name} failed`, { err: e.message }); }
    }, ms));
  };
  every('sweep-offline', 5000, async () => {
    const gone = await sweepOffline();
    if (gone.length) {
      log('riders went offline', { count: gone.length });
      // their pending offers can't be answered: expire them now so the order moves on
      const rows = await q<{ id: string }>(
        `UPDATE offers SET expires_at = now() - interval '1 second' WHERE status='PENDING' AND rider_id = ANY($1::uuid[]) RETURNING id`, [gone]);
      for (const r of rows) await expireOffer(r.id);
    }
  });
  every('sweep-offers', 3000, sweepExpiredOffers);
  every('sweep-stuck', 10000, sweepStuckOrders);
  return worker;
}

export async function stopWorker() {
  for (const t of timers) clearInterval(t);
  timers.length = 0;
  await worker?.close();
  worker = null;
}
