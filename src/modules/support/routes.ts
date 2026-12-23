import type { FastifyInstance } from 'fastify';
import { q } from '../../db.js';
import { badRequest, notFound } from '../../errors.js';
import { auth } from '../auth/auth.js';
import { assertCanView, getOrderRow } from '../orders/service.js';
import { getSurge } from '../dispatch/dispatcher.js';
import { answerQuestion } from './agent.js';
import { classifyDelay } from './delays.js';

const security = [{ bearerAuth: [] }];

export async function supportRoutes(app: FastifyInstance) {
  app.post('/api/support/ask', {
    onRequest: auth(['customer', 'admin']),
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: {
      tags: ['support'], security,
      summary: 'AI support: "where is my order?" / "why is it late?" answered from real data via tool calls',
      description: 'Tools: get_order_status, get_rider_location, get_order_timeline, classify_delay. If order_id is omitted, the customer\'s most recent order is used. Answers that mention a status contradicting the database are replaced by a deterministic grounded answer.',
      body: { type: 'object', required: ['question'], properties: { question: { type: 'string', minLength: 1, maxLength: 1000 }, order_id: { type: 'string' } } },
    },
  }, async (req) => {
    const { question, order_id } = req.body as { question: string; order_id?: string };
    let order: any;
    if (order_id) {
      order = await getOrderRow(order_id);
      assertCanView(req.user!, order);
    } else {
      if (req.user!.role !== 'customer') throw badRequest('order_id is required for admin');
      order = (await q('SELECT * FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1', [req.user!.id]))[0];
      if (!order) throw notFound('Order');
    }
    return answerQuestion(order, question);
  });

  app.get('/api/ops/delays', {
    onRequest: auth(['admin']),
    schema: { tags: ['ops'], security, summary: 'Classify delay reasons across all active orders (for ops)' },
  }, async () => {
    const rows = await q(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 1000`);
    const items = await Promise.all(rows.map(classifyDelay));
    const by_reason: Record<string, number> = {};
    for (const i of items) by_reason[i.reason] = (by_reason[i.reason] ?? 0) + 1;
    return { active_orders: items.length, late_orders: items.filter((i) => i.is_late).length, by_reason, orders: items.filter((i) => i.reason !== 'ON_TRACK') };
  });

  app.get('/api/ops/surge', {
    onRequest: auth(['admin']),
    schema: { tags: ['ops'], security, summary: 'Current demand/supply ratio used by surge-aware dispatch' },
  }, async () => getSurge());
}
