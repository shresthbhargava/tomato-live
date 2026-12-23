import type { FastifyInstance } from 'fastify';
import { createHmac, randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { startWorker, stopWorker } from '../src/modules/dispatch/worker.js';
import { closeQueue } from '../src/modules/dispatch/queue.js';
import { subscriber } from '../src/modules/tracking/bus.js';
import { pool } from '../src/db.js';
import { redis } from '../src/redis.js';

export interface Ctx { app: FastifyInstance; base: string }

export async function boot(): Promise<Ctx> {
  await migrate();
  const app = await buildApp();
  startWorker(() => {});
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address() as any;
  return { app, base: `http://127.0.0.1:${addr.port}` };
}

export async function shutdown(ctx: Ctx) {
  await ctx.app.close();
  await stopWorker();
  await closeQueue();
  await subscriber.close();
}

export async function closeAll() {
  await redis.quit().catch(() => {});
  await pool.end().catch(() => {});
}

export function api(base: string) {
  return async (method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let body: string | undefined;
    if (opts.raw !== undefined) { body = opts.raw; headers['content-type'] = 'application/json'; }
    else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers['content-type'] = 'application/json'; }
    const res = await fetch(base + path, { method, headers, body });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json, headers: res.headers };
  };
}

/** Each test uses its own far-away "city" so GEO searches never see another test's riders. */
export function city() {
  // ~0.5 deg (> 50 km) grid cells, random per call, so runs never share riders with leftovers of earlier runs
  return { lat: -40 + Math.floor(Math.random() * 160) * 0.5, lng: -170 + Math.floor(Math.random() * 680) * 0.5 };
}

export function signWebhook(raw: string, t = Math.floor(Date.now() / 1000), secret = 'whsec_aiopen_r2_test') {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
}

export async function pay(call: ReturnType<typeof api>, orderId: string, amount: number) {
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': signWebhook(raw) } });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 15000, everyMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v as T;
    await sleep(everyMs);
  }
  throw new Error('until(): timed out');
}

/** Create actors, place + pay + accept + mark READY. */
export async function readyOrder(call: ReturnType<typeof api>, actors: any, opts: { key?: string; restaurant?: number; customer?: number } = {}) {
  const r = actors.restaurants[opts.restaurant ?? 0];
  const c = actors.customers[opts.customer ?? 0];
  const created = await call('POST', '/api/orders', {
    token: c.token, headers: { 'idempotency-key': opts.key ?? randomUUID() },
    body: { restaurant_id: r.id, items: [{ name: 'Biryani', price: 199, qty: 1 }] },
  });
  if (created.status !== 201) throw new Error(`create failed ${created.status} ${JSON.stringify(created.body)}`);
  const id = created.body.id;
  const p = await pay(call, id, created.body.total);
  if (p.status !== 200) throw new Error(`pay failed ${JSON.stringify(p.body)}`);
  for (const s of ['ACCEPTED', 'READY']) {
    const u = await call('POST', `/api/orders/${id}/status`, { token: r.token, body: { status: s } });
    if (u.status !== 200) throw new Error(`${s} failed ${JSON.stringify(u.body)}`);
  }
  return created.body;
}
