import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, boot, city, closeAll, pay, readyOrder, shutdown, signWebhook, until, type Ctx } from './helpers.js';

let ctx: Ctx; let call: ReturnType<typeof api>;
beforeAll(async () => { ctx = await boot(); call = api(ctx.base); });
afterAll(async () => { await shutdown(ctx); await closeAll(); });

const actors = (riders: number, near = city(), extra: object = {}) =>
  call('POST', '/api/eval/actors', { body: { riders, restaurants: 2, customers: 2, near, rider_capacity: 2, ...extra } }).then((r) => r.body);

describe('auth, validation, errors', () => {
  it('requires a token and uses one error format', async () => {
    const r = await call('POST', '/api/orders', { body: {} , headers: { 'idempotency-key': 'x' } });
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
  });
  it('enforces roles', async () => {
    const a = await actors(1);
    const r = await call('POST', '/api/orders', { token: a.riders[0].token, headers: { 'idempotency-key': 'k' }, body: { restaurant_id: a.restaurants[0].id } });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
  });
  it('validates input', async () => {
    const a = await actors(0);
    const r = await call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': 'k1' }, body: { restaurant_id: 'nope' } });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    const r2 = await call('POST', `/api/riders/${a.customers[0].id}/location`, { token: a.customers[0].token, body: { lat: 999, lng: 0 } });
    expect(r2.status).toBe(403);
  });
  it('rate-limits forged tokens by IP: a fake subject does not earn its own bucket', async () => {
    const forge = () => {
      const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: randomUUID(), role: 'customer', iss: 'tomato-live' })}.c2ln`;
    };
    // /api/auth/admin-token (the brute-force target) allows 10/min. Twenty guesses, each with a forged
    // token naming a different subject, must still share one IP bucket and hit 429.
    const res = await Promise.all(Array.from({ length: 20 }, () =>
      call('POST', '/api/auth/admin-token', { token: forge(), headers: { 'x-forwarded-for': '203.0.113.77' }, body: { api_key: 'guess' } })));
    const codes = res.map((r) => r.status);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(10);
    expect(codes.filter((c) => c !== 401 && c !== 429)).toEqual([]);
  });
  it('rejects an order whose total is 0', async () => {
    const a = await actors(0);
    const r = await call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': randomUUID() }, body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Free', price: 0, qty: 1 }] } });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
  });
  it('serves OpenAPI at /docs', async () => {
    const r = await call('GET', '/docs/json');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.paths)).toEqual(expect.arrayContaining(['/api/orders', '/api/orders/{id}/status', '/api/riders/{id}/location', '/api/riders/{id}/offers/{offerId}/accept', '/api/orders/{id}/track', '/api/payments/webhook', '/api/support/ask']));
  });
});

describe('demo checkout hook', () => {
  it('pays only your own order, through the signed webhook', async () => {
    const a = await actors(0);
    const o = await call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': randomUUID() }, body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', price: 120, qty: 1 }] } });
    const stranger = await call('POST', '/api/eval/pay', { token: a.customers[1].token, body: { order_id: o.body.id } });
    expect(stranger.status).toBe(404);
    const paid = await call('POST', '/api/eval/pay', { token: a.customers[0].token, body: { order_id: o.body.id } });
    expect(paid.status).toBe(200);
    expect(paid.body.result).toBe('PAID');
    const got = await call('GET', `/api/orders/${o.body.id}`, { token: a.customers[0].token });
    expect(got.body.payment_status).toBe('PAID');
  });
});

describe('idempotent order creation', () => {
  it('same key + same body -> same order, even when concurrent', async () => {
    const a = await actors(0);
    const key = randomUUID();
    const body = { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', price: 120, qty: 2 }] };
    const results = await Promise.all(Array.from({ length: 10 }, () =>
      call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': key }, body })));
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results[0].body.total).toBe(240);
    expect(results[0].body.status).toBe('PLACED');
  });
  it('same key + different body -> 422', async () => {
    const a = await actors(0);
    const key = randomUUID();
    await call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': key }, body: { restaurant_id: a.restaurants[0].id } });
    const r = await call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': key }, body: { restaurant_id: a.restaurants[1].id } });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
  it('missing key -> 400', async () => {
    const a = await actors(0);
    const r = await call('POST', '/api/orders', { token: a.customers[0].token, body: { restaurant_id: a.restaurants[0].id } });
    expect(r.status).toBe(400);
  });
});

describe('payments webhook', () => {
  it('gates acceptance on payment; rejects forged and replayed webhooks', async () => {
    const a = await actors(0);
    const o = (await call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': randomUUID() }, body: { restaurant_id: a.restaurants[0].id } })).body;

    const early = await call('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('PAYMENT_REQUIRED');

    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    const forged = await call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': signWebhook(raw, undefined, 'whsec_wrong') } });
    expect(forged.status).toBe(400);
    expect(forged.body.error.code).toBe('INVALID_SIGNATURE');

    const tampered = await call('POST', '/api/payments/webhook', { raw: raw.replace(String(o.total), '1'), headers: { 'x-signature': signWebhook(raw) } });
    expect(tampered.status).toBe(400);

    const stale = await call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': signWebhook(raw, Math.floor(Date.now() / 1000) - 3600) } });
    expect(stale.status).toBe(400);
    expect(stale.body.error.code).toBe('TIMESTAMP_OUT_OF_TOLERANCE');

    const unsigned = await call('POST', '/api/payments/webhook', { raw });
    expect(unsigned.status).toBe(400);

    const ok = await call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': signWebhook(raw) } });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ duplicate: false, result: 'PAID' });

    // replay of the same event: acknowledged, not re-applied
    const replay = await call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': signWebhook(raw) } });
    expect(replay.status).toBe(200);
    expect(replay.body.duplicate).toBe(true);
    const events = await call('GET', `/api/orders/${o.id}/events`, { token: a.customers[0].token });
    expect(events.body.events.filter((e: any) => e.type === 'PAYMENT_SUCCEEDED')).toHaveLength(1);

    const accepted = await call('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');
  });
  it('rejects amount mismatch', async () => {
    const a = await actors(0);
    const o = (await call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': randomUUID() }, body: { restaurant_id: a.restaurants[0].id } })).body;
    const r = await pay(call, o.id, o.total + 50);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('AMOUNT_MISMATCH');
  });
});

describe('full lifecycle + state machine over HTTP', () => {
  it('PLACED -> ... -> DELIVERED with dispatch, and rejects illegal moves', async () => {
    const a = await actors(3);
    const o = await readyOrder(call, a);

    const offer = await until(async () => {
      for (const r of a.riders) {
        const res = await call('GET', `/api/riders/${r.id}/offers`, { token: r.token });
        if (res.body.offers.length) return { rider: r, offer: res.body.offers[0] };
      }
      return null;
    });
    expect(offer.offer.order_id).toBe(o.id);

    const other = a.riders.find((r: any) => r.id !== offer.rider.id);
    const steal = await call('POST', `/api/riders/${other.id}/offers/${offer.offer.offer_id}/accept`, { token: other.token });
    expect(steal.status).toBe(404);

    const acc = await call('POST', `/api/riders/${offer.rider.id}/offers/${offer.offer.offer_id}/accept`, { token: offer.rider.token });
    expect(acc.status).toBe(200);
    expect(acc.body.order.rider_id).toBe(offer.rider.id);

    const again = await call('POST', `/api/riders/${offer.rider.id}/offers/${offer.offer.offer_id}/accept`, { token: offer.rider.token });
    expect(again.status).toBe(409);

    const skip = await call('POST', `/api/orders/${o.id}/status`, { token: offer.rider.token, body: { status: 'DELIVERED' } });
    expect(skip.status).toBe(409);
    expect(skip.body.error.code).toBe('ILLEGAL_TRANSITION');

    const wrongRider = await call('POST', `/api/orders/${o.id}/status`, { token: other.token, body: { status: 'PICKED_UP' } });
    expect(wrongRider.status).toBe(403);

    for (const s of ['PICKED_UP', 'DELIVERED']) {
      const u = await call('POST', `/api/orders/${o.id}/status`, { token: offer.rider.token, body: { status: s } });
      expect(u.status).toBe(200);
    }
    const back = await call('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0].token, body: { status: 'READY' } });
    expect(back.status).toBe(409);
    const cancel = await call('POST', `/api/orders/${o.id}/status`, { token: a.customers[0].token, body: { status: 'CANCELLED' } });
    expect(cancel.status).toBe(409);

    const got = await call('GET', `/api/orders/${o.id}`, { token: a.customers[0].token });
    expect(got.body).toMatchObject({ id: o.id, status: 'DELIVERED', total: 199 });
    const notMine = await call('GET', `/api/orders/${o.id}`, { token: a.customers[1].token });
    expect(notMine.status).toBe(404);
  });

  it('customer may cancel only while PLACED', async () => {
    const a = await actors(0);
    const o = (await call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': randomUUID() }, body: { restaurant_id: a.restaurants[0].id } })).body;
    const c = await call('POST', `/api/orders/${o.id}/status`, { token: a.customers[0].token, body: { status: 'CANCELLED' } });
    expect(c.status).toBe(200);
    const o2 = await readyOrder(call, a);
    const c2 = await call('POST', `/api/orders/${o2.id}/status`, { token: a.customers[0].token, body: { status: 'CANCELLED' } });
    expect(c2.status).toBe(409);
    expect(c2.body.error.code).toBe('FORBIDDEN_TRANSITION');
  });
});
