import type { FastifyInstance } from 'fastify';
import { badRequest } from '../../errors.js';
import { auth } from '../auth/auth.js';
import { getOrderPath, getRiderLocation } from '../riders/location.js';
import { computeEta } from '../tracking/eta.js';
import { classifyDelay } from '../support/delays.js';
import { orderJson } from './serialize.js';
import { assertCanView, createOrder, getOrderRow, updateStatus } from './service.js';
import { ORDER_STATUSES, type OrderStatus } from './stateMachine.js';
import { q } from '../../db.js';

const point = { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } } };
const security = [{ bearerAuth: [] }];
const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };

export async function orderRoutes(app: FastifyInstance) {
  app.post('/api/orders', {
    onRequest: auth(['customer']),
    schema: {
      tags: ['orders'], summary: 'Place an order (idempotent per Idempotency-Key)', security,
      headers: { type: 'object', required: ['idempotency-key'], properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } } },
      body: {
        type: 'object',
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, price: { type: 'number' }, qty: { type: 'integer', minimum: 1 } } } },
          dropoff: point,
        },
        examples: [{ restaurant_id: '00000000-0000-0000-0000-000000000000', items: [{ name: 'Paneer Tikka', price: 249, qty: 2 }], dropoff: { lat: 12.9716, lng: 77.5946 } }],
      },
      response: { 201: { description: 'Created', type: 'object', additionalProperties: true }, 200: { description: 'Replay of an earlier request with the same key', type: 'object', additionalProperties: true } },
    },
  }, async (req, rep) => {
    const key = String(req.headers['idempotency-key'] ?? '').trim();
    if (!key) throw badRequest('Idempotency-Key header is required');
    const { order, replayed } = await createOrder(req.user!, key, req.body);
    rep.header('Idempotent-Replayed', String(replayed));
    return rep.code(replayed ? 200 : 201).send(order);
  });

  app.get('/api/orders/:id', {
    onRequest: auth(),
    schema: { tags: ['orders'], summary: 'Get an order (with live rider position and ETA)', security, params: idParam },
  }, async (req) => {
    const o = await getOrderRow((req.params as any).id);
    assertCanView(req.user!, o);
    const rider = o.rider_id ? await getRiderLocation(o.rider_id) : null;
    const eta = computeEta({ status: o.status, pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.drop_lat, lng: o.drop_lng }, rider, riderSpeedKmh: rider?.speed_kmh });
    return { ...orderJson(o), rider_location: rider ? { lat: rider.lat, lng: rider.lng, at: new Date(rider.ts).toISOString() } : null, eta };
  });

  app.post('/api/orders/:id/status', {
    onRequest: auth(),
    schema: {
      tags: ['orders'], summary: 'Move an order through the state machine', security, params: idParam,
      description: 'PLACED→ACCEPTED (restaurant, requires payment) → READY (restaurant, triggers dispatch) → PICKED_UP (assigned rider) → DELIVERED (assigned rider). CANCELLED: customer while PLACED; restaurant before pickup; admin any non-terminal state.',
      body: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ORDER_STATUSES }, reason: { type: 'string', maxLength: 500 } } },
    },
  }, async (req) => {
    const { status, reason } = req.body as { status: OrderStatus; reason?: string };
    return updateStatus(req.user!, (req.params as any).id, status, reason);
  });

  app.get('/api/orders/:id/events', {
    onRequest: auth(),
    schema: { tags: ['orders'], summary: 'Order audit timeline', security, params: idParam },
  }, async (req) => {
    const o = await getOrderRow((req.params as any).id);
    assertCanView(req.user!, o);
    const events = await q('SELECT type, from_status, to_status, actor_role, data, created_at FROM order_events WHERE order_id=$1 ORDER BY id', [o.id]);
    return { events };
  });

  app.get('/api/orders/:id/replay', {
    onRequest: auth(),
    schema: {
      tags: ['orders'], security, params: idParam, summary: 'Replay an order: its event timeline plus the rider route',
      description: 'The route is recorded from rider pings while the rider carries the order, kept for 24 hours (last 600 points).',
    },
  }, async (req) => {
    const o = await getOrderRow((req.params as any).id);
    assertCanView(req.user!, o);
    const [events, path] = await Promise.all([
      q('SELECT type, from_status, to_status, actor_role, data, created_at FROM order_events WHERE order_id=$1 ORDER BY id', [o.id]),
      getOrderPath(o.id),
    ]);
    return {
      order: { id: o.id, status: o.status, rider_id: o.rider_id, pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.drop_lat, lng: o.drop_lng } },
      events, path,
    };
  });

  app.get('/api/orders/:id/delay', {
    onRequest: auth(),
    schema: { tags: ['support'], summary: 'Delay classification for one order', security, params: idParam },
  }, async (req) => {
    const o = await getOrderRow((req.params as any).id);
    assertCanView(req.user!, o);
    return classifyDelay(o);
  });
}
