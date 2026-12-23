import { buildApp } from './app.js';
import { config } from './config.js';
import { pool } from './db.js';
import { migrate } from './migrate.js';
import { redis } from './redis.js';
import { closeQueue } from './modules/dispatch/queue.js';
import { startWorker, stopWorker } from './modules/dispatch/worker.js';
import { subscriber } from './modules/tracking/bus.js';

async function main() {
  await migrate();
  const app = await buildApp();
  if (config.role === 'all' || config.role === 'worker') {
    startWorker((m, extra) => app.log.info(extra ?? {}, m));
    app.log.info('dispatch worker started');
  }
  // the worker role still listens so the platform health check passes
  await app.listen({ port: config.port, host: '0.0.0.0' });

  const shutdown = async (sig: string) => {
    app.log.info(`${sig}: shutting down`);
    await app.close().catch(() => {});
    await stopWorker().catch(() => {});
    await closeQueue().catch(() => {});
    await subscriber.close();
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => { console.error(e); process.exit(1); });
