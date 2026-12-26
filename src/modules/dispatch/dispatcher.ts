import { config } from '../../config.js';
import { q, withTx } from '../../db.js';
import { AppError, conflict, notFound } from '../../errors.js';
import { haversineKm } from '../../lib/geo.js';
import { keys, redis } from '../../redis.js';
import { logEvent } from '../orders/service.js';
import { cacheOrderGeo } from '../riders/location.js';
import { publishOrderEvent } from '../tracking/bus.js';
import { enqueueDispatch, scheduleOfferExpiry } from './queue.js';
import { trackAwaiting, trackPendingOffer, untrackAwaiting, untrackOffer } from './sweeps.js';

export const retryKey = (orderId: string) => `dispatch:retry:${orderId}`;

const RETRY_NO_RIDER_MS = 3000;
const RETRY_MAX_MS = 60_000;
/** 3 s for the first 10 empty searches, then doubling every 5 more, capped at 60 s. */
export function retryDelayMs(attempts: number): number {
  if (attempts < 10) return RETRY_NO_RIDER_MS;
  return Math.min(RETRY_MAX_MS, RETRY_NO_RIDER_MS * 2 ** (Math.floor((attempts - 10) / 5) + 1));
}
const BATCH_PICKUP_KM = 0.6;   // second order picked up within 600 m of the first
const BATCH_DROP_KM = 2.5;     // ...and dropped within 2.5 km of the first drop
const BATCH_BONUS_KM = 2.0;    // treated as if the rider were this much closer

// ---------- surge ----------
let surgeCache: { at: number; value: Surge } | null = null;
export interface Surge { waiting_orders: number; free_riders: number; factor: number; level: 'normal' | 'busy' | 'surge' }

