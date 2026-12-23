import type { FastifyInstance } from 'fastify';
import { auth, signTrackToken, TRACK_TOKEN_TTL_SEC } from '../auth/auth.js';
import { assertCanView, getOrderRow } from '../orders/service.js';
import { orderJson } from '../orders/serialize.js';
import { getRiderLocation } from '../riders/location.js';
import { subscriber, type OrderEvent } from './bus.js';
import { computeEta } from './eta.js';

export async function trackingRoutes(app: FastifyInstance) {
  app.post('/api/orders/:id/track-token', {
    onRequest: auth(),
    schema: {
      tags: ['tracking'], security: [{ bearerAuth: [] }],
      summary: 'Short-lived (10 min) token for this order\'s SSE stream, safe to put in a URL',
      description: 'Use the returned `track_url` with EventSource instead of putting your login token in the URL. The token only opens `/api/orders/{id}/track` for this order and is refused by every other route.',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    },
  }, async (req) => {
    const o = await getOrderRow((req.params as any).id);
    assertCanView(req.user!, o);
    const token = signTrackToken(req.user!, o.id);
    return {
      token, expires_in: TRACK_TOKEN_TTL_SEC,
      expires_at: new Date(Date.now() + TRACK_TOKEN_TTL_SEC * 1000).toISOString(),
      track_url: `/api/orders/${o.id}/track?token=${encodeURIComponent(token)}`,
    };
  });

  app.get('/api/orders/:id/track', {
    onRequest: auth(undefined, { allowQueryToken: true }),
    config: { rateLimit: false },
    schema: {
      tags: ['tracking'],
      summary: 'Server-Sent Events stream: snapshot, status, rider_assigned, location (with eta), payment, dispatch',
      description: 'Auth with `Authorization: Bearer <token>`, or for EventSource (which cannot send headers) `?token=` with a short-lived token from `POST /api/orders/{id}/track-token` (a login token in `?token=` still works but is discouraged: URLs get logged). Heartbeat comment every 15 s. Stream closes after DELIVERED/CANCELLED.',
      params: { type: 'object', properties: { id: { type: 'string' } } },
      querystring: { type: 'object', properties: { token: { type: 'string' } } },
      security: [{ bearerAuth: [] }],
    },
  }, async (req, rep) => {
    const o = await getOrderRow((req.params as any).id);
    assertCanView(req.user!, o);

    rep.hijack();
    const res = rep.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
      'Referrer-Policy': 'no-referrer',
    });
    let seq = 0;
    const send = (event: string, data: unknown) => {
      if (res.writableEnded) return;
      res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    res.write('retry: 3000\n\n');

    // subscribe BEFORE reading the snapshot so nothing between the two is lost
    let closing = false;
    const unsubscribe = await subscriber.on(o.id, (ev: OrderEvent) => {
      send(ev.type, ev);
      if (ev.type === 'status' && (ev.status === 'DELIVERED' || ev.status === 'CANCELLED')) {
        closing = true;
        setTimeout(() => res.end(), 250);
      }
    });

    const fresh = await getOrderRow(o.id);
    const rider = fresh.rider_id ? await getRiderLocation(fresh.rider_id) : null;
    send('snapshot', {
      order: orderJson(fresh),
      rider: rider ? { lat: rider.lat, lng: rider.lng, at: new Date(rider.ts).toISOString() } : null,
      eta: computeEta({ status: fresh.status, pickup: { lat: fresh.pickup_lat, lng: fresh.pickup_lng }, dropoff: { lat: fresh.drop_lat, lng: fresh.drop_lng }, rider, riderSpeedKmh: rider?.speed_kmh }),
    });
    if (!closing && (fresh.status === 'DELIVERED' || fresh.status === 'CANCELLED')) setTimeout(() => res.end(), 250);

    const hb = setInterval(() => { if (!res.writableEnded) res.write(`: hb ${Date.now()}\n\n`); }, 15000);
    const cleanup = () => { clearInterval(hb); void unsubscribe(); };
    res.on('close', cleanup);
  });
}
