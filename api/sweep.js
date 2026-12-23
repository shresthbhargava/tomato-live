// Private scheduled backstop (Hobby allows every 15 min). The frequent sweeps run opportunistically
// after API requests (see app.ts onResponse); both are Redis-gated, so an idle system never wakes Postgres.
import { handleSchedule } from '@vercel/schedules';
import { runSweeps } from '../dist/src/modules/dispatch/jobs.js';

export const POST = handleSchedule(async () => {
  const r = await runSweeps();
  console.log('sweeps', JSON.stringify(r));
});