/** demand / supply in the city; drives a wider search radius and stronger batching when riders are scarce. */
export async function getSurge(): Promise<Surge> {
  if (surgeCache && Date.now() - surgeCache.at < 3000) return surgeCache.value;
  const [{ waiting }] = await q<{ waiting: number }>(`SELECT count(*)::int AS waiting FROM orders WHERE status='READY' AND rider_id IS NULL`);
  const online = await redis.smembers('riders:online');
  let free = 0;
  if (online.length) {
    const [{ n }] = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM riders r WHERE r.id = ANY($1::uuid[]) AND r.active_orders < r.capacity`, [online]);
    free = n;
  }
  const factor = Math.round((waiting / Math.max(1, free)) * 100) / 100;
  const value: Surge = { waiting_orders: waiting, free_riders: free, factor, level: factor >= 1.5 ? 'surge' : factor >= 0.8 ? 'busy' : 'normal' };
  surgeCache = { at: Date.now(), value };
  return value;
}

function radiusFor(attempts: number, surge: Surge): number {
  const steps = Math.floor(attempts / 3); // widen every 3 failed offers
  let r = config.dispatchRadiusKm * (1 + 0.5 * steps);
  if (surge.level === 'surge') r *= 1.5;
  return Math.min(r, config.dispatchMaxRadiusKm);
}

interface Candidate { riderId: string; distKm: number; score: number; batched: boolean }

async function findCandidates(order: any, radiusKm: number, surge: Surge): Promise<Candidate[]> {
  const raw = (await redis.call(
    'GEOSEARCH', keys.geo, 'FROMLONLAT', order.pickup_lng, order.pickup_lat,
    'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 40, 'WITHDIST',
  )) as [string, string][];
  if (!raw.length) return [];
  const ids = raw.map((r) => r[0]);
  // freshness double check (sweeper runs every few seconds)
  const scores = await redis.zmscore(keys.lastSeen, ...ids);
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  const fresh = raw.filter((_, i) => scores[i] !== null && Number(scores[i]) > cutoff);
  if (!fresh.length) return [];

  // riders this order was already offered to: tried last (oldest offer first), untried riders first
  const triedRows = await q<{ rider_id: string; last: Date }>(
    `SELECT rider_id, max(created_at) AS last FROM offers WHERE order_id=$1 GROUP BY rider_id`, [order.id]);
  const tried = new Map(triedRows.map((r) => [r.rider_id, new Date(r.last).getTime()]));

  // batching: riders already carrying an un-picked order on a compatible route
  const freshIds = fresh.map((r) => r[0]);
  const carrying = await q<any>(
    `SELECT rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders
     WHERE rider_id = ANY($1::uuid[]) AND status = 'READY'`, [freshIds]);
  const batchable = new Set<string>();
  for (const c of carrying) {
    const dp = haversineKm({ lat: c.pickup_lat, lng: c.pickup_lng }, { lat: order.pickup_lat, lng: order.pickup_lng });
    const dd = haversineKm({ lat: c.drop_lat, lng: c.drop_lng }, { lat: order.drop_lat, lng: order.drop_lng });
    if (dp <= BATCH_PICKUP_KM && dd <= BATCH_DROP_KM) batchable.add(c.rider_id);
  }
  const bonus = surge.level === 'surge' ? BATCH_BONUS_KM * 1.5 : BATCH_BONUS_KM;
  const scored = fresh.map(([id, d]) => {
    const distKm = Number(d);
    const batched = batchable.has(id);
    return { riderId: id, distKm, batched, score: distKm - (batched ? bonus : 0) };
  });
  const untried = scored.filter((c) => !tried.has(c.riderId)).sort((a, b) => a.score - b.score);
  const retry = scored.filter((c) => tried.has(c.riderId)).sort((a, b) => tried.get(a.riderId)! - tried.get(b.riderId)!);
  return [...untried, ...retry];
}

/**
 * Worker job: offer a READY order to the best available rider.
 * Safety does not come from the queue (jobs can run twice or in parallel) but from:
 *   1. order row lock (FOR UPDATE) + re-check of status / rider_id / pending offer,
 *   2. rider row lock (FOR UPDATE SKIP LOCKED) + capacity check counting pending offers,
 *   3. unique partial index "one PENDING offer per order".
 */
export async function dispatchOrder(orderId: string, reason = 'ready'): Promise<'offered' | 'skipped' | 'no_rider'> {
  // a retry job owns the order's retry chain: release the marker so it can schedule the next one
  if (reason === 'retry') await redis.del(retryKey(orderId));
  const o = (await q('SELECT * FROM orders WHERE id=$1', [orderId]))[0];
  if (!o || o.status !== 'READY' || o.rider_id) return 'skipped';
  const pending = await q(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId]);
  if (pending.length) return 'skipped';

  const surge = await getSurge();
  const radius = radiusFor(o.dispatch_attempts, surge);
  const cands = await findCandidates(o, radius, surge);

  if (cands.length) {
    const offer = await withTx(async (c) => {
      const ord = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
      if (!ord || ord.status !== 'READY' || ord.rider_id) return null;
      const p = await c.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId]);
      if (p.rowCount) return null;
      for (const cand of cands) {
        // SKIP LOCKED: if another dispatcher is deciding about this rider right now, try the next one
        const r = (await c.query(
          `SELECT r.id, r.capacity, r.active_orders,
                  (SELECT count(*)::int FROM offers WHERE rider_id=r.id AND status='PENDING') AS pending
           FROM riders r WHERE r.id=$1 FOR UPDATE SKIP LOCKED`, [cand.riderId])).rows[0];
        if (!r) continue;
        if (r.active_orders + r.pending >= r.capacity) continue;
        const ins = (await c.query(
          `INSERT INTO offers(order_id, rider_id, status, attempt, distance_km, batched, expires_at)
           VALUES ($1,$2,'PENDING',$3,$4,$5, now() + make_interval(secs => $6)) RETURNING *`,
          [orderId, cand.riderId, ord.dispatch_attempts + 1, cand.distKm, cand.batched, config.offerTtlSec])).rows[0];
        await c.query('UPDATE orders SET dispatch_attempts = dispatch_attempts + 1 WHERE id=$1', [orderId]);
        await logEvent(c, orderId, 'OFFER_CREATED', null, null, null,
          { offer_id: ins.id, rider_id: cand.riderId, distance_km: Math.round(cand.distKm * 100) / 100, batched: cand.batched, radius_km: radius, surge: surge.factor });
        return ins;
      }
      return null;
    });
    if (offer) {
      await trackPendingOffer(offer.id, new Date(offer.expires_at).getTime());
      await scheduleOfferExpiry(offer.id, orderId);
      await publishOrderEvent({ type: 'dispatch', order_id: orderId, state: 'offered', attempt: offer.attempt });
      return 'offered';
    }
  }
  // nobody free nearby: try again shortly (radius widens with attempts).
  // At most one retry chain per order: concurrent triggers (expiry, sweeper, reject) don't multiply it.
  await q('UPDATE orders SET dispatch_attempts = dispatch_attempts + 1 WHERE id=$1 AND status=$2', [orderId, 'READY']);
  const delay = retryDelayMs(o.dispatch_attempts + 1);
  const mine = await redis.set(retryKey(orderId), '1', 'PX', delay * 4, 'NX');
  if (mine) await enqueueDispatch(orderId, 'retry', delay);
  return 'no_rider';
}

/** Delayed job / sweeper: PENDING past its deadline -> EXPIRED, then move to the next rider. */
export async function expireOffer(offerId: string): Promise<boolean> {
  const r = await withTx(async (c) => {
    const row = (await c.query(
      `UPDATE offers SET status='EXPIRED', responded_at=now()
       WHERE id=$1 AND status='PENDING' AND expires_at <= now() + interval '200 milliseconds'
       RETURNING order_id, rider_id`, [offerId])).rows[0];
    if (row) await logEvent(c, row.order_id, 'OFFER_EXPIRED', null, null, null, { offer_id: offerId, rider_id: row.rider_id });
    return row;
  });
  if (r) {
    await untrackOffer(offerId);
    await enqueueDispatch(r.order_id, 'offer_expired');
  }
  return !!r;
}

// ---------- rider-facing offer actions ----------

export async function listOffers(riderId: string) {
  const rows = await q<any>(
    `SELECT f.id, f.order_id, f.expires_at, f.distance_km, f.batched, f.created_at,
            o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng, o.total
     FROM offers f JOIN orders o ON o.id=f.order_id
     WHERE f.rider_id=$1 AND f.status='PENDING' AND f.expires_at > now()
     ORDER BY f.created_at`, [riderId]);
  return rows.map((r) => ({
    offer_id: r.id, order_id: r.order_id, expires_at: r.expires_at,
    expires_in_seconds: Math.max(0, Math.round((new Date(r.expires_at).getTime() - Date.now()) / 1000)),
    distance_km: r.distance_km === null ? null : Math.round(r.distance_km * 100) / 100,
    batched: r.batched,
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng }, dropoff: { lat: r.drop_lat, lng: r.drop_lng },
  }));
}

/**
 * Accept. Lock order: ORDER -> OFFER -> RIDER (same order as every other writer, so no deadlocks).
 * Each guard is re-checked under lock; the conditional UPDATE on orders plus the unique
 * "one ACCEPTED offer per order" index plus the riders capacity CHECK are the last lines of defence.
 */
export async function acceptOffer(riderId: string, offerId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw notFound('Offer');
  const peek = (await q<{ order_id: string; rider_id: string }>('SELECT order_id, rider_id FROM offers WHERE id=$1', [offerId]))[0];
  if (!peek || peek.rider_id !== riderId) throw notFound('Offer');

  let lateExpired = false;
  let unavailable: string | null = null;
  let out: any;
  try {
    out = await withTx(async (c) => {
      const ord = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [peek.order_id])).rows[0];
      // expired is computed by the DB clock, the same clock that set expires_at and lists offers
      const off = (await c.query('SELECT *, (expires_at <= now()) AS expired FROM offers WHERE id=$1 FOR UPDATE', [offerId])).rows[0];
      if (off.status !== 'PENDING') {
        throw conflict(off.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING',
          `Offer is ${off.status.toLowerCase()}`, { offer_status: off.status });
      }
      if (off.expired) {
        // accepted after the 30s window but before the expiry job ran: expire it now, reject the accept
        await c.query(`UPDATE offers SET status='EXPIRED', responded_at=now() WHERE id=$1`, [offerId]);
        await logEvent(c, ord.id, 'OFFER_EXPIRED', null, null, null, { offer_id: offerId, rider_id: riderId, late_accept: true });
        lateExpired = true;
        return null;
      }
      if (ord.status !== 'READY' || ord.rider_id) {
        // commit the cancellation (a throw here would roll it back), then refuse outside the transaction
        await c.query(`UPDATE offers SET status='CANCELLED', responded_at=now() WHERE id=$1`, [offerId]);
        unavailable = ord.status;
        return null;
      }
      const r = (await c.query('SELECT capacity, active_orders FROM riders WHERE id=$1 FOR UPDATE', [riderId])).rows[0];
      if (r.active_orders >= r.capacity) {
        throw conflict('RIDER_AT_CAPACITY', `Rider already carries ${r.active_orders}/${r.capacity} orders`);
      }
      await c.query(`UPDATE offers SET status='ACCEPTED', responded_at=now() WHERE id=$1`, [offerId]);
      const upd = await c.query(
        `UPDATE orders SET rider_id=$2, assigned_at=now(), updated_at=now()
         WHERE id=$1 AND rider_id IS NULL AND status='READY' RETURNING *`, [ord.id, riderId]);
      if (upd.rowCount !== 1) throw conflict('ORDER_NOT_AVAILABLE', 'Order is no longer available');
      await c.query('UPDATE riders SET active_orders = active_orders + 1 WHERE id=$1', [riderId]);
      await logEvent(c, ord.id, 'RIDER_ASSIGNED', null, null, { id: riderId, role: 'rider' }, { offer_id: offerId });
      return upd.rows[0];
    });
  } catch (e: any) {
    // capacity CHECK / unique index violations surface as clean conflicts
    if (e?.code === '23514') throw conflict('RIDER_AT_CAPACITY', 'Rider is at capacity');
    if (e?.code === '23505') throw conflict('ORDER_NOT_AVAILABLE', 'Order already assigned');
    if (e?.code === '40P01') throw new AppError(409, 'CONCURRENT_UPDATE', 'Concurrent update, retry');
    throw e;
  }
  if (unavailable !== null) {
    await untrackOffer(offerId);
    throw conflict('ORDER_NOT_AVAILABLE', 'Order is no longer available', { order_status: unavailable });
  }
  if (lateExpired) {
    await enqueueDispatch(peek.order_id, 'late_accept');
    throw conflict('OFFER_EXPIRED', `Offer expired: accept window is ${config.offerTtlSec}s`);
  }
  await redis.sadd(keys.riderOrders(riderId), out.id);
  await untrackOffer(offerId);
  await untrackAwaiting(out.id);
  await cacheOrderGeo(out);
  await publishOrderEvent({ type: 'rider_assigned', order_id: out.id, rider_id: riderId });
  return out;
}

/**
 * Riders who went offline give back the orders they accepted but haven't picked up, so those orders
 * go to the next rider instead of waiting forever. Picked-up orders stay with the rider (the food is
 * with them); the delay classifier reports those as RIDER_SIGNAL_LOST.
 * Same lock order as accept: ORDER -> OFFER -> RIDER, one transaction per order.
 */
export async function releaseRiderOrders(riderIds: string[]): Promise<string[]> {
  if (!riderIds.length) return [];
  const held = await q<{ id: string; rider_id: string }>(
    `SELECT id, rider_id FROM orders WHERE rider_id = ANY($1::uuid[]) AND status='READY'`, [riderIds]);
  const released: string[] = [];
  for (const h of held) {
    const ok = await withTx(async (c) => {
      // re-check under lock: the rider may have come back and picked it up in the meantime
      const o = (await c.query(`SELECT id FROM orders WHERE id=$1 AND rider_id=$2 AND status='READY' FOR UPDATE`, [h.id, h.rider_id])).rows[0];
      if (!o) return false;
      await c.query(`UPDATE offers SET status='CANCELLED', responded_at=now() WHERE order_id=$1 AND status='ACCEPTED'`, [h.id]);
      await c.query(`UPDATE orders SET rider_id=NULL, assigned_at=NULL, updated_at=now() WHERE id=$1`, [h.id]);
      await c.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id=$1', [h.rider_id]);
      await logEvent(c, h.id, 'RIDER_UNASSIGNED', null, null, null, { rider_id: h.rider_id, reason: 'rider_offline' });
      return true;
    });
    if (!ok) continue;
    released.push(h.id);
    await redis.srem(keys.riderOrders(h.rider_id), h.id);
    await publishOrderEvent({ type: 'dispatch', order_id: h.id, state: 'rider_lost', rider_id: h.rider_id });
    await trackAwaiting(h.id);
    await enqueueDispatch(h.id, 'rider_offline');
  }
  return released;
}

export async function rejectOffer(riderId: string, offerId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw notFound('Offer');
  const row = (await q<any>(
    `UPDATE offers SET status='REJECTED', responded_at=now() WHERE id=$1 AND rider_id=$2 AND status='PENDING' RETURNING order_id`,
    [offerId, riderId]))[0];
  if (!row) {
    const ex = (await q<any>('SELECT status FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]))[0];
    if (!ex) throw notFound('Offer');
    throw conflict('OFFER_NOT_PENDING', `Offer is ${ex.status.toLowerCase()}`);
  }
  await untrackOffer(offerId);
  await enqueueDispatch(row.order_id, 'rejected');
  return { offer_id: offerId, status: 'REJECTED' };
}

