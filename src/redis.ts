import { Redis } from 'ioredis';
import { config } from './config.js';

const opts = { maxRetriesPerRequest: null as null, enableReadyCheck: true };

/** General commands (GEO, hashes, publish). */
export const redis = new Redis(config.redisUrl, opts);
/** BullMQ needs its own connections; this factory gives one per queue/worker. */
export const newRedis = () => new Redis(config.redisUrl, opts);

export const keys = {
  geo: 'riders:geo',            // GEO set of ONLINE riders (member = rider id)
  lastSeen: 'riders:lastseen',  // ZSET rider id -> last ping epoch ms
  riderLoc: (id: string) => `rider:${id}:loc`, // HASH lat,lng,ts,speed,heading
  riderOrders: (id: string) => `rider:${id}:orders`, // SET of active order ids (for fan-out of pings)
  orderChannel: (id: string) => `order:${id}:events`,
};
