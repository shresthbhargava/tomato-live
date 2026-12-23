import { createHash } from 'node:crypto';
import { q, withTx, type Tx } from '../../db.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../errors.js';
import { jitter, isValidPoint, type Point } from '../../lib/geo.js';
import { keys, redis } from '../../redis.js';
import type { Principal } from '../auth/auth.js';
import { enqueueDispatch } from '../dispatch/queue.js';
import { cacheOrderGeo } from '../riders/location.js';
import { trackAwaiting, untrackAwaiting } from '../dispatch/sweeps.js';
import { publishOrderEvent } from '../tracking/bus.js';
import { checkTransition, type OrderStatus } from './stateMachine.js';
import { orderJson } from './serialize.js';

export interface Item { name: string; price: number; qty: number }

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableStringify((v as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Accepts the documented shape plus a few common aliases so clients are not brittle. */
export function normalizeCreateBody(body: any): { restaurantId: string; items: Item[]; dropoff?: Point } {
  if (!body || typeof body !== 'object') throw badRequest('Body must be a JSON object');
  const restaurantId = body.restaurant_id ?? body.restaurantId;
  if (typeof restaurantId !== 'string' || !/^[0-9a-f-]{36}$/i.test(restaurantId)) {
    throw badRequest('restaurant_id must be a UUID', { field: 'restaurant_id' });
  }
  let items: Item[];
  if (body.items !== undefined) {
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
      throw badRequest('items must be a non-empty array (max 50)', { field: 'items' });
    }
    items = body.items.map((it: any, i: number) => {
      const name = it?.name ?? it?.item ?? `item-${i + 1}`;
      const price = Number(it?.price ?? it?.unit_price);
      const qty = it?.qty ?? it?.quantity ?? 1;
      if (typeof name !== 'string' || name.length > 200) throw badRequest(`items[${i}].name invalid`);
      if (!Number.isFinite(price) || price < 0 || price > 100000) throw badRequest(`items[${i}].price must be a number between 0 and 100000`);
      if (!Number.isInteger(qty) || qty < 1 || qty > 100) throw badRequest(`items[${i}].qty must be an integer 1..100`);
      return { name, price: Math.round(price * 100) / 100, qty };
    });
  } else if (body.total !== undefined || body.amount !== undefined) {
    const t = Number(body.total ?? body.amount);
    if (!Number.isFinite(t) || t <= 0 || t > 1000000) throw badRequest('total must be a positive number');
    items = [{ name: 'Order', price: Math.round(t * 100) / 100, qty: 1 }];
  } else {
    items = [{ name: 'Thali', price: 249, qty: 1 }];
  }
  if (items.reduce((s, it) => s + it.price * it.qty, 0) <= 0) throw badRequest('Order total must be greater than 0', { field: 'items' });
  const d = body.dropoff ?? body.delivery_location ?? body.delivery ?? body.drop ?? body.location;
  let dropoff: Point | undefined;
  if (d !== undefined) {
    if (!isValidPoint(d)) throw badRequest('dropoff must be {lat, lng}', { field: 'dropoff' });
    dropoff = { lat: d.lat, lng: d.lng };
  }
  return { restaurantId, items, dropoff };
}

export async function createOrder(user: Principal, idemKey: string, rawBody: any): Promise<{ order: any; replayed: boolean }> {
  const body = normalizeCreateBody(rawBody);
  const requestHash = createHash('sha256').update(stableStringify(rawBody ?? {})).digest('hex');

  const res = await withTx(async (c) => {
    // Claim the key first. A concurrent request with the same key blocks on the PK until we commit,
    // then sees the conflict and reads our order: exactly one order per (customer, key).
    const claim = await c.query(
      `INSERT INTO idempotency_keys(customer_id, key, request_hash) VALUES ($1,$2,$3)
       ON CONFLICT (customer_id, key) DO NOTHING RETURNING key`,
      [user.id, idemKey, requestHash],
    );
    if (claim.rowCount === 0) {
      const ex = (await c.query('SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id=$1 AND key=$2', [user.id, idemKey])).rows[0];
      if (ex.request_hash !== requestHash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request body');
      }
      const o = (await c.query('SELECT * FROM orders WHERE id=$1', [ex.order_id])).rows[0];
      return { order: o, replayed: true };
    }
    const r = (await c.query('SELECT id, lat, lng FROM restaurants WHERE id=$1', [body.restaurantId])).rows[0];
    if (!r) throw notFound('Restaurant');
    const drop = body.dropoff ?? jitter({ lat: r.lat, lng: r.lng }, 3);
    const total = Math.round(body.items.reduce((s, it) => s + it.price * it.qty, 0) * 100) / 100;
    const o = (await c.query(
      `INSERT INTO orders(customer_id, restaurant_id, status, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng)
       VALUES ($1,$2,'PLACED',$3,$4,$5,$6,$7,$8) RETURNING *`,
      [user.id, r.id, JSON.stringify(body.items), total, r.lat, r.lng, drop.lat, drop.lng],
    )).rows[0];
    await c.query('UPDATE idempotency_keys SET order_id=$1 WHERE customer_id=$2 AND key=$3', [o.id, user.id, idemKey]);
    await logEvent(c, o.id, 'ORDER_PLACED', null, 'PLACED', user, { total });
    return { order: o, replayed: false };
  });
  if (!res.replayed) await publishOrderEvent({ type: 'status', order_id: res.order.id, status: 'PLACED' });
  return { order: orderJson(res.order), replayed: res.replayed };
}

export async function logEvent(c: Tx, orderId: string, type: string, from: string | null, to: string | null, actor: Principal | null, data?: unknown) {
  await c.query(
    'INSERT INTO order_events(order_id, type, from_status, to_status, actor_role, actor_id, data) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [orderId, type, from, to, actor?.role ?? 'system', actor?.id ?? null, data ? JSON.stringify(data) : null],
  );
}

export async function getOrderRow(id: string): Promise<any> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Order');
  const o = (await q('SELECT * FROM orders WHERE id=$1', [id]))[0];
  if (!o) throw notFound('Order');
  return o;
}

