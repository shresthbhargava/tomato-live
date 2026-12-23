import { q } from '../../db.js';
import { getRiderLocation, isOnline } from '../riders/location.js';
import { computeEta } from '../tracking/eta.js';
import { classifyDelay } from './delays.js';

/** Tool schemas exposed to the model. Every answer must come from these. */
export const TOOL_DEFS = [
  {
    name: 'get_order_status',
    description: 'Get the current status, payment status, total, promised time and status timestamps of an order. Source of truth for order state.',
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_rider_location',
    description: "Get the assigned rider's latest GPS position, how long ago it was received, and the live ETA for the order.",
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_order_timeline',
    description: 'Get the chronological event log for an order: status changes, payment, rider offers sent/expired, assignment.',
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'classify_delay',
    description: 'Classify whether the order is late and why (reason code + evidence) from real order data.',
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
];

export type ToolName = 'get_order_status' | 'get_rider_location' | 'get_order_timeline' | 'classify_delay';

/** Tools are bound to the one order the caller is allowed to see: the model cannot query other orders. */
export function makeTools(order: any) {
  const guard = (id: string) => {
    if (id !== order.id) return { error: 'order_id not accessible in this conversation', allowed_order_id: order.id };
    return null;
  };
  const impl: Record<ToolName, (input: any) => Promise<unknown>> = {
    async get_order_status({ order_id }) {
      const g = guard(order_id); if (g) return g;
      const o = (await q<any>('SELECT * FROM orders WHERE id=$1', [order.id]))[0];
      return {
        order_id: o.id, status: o.status, payment_status: o.payment_status, total: Number(o.total),
        rider_assigned: !!o.rider_id, promised_at: o.promised_at,
        created_at: o.created_at, accepted_at: o.accepted_at, ready_at: o.ready_at, assigned_at: o.assigned_at,
        picked_up_at: o.picked_up_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at, cancel_reason: o.cancel_reason,
      };
    },
    async get_rider_location({ order_id }) {
      const g = guard(order_id); if (g) return g;
      const o = (await q<any>('SELECT * FROM orders WHERE id=$1', [order.id]))[0];
      if (!o.rider_id) return { rider_assigned: false, eta: computeEta({ status: o.status, pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.drop_lat, lng: o.drop_lng } }) };
      const loc = await getRiderLocation(o.rider_id);
      const eta = computeEta({ status: o.status, pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.drop_lat, lng: o.drop_lng }, rider: loc, riderSpeedKmh: loc?.speed_kmh });
      return {
        rider_assigned: true, rider_online: await isOnline(o.rider_id),
        last_ping_seconds_ago: loc ? Math.round((Date.now() - loc.ts) / 1000) : null,
        position: loc ? { lat: loc.lat, lng: loc.lng } : null, eta,
      };
    },
    async get_order_timeline({ order_id }) {
      const g = guard(order_id); if (g) return g;
      const ev = await q<any>('SELECT type, from_status, to_status, actor_role, data, created_at FROM order_events WHERE order_id=$1 ORDER BY id', [order.id]);
      return { events: ev.map((e) => ({ type: e.type, from: e.from_status, to: e.to_status, by: e.actor_role, at: e.created_at, ...(e.data?.reason ? { reason: e.data.reason } : {}) })) };
    },
    async classify_delay({ order_id }) {
      const g = guard(order_id); if (g) return g;
      const o = (await q<any>('SELECT * FROM orders WHERE id=$1', [order.id]))[0];
      return classifyDelay(o);
    },
  };
  return impl;
}
