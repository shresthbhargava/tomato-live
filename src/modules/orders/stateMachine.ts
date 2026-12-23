import type { Role } from '../auth/auth.js';

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export const ORDER_STATUSES: OrderStatus[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

/**
 * Legal transitions and who may perform them.
 * Cancellation rules:
 *  - customer: only while PLACED (restaurant has not committed yet)
 *  - restaurant: PLACED / ACCEPTED / READY (before pickup)
 *  - admin: any non-terminal state except after pickup -> only admin can cancel PICKED_UP
 */
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Role[]>>> = {
  PLACED:    { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED:  { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY:     { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'], CANCELLED: ['admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export type TransitionCheck =
  | { ok: true }
  | { ok: false; code: 'ILLEGAL_TRANSITION' | 'FORBIDDEN_TRANSITION'; message: string };

export function checkTransition(from: OrderStatus, to: OrderStatus, role: Role): TransitionCheck {
  const allowed = TRANSITIONS[from]?.[to];
  if (!allowed) {
    return { ok: false, code: 'ILLEGAL_TRANSITION', message: `Cannot move order from ${from} to ${to}` };
  }
  if (!allowed.includes(role)) {
    return { ok: false, code: 'FORBIDDEN_TRANSITION', message: `Role ${role} cannot move order from ${from} to ${to}` };
  }
  return { ok: true };
}

export const isTerminal = (s: OrderStatus) => s === 'DELIVERED' || s === 'CANCELLED';
