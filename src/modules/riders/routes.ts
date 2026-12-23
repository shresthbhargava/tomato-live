import type { FastifyInstance } from 'fastify';
import { assertSelf, auth } from '../auth/auth.js';
import { notFound } from '../../errors.js';
import { q } from '../../db.js';
import { acceptOffer, listOffers, rejectOffer } from '../dispatch/dispatcher.js';
import { orderJson } from '../orders/serialize.js';
import { ingestPing } from './location.js';

const security = [{ bearerAuth: [] }];
const riderParam = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };
const offerParam = { type: 'object', required: ['id', 'offerId'], properties: { id: { type: 'string' }, offerId: { type: 'string' } } };

async function assertRider(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Rider');
  const r = await q('SELECT 1 FROM riders WHERE id=$1', [id]);
  if (!r.length) throw notFound('Rider');
}

export async function riderRoutes(app: FastifyInstance) {
  app.post('/api/riders/:id/location', {
    onRequest: auth(['rider', 'admin']),
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: {
      tags: ['riders'], summary: 'Location ping (every ~5 s). Stored in Redis GEO; no SQL write in steady state.', security, params: riderParam,
      body: {
        type: 'object', required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 },
          speed_kmh: { type: 'number', minimum: 0, maximum: 200 }, heading: { type: 'number', minimum: 0, maximum: 360 }, accuracy_m: { type: 'number', minimum: 0 },
        },
      },
    },
  }, async (req, rep) => {
    const id = (req.params as any).id;
    assertSelf(req, id);
    if (req.user!.role === 'admin') await assertRider(id);
    const r = await ingestPing(id, req.body as any);
    return rep.code(202).send({ rider_id: id, ...r, received_at: new Date().toISOString() });
  });

  app.get('/api/riders/:id/offers', {
    onRequest: auth(['rider', 'admin']),
    schema: { tags: ['riders'], summary: 'Pending offers for this rider', security, params: riderParam },
  }, async (req) => {
    const id = (req.params as any).id;
    assertSelf(req, id);
    return { offers: await listOffers(id) };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    onRequest: auth(['rider', 'admin']),
    schema: { tags: ['riders'], summary: 'Accept an offer within 30 s. 409 OFFER_EXPIRED after the window.', security, params: offerParam },
  }, async (req) => {
    const { id, offerId } = req.params as any;
    assertSelf(req, id);
    const o = await acceptOffer(id, offerId);
    return { offer_id: offerId, status: 'ACCEPTED', order: orderJson(o) };
  });

  app.post('/api/riders/:id/offers/:offerId/reject', {
    onRequest: auth(['rider', 'admin']),
    schema: { tags: ['riders'], summary: 'Decline an offer; it moves to the next rider immediately', security, params: offerParam },
  }, async (req) => {
    const { id, offerId } = req.params as any;
    assertSelf(req, id);
    return rejectOffer(id, offerId);
  });

  app.get('/api/riders/:id/orders', {
    onRequest: auth(['rider', 'admin']),
    schema: { tags: ['riders'], summary: "Rider's active orders", security, params: riderParam },
  }, async (req) => {
    const id = (req.params as any).id;
    assertSelf(req, id);
    const rows = await q(`SELECT * FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP') ORDER BY assigned_at`, [id]);
    return { orders: rows.map(orderJson) };
  });
}
