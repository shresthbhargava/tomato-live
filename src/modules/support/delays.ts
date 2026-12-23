import { config } from '../../config.js';
import { q } from '../../db.js';
import { getRiderLocation } from '../riders/location.js';
import { computeEta } from '../tracking/eta.js';

export type DelayReason =
  | 'ON_TRACK' | 'DELIVERED' | 'CANCELLED'
  | 'PAYMENT_PENDING' | 'RESTAURANT_NOT_ACCEPTED' | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE' | 'RIDER_OFFERS_DECLINED' | 'RIDER_SLOW_TO_PICKUP'
  | 'RIDER_SIGNAL_LOST' | 'IN_TRANSIT_DELAY';

export interface DelayClassification {
  order_id: string;
  status: string;
  reason: DelayReason;
  is_late: boolean;
  minutes_late: number;
  predicted_delivery_at: string | null;
  promised_at: string;
  evidence: Record<string, unknown>;
}

const mins = (a: Date | string | null, now = Date.now()) => (a ? (now - new Date(a).getTime()) / 60000 : 0);

/**
 * Deterministic, explainable classification from real order data (status timestamps,
 * offer history, rider telemetry). The same function backs the AI tool and the ops endpoint,
 * so the model can only ever repeat facts computed here.
 */
export async function classifyDelay(order: any): Promise<DelayClassification> {
  const now = Date.now();
  const promised = new Date(order.promised_at).getTime();
  const base = { order_id: order.id, status: order.status, promised_at: new Date(order.promised_at).toISOString() };

  if (order.status === 'DELIVERED') {
    const late = Math.max(0, (new Date(order.delivered_at).getTime() - promised) / 60000);
    return { ...base, reason: 'DELIVERED', is_late: late > 0, minutes_late: Math.round(late), predicted_delivery_at: new Date(order.delivered_at).toISOString(), evidence: { delivered_at: order.delivered_at } };
  }
  if (order.status === 'CANCELLED') {
    return { ...base, reason: 'CANCELLED', is_late: false, minutes_late: 0, predicted_delivery_at: null, evidence: { cancel_reason: order.cancel_reason } };
  }

  const [offerStats] = await q<{ expired: number; rejected: number; total: number }>(
    `SELECT count(*) FILTER (WHERE status='EXPIRED')::int AS expired,
            count(*) FILTER (WHERE status='REJECTED')::int AS rejected,
            count(*)::int AS total FROM offers WHERE order_id=$1`, [order.id]);
  const rest = (await q<any>('SELECT avg_prep_minutes FROM restaurants WHERE id=$1', [order.restaurant_id]))[0];
  const prep = rest?.avg_prep_minutes ?? 12;
  const rider = order.rider_id ? await getRiderLocation(order.rider_id) : null;
  const riderSilentSec = rider ? Math.round((now - rider.ts) / 1000) : null;

  const prepLeft = order.status === 'ACCEPTED' ? Math.max(0, prep - mins(order.accepted_at, now)) : prep;
  const eta = computeEta({
    status: order.status,
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    dropoff: { lat: order.drop_lat, lng: order.drop_lng },
    rider, prepMinutesLeft: prepLeft, riderSpeedKmh: rider?.speed_kmh,
  }, now);
  const predicted = eta.eta_at ? new Date(eta.eta_at).getTime() : now;
  const minutesLate = Math.max(0, Math.round((predicted - promised) / 60000));
  const evidence: Record<string, unknown> = {
    minutes_since_placed: Math.round(mins(order.created_at, now)),
    offers_expired: offerStats.expired, offers_rejected: offerStats.rejected, offers_total: offerStats.total,
    rider_last_ping_seconds_ago: riderSilentSec, eta_phase: eta.phase,
  };

  let reason: DelayReason = 'ON_TRACK';
  if (order.status === 'PLACED') {
    if (order.payment_status !== 'PAID') reason = mins(order.created_at, now) > 2 ? 'PAYMENT_PENDING' : 'ON_TRACK';
    else if (mins(order.paid_at, now) > 5) reason = 'RESTAURANT_NOT_ACCEPTED';
  } else if (order.status === 'ACCEPTED') {
    if (mins(order.accepted_at, now) > prep + 5) { reason = 'KITCHEN_PREP_DELAY'; evidence.expected_prep_minutes = prep; }
  } else if (order.status === 'READY') {
    if (!order.rider_id) {
      if (offerStats.expired + offerStats.rejected >= 2) reason = 'RIDER_OFFERS_DECLINED';
      else if (mins(order.ready_at, now) > 2) reason = 'NO_RIDER_AVAILABLE';
    } else if (riderSilentSec !== null && riderSilentSec > config.riderOfflineSec) reason = 'RIDER_SIGNAL_LOST';
    else if (mins(order.assigned_at, now) > 12) reason = 'RIDER_SLOW_TO_PICKUP';
  } else if (order.status === 'PICKED_UP') {
    if (riderSilentSec !== null && riderSilentSec > config.riderOfflineSec) reason = 'RIDER_SIGNAL_LOST';
    else if (minutesLate > 0) reason = 'IN_TRANSIT_DELAY';
  }
  const isLate = minutesLate > 0 || now > promised;
  if (reason === 'ON_TRACK' && isLate) {
    // late without a specific signal: attribute to the current stage
    reason = order.status === 'PICKED_UP' ? 'IN_TRANSIT_DELAY' : order.status === 'ACCEPTED' ? 'KITCHEN_PREP_DELAY' : order.rider_id ? 'RIDER_SLOW_TO_PICKUP' : order.status === 'READY' ? 'NO_RIDER_AVAILABLE' : 'RESTAURANT_NOT_ACCEPTED';
  }
  return { ...base, reason, is_late: isLate, minutes_late: minutesLate, predicted_delivery_at: eta.eta_at, evidence };
}

export const REASON_TEXT: Record<DelayReason, string> = {
  ON_TRACK: 'Your order is on track.',
  DELIVERED: 'Your order has been delivered.',
  CANCELLED: 'Your order was cancelled.',
  PAYMENT_PENDING: 'We are still waiting for your payment to be confirmed; the restaurant starts once it succeeds.',
  RESTAURANT_NOT_ACCEPTED: 'The restaurant has not accepted the order yet.',
  KITCHEN_PREP_DELAY: 'The restaurant is taking longer than usual to prepare your food.',
  NO_RIDER_AVAILABLE: 'Your food is ready and we are finding a delivery partner nearby; riders are busy right now.',
  RIDER_OFFERS_DECLINED: 'Your food is ready, but the nearest delivery partners could not take it in time; we are offering it to the next closest rider.',
  RIDER_SLOW_TO_PICKUP: 'Your delivery partner is taking longer than expected to reach the restaurant.',
  RIDER_SIGNAL_LOST: "We have temporarily lost your delivery partner's GPS signal.",
  IN_TRANSIT_DELAY: 'Your delivery partner has your food and is on the way, but it is running behind the promised time.',
};
