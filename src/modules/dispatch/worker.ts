import { Worker, type Job } from 'bullmq';
import { config } from '../../config.js';
import { newRedis } from '../../redis.js';
import { DISPATCH_QUEUE } from './queue.js';
import { handleMessage, maybeSweep } from './jobs.js';

let worker: Worker | null = null;
let timer: NodeJS.Timeout | null = null;

/** BullMQ driver (local / tests / Docker). On Vercel the api/queue function consumes instead. */
export function startWorker(log: (msg: string, extra?: object) => void = console.log) {
  worker = new Worker(DISPATCH_QUEUE, async (job: Job) => handleMessage(job.data),
    { connection: newRedis(), concurrency: config.dispatchConcurrency });
  worker.on('failed', (job, err) => log('dispatch job failed', { job: job?.name, id: job?.id, err: err.message }));
  timer = setInterval(() => { maybeSweep(2900).catch((e) => log('sweep failed', { err: e.message })); }, 3000);
  return worker;
}

export async function stopWorker() {
  if (timer) clearInterval(timer);
  timer = null;
  await worker?.close();
  worker = null;
}
