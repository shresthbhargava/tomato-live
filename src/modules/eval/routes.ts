import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { withTx } from '../../db.js';
import { AppError } from '../../errors.js';
import { jitter } from '../../lib/geo.js';
import { randomUUID } from 'node:crypto';
import { q } from '../../db.js';
import { auth, signToken } from '../auth/auth.js';
import { sign } from '../payments/signature.js';
import { ingestPing } from '../riders/location.js';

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
      body: { type: 'object', required: ['order_id'], properties: { order_id: { type: 'string' } } },
    },
  }, async (req, rep) => {
    if (!config.enableEvalHooks) throw new AppError(404, 'NOT_FOUND', 'Route not found');
    const orderId = (req.body as { order_id: string }).order_id;
    const o = /^[0-9a-f-]{36}$/i.test(orderId) ? (await q('SELECT id, customer_id, total FROM orders WHERE id=$1', [orderId]))[0] : undefined;
    if (!o || o.customer_id !== req.user!.id) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: Number(o.total) } });
    const t = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: 'POST', url: '/api/payments/webhook', payload: raw,
      headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sign(config.webhookSecret, t, raw)}` },
    });
    return rep.code(res.statusCode).send(res.json());
  });
}
