import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { q } from '../src/db.js';
import { keys, redis } from '../src/redis.js';
import { sweepOffline } from '../src/modules/riders/location.js';
import { expireOffer, releaseRiderOrders } from '../src/modules/dispatch/dispatcher.js';
import { sweepRidersOffline } from '../src/modules/dispatch/sweeps.js';
import { api, boot, city, closeAll, readyOrder, shutdown, sleep, until, type Ctx } from './helpers.js';

let ctx: Ctx; let call: ReturnType<typeof api>;
beforeAll(async () => { ctx = await boot(); call = api(ctx.base); });
afterAll(async () => { await shutdown(ctx); await closeAll(); });

const actors = (riders: number, extra: object = {}) =>
  call('POST', '/api/eval/actors', { body: { riders, restaurants: 3, customers: 5, near: city(), rider_capacity: 2, ...extra } }).then((r) => r.body);

async function findOffer(riders: any[], orderId?: string) {
  for (const r of riders) {
    const res = await call('GET', `/api/riders/${r.id}/offers`, { token: r.token });
    const off = res.body.offers.find((o: any) => !orderId || o.order_id === orderId);
    if (off) return { rider: r, offer: off };
  }
  return null;
}

describe('dispatch safety', () => {
  it('DB forbids two pending or two accepted offers for one order', async () => {
    const a = await actors(2);
    const o = await readyOrder(call, a);
    await until(() => findOffer(a.riders, o.id));
    const [r1, r2] = a.riders;
    await expect(q(`INSERT INTO offers(order_id, rider_id, status, attempt, expires_at) VALUES ($1,$2,'PENDING',99, now()+interval '1 min')`, [o.id, r2.id]))
      .rejects.toMatchObject({ code: '23505' });
    await q(`INSERT INTO offers(order_id, rider_id, status, attempt, expires_at) VALUES ($1,$2,'ACCEPTED',98, now())`, [o.id, r1.id]);
    await expect(q(`INSERT INTO offers(order_id, rider_id, status, attempt, expires_at) VALUES ($1,$2,'ACCEPTED',97, now())`, [o.id, r2.id]))
      .rejects.toMatchObject({ code: '23505' });
    await expect(q(`UPDATE riders SET active_orders = capacity + 1 WHERE id=$1`, [r1.id])).rejects.toMatchObject({ code: '23514' });
  });

  it('50 parallel accepts of one offer -> exactly one succeeds', async () => {
    const a = await actors(1);
    const o = await readyOrder(call, a);
    const { rider, offer } = await until(() => findOffer(a.riders, o.id));
    const res = await Promise.all(Array.from({ length: 50 }, () =>
      call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })));
    expect(res.filter((r) => r.status === 200)).toHaveLength(1);
    expect(res.filter((r) => r.status === 409)).toHaveLength(49);
    const [row] = await q('SELECT active_orders FROM riders WHERE id=$1', [rider.id]);
    expect(row.active_orders).toBe(1);
  });

  it('times out after the window, moves to the next rider, and rejects the late accept', async () => {
    const a = await actors(2);
    const o = await readyOrder(call, a);
    const first = await until(() => findOffer(a.riders, o.id));
    // first rider ignores the offer past the TTL (2s in tests)
    const second = await until(async () => {
      const f = await findOffer(a.riders.filter((r: any) => r.id !== first.rider.id), o.id);
      return f;
    }, 15000);
    expect(second.rider.id).not.toBe(first.rider.id);
    const late = await call('POST', `/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, { token: first.rider.token });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');
    const ok = await call('POST', `/api/riders/${second.rider.id}/offers/${second.offer.offer_id}/accept`, { token: second.rider.token });
    expect(ok.status).toBe(200);
  });

  it('never offers beyond capacity', async () => {
    const a = await actors(1, { rider_capacity: 1 });
    const [rider] = a.riders;
    const o1 = await readyOrder(call, a, { restaurant: 0 });
    const o2 = await readyOrder(call, a, { restaurant: 1, customer: 1 });
    const off1 = await until(() => findOffer([rider]));
    await call('POST', `/api/riders/${rider.id}/offers/${off1.offer.offer_id}/accept`, { token: rider.token });
    await sleep(3000);
    const pending = await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    expect(pending.body.offers).toHaveLength(0); // full: no second offer
    const mine = off1.offer.order_id;
    const other = mine === o1.id ? o2.id : o1.id;
    await call('POST', `/api/orders/${mine}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
    await call('POST', `/api/orders/${mine}/status`, { token: rider.token, body: { status: 'DELIVERED' } });
    const off2 = await until(() => findOffer([rider], other), 15000);
    expect(off2.offer.order_id).toBe(other);
  });

  it('riders silent for 60s go offline and get no offers', async () => {
    const a = await actors(1);
    const [rider] = a.riders;
    await redis.zadd(keys.lastSeen, Date.now() - 61_000, rider.id);
    const gone = await sweepOffline();
    expect(gone).toContain(rider.id);
    expect(await redis.zscore(keys.geo, rider.id)).toBeNull();
    const [row] = await q('SELECT online FROM riders WHERE id=$1', [rider.id]);
    expect(row.online).toBe(false);
    const o = await readyOrder(call, a);
    await sleep(2500);
    expect((await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers).toHaveLength(0);
    // a fresh ping brings the rider back and the waiting order is offered
    await call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: o.pickup.lat, lng: o.pickup.lng } });
    await until(() => findOffer([rider], o.id), 15000);
  });

  it('an accepted order whose rider goes offline before pickup moves to another rider', async () => {
    const a = await actors(2);
    const o = await readyOrder(call, a);
    const { rider, offer } = await until(() => findOffer(a.riders, o.id));
    expect((await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })).status).toBe(200);
    const other = a.riders.find((r: any) => r.id !== rider.id);

    // the rider holding it falls silent for over 60 s; the sweep takes them offline
    await redis.zadd(keys.lastSeen, Date.now() - 61_000, rider.id);
    await sweepRidersOffline(expireOffer, releaseRiderOrders);

    const [row] = await q('SELECT rider_id, assigned_at FROM orders WHERE id=$1', [o.id]);
    expect(row).toMatchObject({ rider_id: null, assigned_at: null });
    const [lost] = await q('SELECT active_orders FROM riders WHERE id=$1', [rider.id]);
    expect(lost.active_orders).toBe(0);
    expect(await redis.sismember(keys.riderOrders(rider.id), o.id)).toBe(0);
    const ev = await q(`SELECT data FROM order_events WHERE order_id=$1 AND type='RIDER_UNASSIGNED'`, [o.id]);
    expect(ev).toHaveLength(1);

    // the order is offered to the other rider, who can take it
    const next = await until(() => findOffer([other], o.id), 15000);
    expect((await call('POST', `/api/riders/${other.id}/offers/${next.offer.offer_id}/accept`, { token: other.token })).status).toBe(200);
    const accepted = await q(`SELECT count(*)::int AS n FROM offers WHERE order_id=$1 AND status='ACCEPTED'`, [o.id]);
    expect(accepted[0].n).toBe(1);
    // the old rider can no longer move it
    expect((await call('POST', `/api/orders/${o.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } })).status).toBe(403);
  });

  it('a picked-up order stays with its rider when the rider goes offline', async () => {
    const a = await actors(1);
    const o = await readyOrder(call, a);
    const { rider, offer } = await until(() => findOffer(a.riders, o.id));
    await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
    expect((await call('POST', `/api/orders/${o.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } })).status).toBe(200);
    await redis.zadd(keys.lastSeen, Date.now() - 61_000, rider.id);
    await sweepRidersOffline(expireOffer, releaseRiderOrders);
    const [row] = await q('SELECT rider_id, status FROM orders WHERE id=$1', [o.id]);
    expect(row).toMatchObject({ rider_id: rider.id, status: 'PICKED_UP' });
  });
});

