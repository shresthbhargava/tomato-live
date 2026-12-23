import jwt from 'jsonwebtoken';
import { config } from '../src/config.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, boot, city, closeAll, readyOrder, shutdown, until, type Ctx } from './helpers.js';

let ctx: Ctx; let call: ReturnType<typeof api>;
beforeAll(async () => { ctx = await boot(); call = api(ctx.base); });
afterAll(async () => { await shutdown(ctx); await closeAll(); });

/** Minimal SSE client over fetch. */
async function sse(url: string) {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal });
  const events: { event: string; data: any }[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(chunk)?.[1];
          const data = /^data: (.*)$/m.exec(chunk)?.[1];
          if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
        }
      }
    } catch { /* aborted */ }
  })();
  return { res, events, close: () => ctrl.abort() };
}

describe('short-lived tracking tokens', () => {
  it('open only this order\'s stream, are refused elsewhere, and expire', async () => {
    const a = await call('POST', '/api/eval/actors', { body: { riders: 1, restaurants: 1, customers: 2, near: city(), rider_capacity: 2 } }).then((r) => r.body);
    const cust = a.customers[0];
    const o = await readyOrder(call, a);
    const o2 = await readyOrder(call, a);

    // only someone who can see the order gets a token
    const stranger = await call('POST', `/api/orders/${o.id}/track-token`, { token: a.customers[1].token });
    expect(stranger.status).toBe(404);
    const t = await call('POST', `/api/orders/${o.id}/track-token`, { token: cust.token });
    expect(t.status).toBe(200);
    expect(t.body.expires_in).toBe(600);
    expect(t.body.track_url).toContain(`/api/orders/${o.id}/track?token=`);

    // works for its own order's stream
    const s = await sse(`${ctx.base}${t.body.track_url}`);
    await until(async () => s.events.find((e) => e.event === 'snapshot'));
    expect(s.events[0].data.order.id).toBe(o.id);
    s.close();

    // not for another order, even one the same customer owns
    const wrong = await fetch(`${ctx.base}/api/orders/${o2.id}/track?token=${encodeURIComponent(t.body.token)}`);
    expect(wrong.status).toBe(401);

    // never as a general credential
    const asBearer = await call('GET', `/api/orders/${o.id}`, { token: t.body.token });
    expect(asBearer.status).toBe(401);
    const forOrders = await call('POST', `/api/orders/${o.id}/status`, { token: t.body.token, body: { status: 'CANCELLED' } });
    expect(forOrders.status).toBe(401);

    // expired tokens are refused
    const expired = jwt.sign({ role: 'customer', ord: o.id, exp: Math.floor(Date.now() / 1000) - 5 }, config.jwtSecret,
      { subject: cust.id, issuer: 'tomato-live', audience: 'tomato-live:track' });
    const late = await fetch(`${ctx.base}/api/orders/${o.id}/track?token=${encodeURIComponent(expired)}`);
    expect(late.status).toBe(401);

    // the login token in ?token= still works (backward compatible)
    const legacy = await sse(`${ctx.base}/api/orders/${o.id}/track?token=${cust.token}`);
    await until(async () => legacy.events.find((e) => e.event === 'snapshot'));
    legacy.close();
  });
});

describe('live tracking (SSE)', () => {
  it('streams status, assignment, rider location and a shrinking ETA', async () => {
    const a = await call('POST', '/api/eval/actors', { body: { riders: 1, restaurants: 1, customers: 2, near: city(), rider_capacity: 2 } }).then((r) => r.body);
    const [rider] = a.riders; const cust = a.customers[0];

    const denied = await fetch(`${ctx.base}/api/orders/00000000-0000-0000-0000-000000000000/track`);
    expect(denied.status).toBe(401);

    const o = await readyOrder(call, a);
    const other = await fetch(`${ctx.base}/api/orders/${o.id}/track?token=${a.customers[1].token}`);
    expect(other.status).toBe(404);

    const s = await sse(`${ctx.base}/api/orders/${o.id}/track?token=${cust.token}`);
    expect(s.res.headers.get('content-type')).toContain('text/event-stream');
    await until(async () => s.events.find((e) => e.event === 'snapshot'));
    expect(s.events[0].data.order.status).toBe('READY');

    // offers live 2s in tests: take the next one if we were too slow
    await until(async () => {
      const offer = (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers.find((f: any) => f.order_id === o.id);
      if (!offer) return null;
      const acc = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
      return acc.status === 200;
    });

    await until(async () => s.events.find((e) => e.event === 'rider_assigned'), 5000);

    await call('POST', `/api/orders/${o.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
    await until(async () => s.events.find((e) => e.event === 'status' && e.data.status === 'PICKED_UP'));

    // rider drives from the restaurant toward the customer
    const steps = 4;
    for (let i = 0; i <= steps; i++) {
      const f = i / steps * 0.9;
      await call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: {
        lat: o.pickup.lat + (o.dropoff.lat - o.pickup.lat) * f, lng: o.pickup.lng + (o.dropoff.lng - o.pickup.lng) * f, speed_kmh: 20 } });
    }
    const locs = await until(async () => { const l = s.events.filter((e) => e.event === "location"); return l.length >= steps + 1 ? l : null; });
    const etas = locs.map((l) => l.data.eta.eta_seconds);
    expect(etas[etas.length - 1]).toBeLessThan(etas[0]);
    expect(locs[0].data.rider).toHaveProperty('lat');
    expect(locs[0].data.eta.phase).toBe('to_customer');

    await call('POST', `/api/orders/${o.id}/status`, { token: rider.token, body: { status: 'DELIVERED' } });
    await until(async () => s.events.find((e) => e.event === 'status' && e.data.status === 'DELIVERED'));
    s.close();

    const got = await call('GET', `/api/orders/${o.id}`, { token: cust.token });
    expect(got.body.status).toBe('DELIVERED');
  });
});

describe('AI support (grounded)', () => {
  it('answers from real data via tools and never invents a status', async () => {
    const a = await call('POST', '/api/eval/actors', { body: { riders: 0, restaurants: 1, customers: 1, near: city(), rider_capacity: 2 } }).then((r) => r.body);
    const o = await readyOrder(call, a);
    const r = await call('POST', '/api/support/ask', { token: a.customers[0].token, body: { order_id: o.id, question: 'Where is my order?' } });
    expect(r.status).toBe(200);
    expect(r.body.order_status).toBe('READY');
    expect(r.body.answer.toLowerCase()).toContain('ready');
    expect(r.body.answer.toLowerCase()).not.toContain('delivered');
    expect(r.body.tools_used.map((t: any) => t.name)).toEqual(expect.arrayContaining(['get_order_status', 'classify_delay']));

    const late = await call('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'why is it late?' } });
    expect(late.status).toBe(200);
    expect(late.body.order_id).toBe(o.id);
    expect(late.body.intent).toBe('why_is_it_late');
    expect(late.body.delay.reason).toBeTruthy();

    const admin = (await call('POST', '/api/auth/admin-token', { body: { api_key: 'test-admin-key' } })).body.token;
    const ops = await call('GET', '/api/ops/delays', { token: admin });
    expect(ops.status).toBe(200);
    expect(ops.body).toHaveProperty('by_reason');
    const denied = await call('GET', '/api/ops/delays', { token: a.customers[0].token });
    expect(denied.status).toBe(403);
  });
});
