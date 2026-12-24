import { Redis } from 'ioredis';
import { config } from './config.js';

// BullMQ requires maxRetriesPerRequest=null on its own connections.
const queueOpts = { maxRetriesPerRequest: null as null, enableReadyCheck: true };
// Request-path connection fails fast: a Redis hiccup becomes a 5xx in seconds instead of a hung request.
const commandOpts = { maxRetriesPerRequest: 2, connectTimeout: 5000, commandTimeout: 4000, enableReadyCheck: true };

/** General commands (GEO, hashes, publish). One per process/instance. */
export const redis = new Redis(config.redisUrl, commandOpts);
// ioredis reconnects by itself; log once per error instead of crashing on an unhandled 'error' event
redis.on('error', (e) => { if (process.env.NODE_ENV !== 'test') console.warn('[redis]', e.message); });
/** BullMQ and the pub/sub subscriber need their own connections. */
export const newRedis = () => new Redis(config.redisUrl, queueOpts);

export const keys = {
  geo: 'riders:geo',            // GEO set of ONLINE riders (member = rider id)
  lastSeen: 'riders:lastseen',  // ZSET rider id -> last ping epoch ms
  riderLoc: (id: string) => `rider:${id}:loc`, // HASH lat,lng,ts,speed,heading
  orderPath: (id: string) => `order:${id}:path`, // LIST of [ts, lat, lng] while a rider carries the order (replay)
  riderOrders: (id: string) => `rider:${id}:orders`, // SET of active order ids (for fan-out of pings)
  orderChannel: (id: string) => `order:${id}:events`,
};