describe('dispatch under load (race)', () => {
  it('40 riders x cap 2, 120 orders, greedy parallel accepts: zero double assignment, capacity never exceeded', async () => {
    const a = await actors(40, { restaurants: 10, customers: 20 });
    const violations: string[] = [];
    let stop = false;

    // invariant monitor
    const monitor = (async () => {
      while (!stop) {
        const over = await q(`SELECT rider_id, count(*)::int n FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP') GROUP BY rider_id HAVING count(*) > 2`);
        if (over.length) violations.push(`over capacity: ${JSON.stringify(over)}`);
        const dbl = await q(`SELECT order_id, count(*)::int n FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING count(*) > 1`);
        if (dbl.length) violations.push(`double accept: ${JSON.stringify(dbl)}`);
        await sleep(150);
      }
    })();

    // rider bots: accept everything they see, in parallel, twice (to provoke races); deliver after a bit
    const bots = a.riders.map(async (r: any) => {
      while (!stop) {
        const offers = (await call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers ?? [];
        await Promise.all(offers.flatMap((o: any) => [0, 1].map(() =>
          call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token }))));
        const mine = (await call('GET', `/api/riders/${r.id}/orders`, { token: r.token })).body.orders ?? [];
        for (const o of mine) {
          if (Math.random() < 0.3) {
            const next = o.status === 'READY' ? 'PICKED_UP' : 'DELIVERED';
            await call('POST', `/api/orders/${o.id}/status`, { token: r.token, body: { status: next } });
          }
        }
        await sleep(200);
      }
    });

    const orders = await Promise.all(Array.from({ length: 120 }, (_, i) =>
      readyOrder(call, a, { restaurant: i % 10, customer: i % 20 })));
    const ids = orders.map((o) => o.id);

    await until(async () => {
      const [{ n }] = await q(`SELECT count(*)::int n FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NOT NULL`, [ids]);
      return n === ids.length;
    }, 90000, 500);
    stop = true;
    await Promise.all([monitor, ...bots]);

    expect(violations).toEqual([]);
    const accepted = await q(`SELECT order_id, count(*)::int n FROM offers WHERE order_id = ANY($1::uuid[]) AND status='ACCEPTED' GROUP BY order_id`, [ids]);
    expect(accepted).toHaveLength(120);
    expect(accepted.every((r: any) => r.n === 1)).toBe(true);
    const mismatch = await q(`SELECT o.id FROM orders o JOIN offers f ON f.order_id=o.id AND f.status='ACCEPTED' WHERE o.id = ANY($1::uuid[]) AND f.rider_id <> o.rider_id`, [ids]);
    expect(mismatch).toHaveLength(0);
    const counters = await q(`SELECT r.id, r.active_orders, (SELECT count(*)::int FROM orders o WHERE o.rider_id=r.id AND o.status IN ('READY','PICKED_UP')) AS real FROM riders r WHERE r.id = ANY($1::uuid[])`, [a.riders.map((r: any) => r.id)]);
    expect(counters.filter((c: any) => c.active_orders !== c.real)).toEqual([]);
  }, 120000);
});
