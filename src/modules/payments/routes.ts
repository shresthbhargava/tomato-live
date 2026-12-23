import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { withTx } from '../../db.js';
import { AppError, badRequest } from '../../errors.js';
import { logEvent } from '../orders/service.js';
import { publishOrderEvent } from '../tracking/bus.js';
import { verifySignature } from './signature.js';

export async function paymentRoutes(app: FastifyInstance) {
  app.post('/api/payments/webhook', {
    config: { rawBody: true },
    schema: {
      tags: ['payments'],
      summary: 'Mock payment provider webhook (HMAC-signed, idempotent by event id)',
      headers: { type: 'object', properties: { 'x-signature': { type: 'string', description: 't=<unix>,v1=<hex hmac>' } } },
      body: {
        type: 'object', required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 200 },
          type: { type: 'string' },
          data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } } },
        },
      },
    },
  }, async (req, rep) => {
    // Signature first, on the raw body, before trusting any field.
    const raw = (req as any).rawBody as string;
    const sig = verifySignature(req.headers['x-signature'] as string | undefined, raw, config.webhookSecret, config.webhookToleranceSec);
    if (!sig.ok) throw new AppError(400, sig.code, 'Webhook signature verification failed');

    const ev = req.body as { id: string; type: string; data: { order_id?: string; amount?: number } };
    const orderId = ev.data?.order_id;

    const result = await withTx(async (c) => {
      // Event id is the idempotency key: a replayed event is acknowledged but never re-applied.
      const fresh = await c.query(
        `INSERT INTO payment_events(id, type, order_id, amount, result) VALUES ($1,$2,$3,$4,'PROCESSING')
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [ev.id, ev.type, orderId && /^[0-9a-f-]{36}$/i.test(orderId) ? orderId : null, ev.data?.amount ?? null]);
      if (fresh.rowCount === 0) {
        const prev = (await c.query('SELECT result FROM payment_events WHERE id=$1', [ev.id])).rows[0];
        return { duplicate: true, result: prev.result };
      }
      let outcome: string;
      if (ev.type !== 'payment.succeeded') {
        outcome = 'IGNORED_EVENT_TYPE';
      } else {
        if (!orderId || !/^[0-9a-f-]{36}$/i.test(orderId)) throw badRequest('data.order_id must be a UUID');
        const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
        if (!o) throw new AppError(404, 'NOT_FOUND', 'Order not found');
        const amt = Number(ev.data.amount);
        const total = Number(o.total);
        // accept major units (249.00) or minor units (24900)
        const amountOk = Number.isFinite(amt) && (Math.abs(amt - total) < 0.005 || Math.abs(amt - total * 100) < 0.5);
        if (!amountOk) throw new AppError(400, 'AMOUNT_MISMATCH', `Amount ${amt} does not match order total ${total}`);
        if (o.payment_status === 'PAID') outcome = 'ALREADY_PAID';
        else if (o.status === 'CANCELLED') {
          await c.query(`UPDATE orders SET payment_status='REFUND_PENDING', updated_at=now() WHERE id=$1`, [orderId]);
          outcome = 'ORDER_CANCELLED_REFUND_PENDING';
        } else {
          await c.query(`UPDATE orders SET payment_status='PAID', paid_at=now(), updated_at=now() WHERE id=$1`, [orderId]);
          await logEvent(c, orderId, 'PAYMENT_SUCCEEDED', null, null, null, { event_id: ev.id, amount: amt });
          outcome = 'PAID';
        }
      }
      await c.query('UPDATE payment_events SET result=$2 WHERE id=$1', [ev.id, outcome]);
      return { duplicate: false, result: outcome };
    });

    if (!result.duplicate && result.result === 'PAID' && orderId) {
      await publishOrderEvent({ type: 'payment', order_id: orderId, payment_status: 'PAID' });
    }
    return rep.code(200).send({ received: true, event_id: ev.id, duplicate: result.duplicate, result: result.result });
  });
}
