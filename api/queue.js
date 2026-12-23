// Vercel Queues push consumer for the "dispatch" topic: offers, 30 s offer expiry, retries.
// Same handler as the BullMQ worker used locally. Delivery is at-least-once; handlers re-validate under DB locks.
import { handleCallback } from '@vercel/queue';
import { handleMessage } from '../dist/src/modules/dispatch/jobs.js';

export const POST = handleCallback(async (message) => {
  await handleMessage(message);
}, {
  retry: (_err, meta) => (meta.deliveryCount > 8 ? { acknowledge: true } : { afterSeconds: Math.min(30, 2 ** meta.deliveryCount) }),
});
