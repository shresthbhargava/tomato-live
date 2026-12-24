import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { api, boot, city, closeAll, readyOrder, shutdown, until, type Ctx } from './helpers.js';

// Hooks behind the demo console: live city state, duplicate webhook deliveries, and order replay.
let ctx: Ctx; let call: ReturnType<typeof api>;
beforeAll(async () => { ctx = await boot(); call = api(ctx.base); });
afterAll(async () => { await shutdown(ctx); await closeAll(); });

async function actors(near = city(), riders = 2) {
  const r = await call('POST', '/api/eval/actors', { body: { riders, restaurants: 1, customers: 1, near } });
  expect(r.status).toBe(201);
  return { ...r.body, near };
}

describe('demo console hooks', () => {
  it('city state reads demo actors and their pending offer, never other users', async () => {
    const a = await actors();
    const order = await readyOrder(call, a);
    const s = await until(async () => {
      const r = await call('POST', '/api/eval/city', { body: { riders: a.riders.map((x: any) => x.id), restaurants: [a.restaurants[0].id], orders: [order.id] } });
      return r.body.orders[0]?.offer ? r : null;
    });
    expect(s.status).toBe(200);
    expect(s.body.restaurants).toHaveLength(1);
    expect(s.body.riders).toHaveLength(2);
    expect(s.body.riders[0].location).toMatchObject({ lat: expect.any(Number), lng: expect.any(Number) });
    const o = s.body.orders[0];
    expect(o).toMatchObject({ status: 'READY', offers_made: 1, offers_accepted: 0 });
    expect(a.riders.map((x: any) => x.id)).toContain(o.offer.rider_id);
    expect(o.offer.id).toMatch(/^[0-9a-f-]{36}$/);

    // a rider who is not an eval actor (renamed here) is invisible to this hook
    await pool.query(`UPDATE users SET name='real-rider' WHERE id=$1`, [a.riders[1].id]);
    const r = await call('POST', '/api/eval/city', { body: { riders: a.riders.map((x: any) => x.id) } });
    expect(r.body.riders.map((x: any) => x.id)).toEqual([a.riders[0].id]);
  });

  it('applies one payment event once however many copies arrive together', async () => {
    const a = await actors();
    const c = a.customers[0];
    const created = await call('POST', '/api/orders', {
      token: c.token, headers: { 'idempotency-key': randomUUID() },
      body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', price: 120, qty: 1 }] },
    });
    const r = await call('POST', '/api/eval/pay', { token: c.token, body: { order_id: created.body.id, copies: 15 } });
    expect(r.status).toBe(200);
    expect(r.body.deliveries).toHaveLength(15);
    expect(r.body.deliveries.filter((d: any) => d.status === 200 && !d.duplicate)).toHaveLength(1);
    expect(r.body.deliveries.filter((d: any) => d.duplicate)).toHaveLength(14);
    expect(new Set(r.body.deliveries.map((d: any) => d.event_id)).size).toBe(1);
    const o = await call('GET', `/api/orders/${created.body.id}`, { token: c.token });
    expect(o.body.payment_status).toBe('PAID');
  });

  it('replays an order: events in order plus the route its rider pinged while carrying it', async () => {
    const a = await actors(city(), 1);
    const order = await readyOrder(call, a);
    const rider = a.riders[0];
    const offer = await until(async () => (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers[0]);
    expect((await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })).status).toBe(200);
    for (let i = 1; i <= 3; i++) {
      await call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: a.near.lat + i * 0.001, lng: a.near.lng } });
    }
    await call('POST', `/api/orders/${order.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
    await call('POST', `/api/orders/${order.id}/status`, { token: rider.token, body: { status: 'DELIVERED' } });

    const r = await call('GET', `/api/orders/${order.id}/replay`, { token: a.customers[0].token });
    expect(r.status).toBe(200);
    const types = r.body.events.map((e: any) => e.type);
    expect(types[0]).toBe('ORDER_PLACED');
    expect(types).toEqual(expect.arrayContaining(['PAYMENT_SUCCEEDED', 'OFFER_CREATED', 'RIDER_ASSIGNED']));
    expect(r.body.events.at(-1).to_status).toBe('DELIVERED');
    expect(r.body.path).toHaveLength(3);
    expect(r.body.path[2].lat).toBeCloseTo(a.near.lat + 0.003, 5);
    expect(r.body.path[0].t).toBeLessThanOrEqual(r.body.path[2].t);

    // another customer can't replay it
    const other = await actors();
    expect((await call('GET', `/api/orders/${order.id}/replay`, { token: other.customers[0].token })).status).toBe(404);
  });

  it('serves the three console pages and their shared files', async () => {
    for (const [path, type] of [['/', 'text/html'], ['/city', 'text/html'], ['/race', 'text/html'], ['/shared.css', 'text/css'], ['/shared.js', 'text/javascript']]) {
      const res = await fetch(ctx.base + path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toContain(type);
    }
  });
});
