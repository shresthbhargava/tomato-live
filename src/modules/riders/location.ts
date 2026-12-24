import { config } from '../../config.js';
import { q } from '../../db.js';
import type { Point } from '../../lib/geo.js';
import { keys, redis } from '../../redis.js';
import { computeEta } from '../tracking/eta.js';
import { publishOrderEvent } from '../tracking/bus.js';

/** Replay keeps the last 600 positions of each order's ride, for 24 hours. */
const PATH_MAX_POINTS = 600;
const PATH_TTL_SEC = 24 * 3600;

/** The rider's route while carrying this order: [{ t, lat, lng }], oldest first. */
export async function getOrderPath(orderId: string): Promise<{ t: number; lat: number; lng: number }[]> {
  const raw = await redis.lrange(keys.orderPath(orderId), 0, -1);
  return raw.map((r) => { const [t, lat, lng] = JSON.parse(r); return { t, lat, lng }; });
}

export interface Ping extends Point { speed_kmh?: number; heading?: number; accuracy_m?: number }

/**
 * Hot path, called every 5s per rider. Zero Postgres writes in the steady state:
 * one Redis pipeline (GEOADD + HSET + ZADD + SADD) = one round trip.
 * Postgres is touched only when the rider flips offline -> online.
 */
export async function ingestPing(riderId: string, p: Ping): Promise<{ online: boolean; became_online: boolean }> {
  const now = Date.now();
  const res = await redis
    .multi()
    .geoadd(keys.geo, p.lng, p.lat, riderId)
    .hset(keys.riderLoc(riderId), {
      lat: p.lat, lng: p.lng, ts: now,
      speed: p.speed_kmh ?? '', heading: p.heading ?? '',
    })
    .pexpire(keys.riderLoc(riderId), config.riderOfflineSec * 1000 * 10)
    .zadd(keys.lastSeen, now, riderId)
    .sadd('riders:online', riderId)
    .smembers(keys.riderOrders(riderId))
    .exec();

  const becameOnline = Number(res?.[4]?.[1] ?? 0) === 1;
  if (becameOnline) {
    await q('UPDATE riders SET online=true, last_seen_at=now() WHERE id=$1', [riderId]);
  }
  const orderIds = (res?.[5]?.[1] as string[]) ?? [];
  if (orderIds.length) await fanOutLocation(riderId, p, orderIds);
  return { online: true, became_online: becameOnline };
}

/** Push the new position + recomputed ETA to every order this rider is carrying. */
async function fanOutLocation(riderId: string, p: Ping, orderIds: string[]) {
  // same round trip: read each order's cached geo and append this ping to its replay path
  const point = JSON.stringify([Date.now(), Math.round(p.lat * 1e6) / 1e6, Math.round(p.lng * 1e6) / 1e6]);
  const pipe = redis.pipeline();
  for (const id of orderIds) {
    pipe.hgetall(`order:${id}:geo`);
    pipe.rpush(keys.orderPath(id), point).ltrim(keys.orderPath(id), -PATH_MAX_POINTS, -1).expire(keys.orderPath(id), PATH_TTL_SEC);
  }
  const res = (await pipe.exec()) ?? [];
  await Promise.all(orderIds.map(async (id, i) => {
    const g = res[i * 4]?.[1] as Record<string, string> | undefined;
    if (!g || !g.status) return;
    const eta = computeEta({
      status: g.status,
      pickup: { lat: +g.plat, lng: +g.plng },
      dropoff: { lat: +g.dlat, lng: +g.dlng },
      rider: p,
      riderSpeedKmh: p.speed_kmh,
    });
    await publishOrderEvent({ type: 'location', order_id: id, rider_id: riderId, rider: { lat: p.lat, lng: p.lng, heading: p.heading ?? null }, eta });
  }));
}

/** Small per-order cache so the ping hot path never queries Postgres. */
export async function cacheOrderGeo(o: any) {
  await redis.hset(`order:${o.id}:geo`, {
    status: o.status, plat: o.pickup_lat, plng: o.pickup_lng, dlat: o.drop_lat, dlng: o.drop_lng,
  });
  await redis.expire(`order:${o.id}:geo`, 6 * 3600);
}

export async function getRiderLocation(riderId: string): Promise<(Point & { ts: number; speed_kmh: number | null }) | null> {
  const h = await redis.hgetall(keys.riderLoc(riderId));
  if (!h || !h.lat) return null;
  return { lat: +h.lat, lng: +h.lng, ts: +h.ts, speed_kmh: h.speed ? +h.speed : null };
}

export async function isOnline(riderId: string): Promise<boolean> {
  const s = await redis.zscore(keys.lastSeen, riderId);
  return !!s && Date.now() - Number(s) < config.riderOfflineSec * 1000;
}

/**
 * Atomic per-rider check-and-remove: a rider who pings between the scan and the removal stays online.
 */
const SWEEP_LUA = `
local removed = {}
for i, id in ipairs(ARGV) do
  if i > 1 then
    local s = redis.call('ZSCORE', KEYS[2], id)
    if s and tonumber(s) <= tonumber(ARGV[1]) then
      redis.call('ZREM', KEYS[1], id)
      redis.call('ZREM', KEYS[2], id)
      redis.call('SREM', KEYS[3], id)
      table.insert(removed, id)
    end
  end
end
return removed`;

/** Riders silent for RIDER_OFFLINE_SECONDS leave the GEO index: they can never be offered work. */
export async function sweepOffline(): Promise<string[]> {
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  const stale = await redis.zrangebyscore(keys.lastSeen, '-inf', cutoff, 'LIMIT', 0, 5000);
  if (!stale.length) return [];
  const removed = (await redis.eval(SWEEP_LUA, 3, keys.geo, keys.lastSeen, 'riders:online', String(cutoff), ...stale)) as string[];
  if (removed.length) await q('UPDATE riders SET online=false WHERE id = ANY($1::uuid[])', [removed]);
  return removed;
}