/** Who may read an order: its customer, its restaurant, its assigned rider, admins. */
export function assertCanView(user: Principal, o: any) {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && o.customer_id === user.id) return;
  if (user.role === 'restaurant' && o.restaurant_id === user.id) return;
  if (user.role === 'rider' && o.rider_id === user.id) return;
  throw notFound('Order'); // do not leak existence
}

const TS_COL: Partial<Record<OrderStatus, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

export async function updateStatus(user: Principal, orderId: string, to: OrderStatus, reason?: string) {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw notFound('Order');
  const result = await withTx(async (c) => {
    // Row lock serializes every writer of this order (status changes, accepts, payments).
    const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
    if (!o) throw notFound('Order');
    // ownership
    if (user.role === 'customer' && o.customer_id !== user.id) throw notFound('Order');
    if (user.role === 'restaurant' && o.restaurant_id !== user.id) throw notFound('Order');
    if (user.role === 'rider' && o.rider_id !== user.id) throw forbidden('Only the assigned rider can update this order');

    const chk = checkTransition(o.status, to, user.role);
    if (!chk.ok) throw conflict(chk.code, chk.message, { from: o.status, to });
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'Order cannot be accepted until payment has succeeded', { payment_status: o.payment_status });
    }
    if (to === 'PICKED_UP' && !o.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'Order has no assigned rider yet');

    const sets = ['status=$2', 'updated_at=now()'];
    const params: unknown[] = [orderId, to];
    const col = TS_COL[to];
    if (col) sets.push(`${col}=now()`);
    if (to === 'CANCELLED') {
      params.push(reason ?? `cancelled by ${user.role}`);
      sets.push(`cancel_reason=$${params.length}`);
      if (o.payment_status === 'PAID') sets.push(`payment_status='REFUND_PENDING'`);
      await c.query(`UPDATE offers SET status='CANCELLED', responded_at=now() WHERE order_id=$1 AND status='PENDING'`, [orderId]);
    }
    const upd = (await c.query(`UPDATE orders SET ${sets.join(', ')} WHERE id=$1 RETURNING *`, params)).rows[0];
    // free rider capacity when the order leaves the rider's hands
    if ((to === 'DELIVERED' || to === 'CANCELLED') && o.rider_id) {
      await c.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id=$1', [o.rider_id]);
    }
    await logEvent(c, orderId, 'STATUS_CHANGED', o.status, to, user, reason ? { reason } : undefined);
    return { before: o, after: upd };
  });

  const { after } = result;
  if ((to === 'DELIVERED' || to === 'CANCELLED') && after.rider_id) {
    await redis.srem(keys.riderOrders(after.rider_id), orderId);
  }
  if (after.rider_id && to === 'PICKED_UP') await cacheOrderGeo(after);
  await publishOrderEvent({ type: 'status', order_id: orderId, status: to });
  if (to === 'READY') {
    await trackAwaiting(orderId);
    await enqueueDispatch(orderId, 'ready');
  }
  if (to === 'CANCELLED') await untrackAwaiting(orderId);
  return orderJson(after);
}
