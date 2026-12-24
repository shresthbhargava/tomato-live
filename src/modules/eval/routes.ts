import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { withTx } from '../../db.js';
import { AppError } from '../../errors.js';
import { jitter } from '../../lib/geo.js';
import { randomUUID } from 'node:crypto';
import { q } from '../../db.js';
import { auth, signToken } from '../auth/auth.js';
import { sign } from '../payments/signature.js';
import { getRiderLocation, ingestPing, isOnline } from '../riders/location.js';
import { getSurge } from '../dispatch/dispatcher.js';

export async function evalRoutes(app: FastifyInstance) {
  app.post('/api/eval/actors', {
    // public while ENABLE_EVAL_HOOKS=true, so keep it throttled: each call can create 1000s of rows
    config: { rateLimit: { max: config.evalRateLimitPerMinute, timeWindow: '1 minute' } },
    schema: {
      tags: ['eval'], summary: 'Test hook: create riders/restaurants/customers near a point (needs ENABLE_EVAL_HOOKS=true)',
      body: {
        type: 'object', required: ['near'],
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 1000, default: 0 },
          restaurants: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
          customers: { type: 'integer', minimum: 0, maximum: 2000, default: 0 },
          near: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } } },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 5, default: 2 },
        },
      },
    },
  }, async (req, rep) => {
    if (!config.enableEvalHooks) throw new AppError(404, 'NOT_FOUND', 'Route not found');
    const b = req.body as { riders: number; restaurants: number; customers: number; near: { lat: number; lng: number }; rider_capacity: number };
    const near = b.near;

    const created = await withTx(async (c) => {
      const mk = async (role: string, n: number) => {
        if (n === 0) return [] as string[];
        const names = Array.from({ length: n }, (_, i) => `eval-${role}-${i + 1}`);
        const r = await c.query(`INSERT INTO users(role, name) SELECT $1, unnest($2::text[]) RETURNING id`, [role, names]);
        return r.rows.map((x: any) => x.id as string);
      };
      const riders = await mk('rider', b.riders);
      const restaurants = await mk('restaurant', b.restaurants);
      const customers = await mk('customer', b.customers);
      if (riders.length) {
        await c.query(`INSERT INTO riders(id, capacity) SELECT unnest($1::uuid[]), $2`, [riders, b.rider_capacity]);
      }
      if (restaurants.length) {
        const pts = restaurants.map(() => jitter(near, 2));
        await c.query(`INSERT INTO restaurants(id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])`,
          [restaurants, pts.map((p) => p.lat), pts.map((p) => p.lng)]);
      }
      return { riders, restaurants, customers };
    });

    // Seed each rider with a first ping near the point so they are dispatchable immediately.
    await Promise.all(created.riders.map((id) => ingestPing(id, jitter(near, 2))));

    return rep.code(201).send({
      riders: created.riders.map((id) => ({ id, token: signToken({ id, role: 'rider' }), capacity: b.rider_capacity })),
      restaurants: created.restaurants.map((id) => ({ id, token: signToken({ id, role: 'restaurant' }) })),
      customers: created.customers.map((id) => ({ id, token: signToken({ id, role: 'customer' }) })),
    });
  });

  // Demo checkout for the web console: a browser must never hold the webhook secret, so the server
  // plays the payment provider. It signs a payment.succeeded event and sends it through the REAL
  // webhook route (signature, tolerance, idempotency all apply). Same ENABLE_EVAL_HOOKS gate.
  app.post('/api/eval/pay', {
    onRequest: auth(['customer']),
    config: { rateLimit: { max: config.evalRateLimitPerMinute, timeWindow: '1 minute' } },
    schema: {
      tags: ['eval'], security: [{ bearerAuth: [] }],
      summary: 'Test hook: pay for your own order through the signed webhook (needs ENABLE_EVAL_HOOKS=true)',
      description: 'copies > 1 delivers the SAME signed event that many times at once, as a provider retrying would; the webhook must apply it exactly once.',
      body: { type: 'object', required: ['order_id'], properties: { order_id: { type: 'string' }, copies: { type: 'integer', minimum: 1, maximum: 25, default: 1 } } },
    },
  }, async (req, rep) => {
    if (!config.enableEvalHooks) throw new AppError(404, 'NOT_FOUND', 'Route not found');
    const { order_id: orderId, copies } = req.body as { order_id: string; copies: number };
    const o = /^[0-9a-f-]{36}$/i.test(orderId) ? (await q('SELECT id, customer_id, total FROM orders WHERE id=$1', [orderId]))[0] : undefined;
    if (!o || o.customer_id !== req.user!.id) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: Number(o.total) } });
    const t = Math.floor(Date.now() / 1000);
    const deliver = () => app.inject({
      method: 'POST', url: '/api/payments/webhook', payload: raw,
      headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sign(config.webhookSecret, t, raw)}` },
    });
    if (copies === 1) {
      const res = await deliver();
      return rep.code(res.statusCode).send(res.json());
    }
    const all = await Promise.all(Array.from({ length: copies }, deliver));
    return rep.send({ copies, deliveries: all.map((r) => ({ status: r.statusCode, ...r.json() })) });
  });

  // One call returns the live state of a demo city for the ops view: only actors the eval hook made
  // (their names start with "eval-"), so this can't be used to read real riders or orders.
  app.post('/api/eval/city', {
    config: { rateLimit: { max: Math.max(config.evalRateLimitPerMinute, 240), timeWindow: '1 minute' } },
    schema: {
      tags: ['eval'], summary: 'Test hook: live state of demo riders, restaurants and orders (needs ENABLE_EVAL_HOOKS=true)',
      body: {
        type: 'object',
        properties: {
          riders: { type: 'array', maxItems: 100, items: { type: 'string', pattern: UUID } },
          restaurants: { type: 'array', maxItems: 50, items: { type: 'string', pattern: UUID } },
          orders: { type: 'array', maxItems: 200, items: { type: 'string', pattern: UUID } },
        },
      },
    },
  }, async (req) => {
    if (!config.enableEvalHooks) throw new AppError(404, 'NOT_FOUND', 'Route not found');
    const b = req.body as { riders?: string[]; restaurants?: string[]; orders?: string[] };
    const riderIds = b.riders ?? [], restIds = b.restaurants ?? [], orderIds = b.orders ?? [];
    const [[clock], riders, restaurants, orders, surge] = await Promise.all([
      q<{ now: Date }>('SELECT now() AS now'), // order timestamps come from this clock, so durations use it too
      riderIds.length ? q<any>(
        `SELECT r.id, r.capacity, r.active_orders FROM riders r JOIN users u ON u.id = r.id
         WHERE r.id = ANY($1::uuid[]) AND u.name LIKE 'eval-%'`, [riderIds]) : [],
      restIds.length ? q<any>(
        `SELECT s.id, s.lat, s.lng FROM restaurants s JOIN users u ON u.id = s.id
         WHERE s.id = ANY($1::uuid[]) AND u.name LIKE 'eval-%'`, [restIds]) : [],
      orderIds.length ? q<any>(
        `SELECT o.id, o.status, o.payment_status, o.rider_id, o.total, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng,
                o.created_at, o.ready_at, o.assigned_at, o.picked_up_at, o.delivered_at,
                (SELECT min(f.created_at) FROM offers f WHERE f.order_id = o.id) AS first_offer_at,
                (SELECT count(*)::int FROM offers f WHERE f.order_id = o.id) AS offers_made,
                (SELECT count(*)::int FROM offers f WHERE f.order_id = o.id AND f.status = 'EXPIRED') AS offers_expired,
                (SELECT count(*)::int FROM offers f WHERE f.order_id = o.id AND f.status = 'ACCEPTED') AS offers_accepted,
                (SELECT json_build_object('id', f.id, 'rider_id', f.rider_id, 'attempt', f.attempt, 'distance_km', f.distance_km, 'batched', f.batched,
                        'expires_in_seconds', greatest(0, ceil(extract(epoch FROM f.expires_at - now()))))
                   FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING' LIMIT 1) AS offer
         FROM orders o JOIN users u ON u.id = o.customer_id
         WHERE o.id = ANY($1::uuid[]) AND u.name LIKE 'eval-%'`, [orderIds]) : [],
      getSurge(),
    ]);
    const locs = riders.length ? await Promise.all(riders.map((r: any) => getRiderLocation(r.id))) : [];
    const online = riders.length ? await Promise.all(riders.map((r: any) => isOnline(r.id))) : [];
    return {
      now: new Date(clock.now).toISOString(),
      surge,
      riders: riders.map((r: any, i: number) => ({ id: r.id, capacity: r.capacity, active_orders: r.active_orders, online: online[i], location: locs[i] ? { lat: locs[i]!.lat, lng: locs[i]!.lng } : null })),
      restaurants: restaurants.map((r: any) => ({ id: r.id, lat: r.lat, lng: r.lng })),
      orders: orders.map((o: any) => ({
        id: o.id, status: o.status, payment_status: o.payment_status, rider_id: o.rider_id, total: Number(o.total),
        pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.drop_lat, lng: o.drop_lng },
        created_at: o.created_at, ready_at: o.ready_at, first_offer_at: o.first_offer_at, assigned_at: o.assigned_at,
        picked_up_at: o.picked_up_at, delivered_at: o.delivered_at,
        offers_made: o.offers_made, offers_expired: o.offers_expired, offers_accepted: o.offers_accepted, offer: o.offer,
      })),
    };
  });
}

const UUID = '^[0-9a-fA-F-]{36}$';
