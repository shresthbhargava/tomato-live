import { describe, expect, it } from 'vitest';
import { checkTransition, ORDER_STATUSES, type OrderStatus } from '../src/modules/orders/stateMachine.js';
import { sign, verifySignature } from '../src/modules/payments/signature.js';
import { computeEta } from '../src/modules/tracking/eta.js';
import { isGrounded, detectIntent } from '../src/modules/support/agent.js';

describe('order state machine', () => {
  const legal: [OrderStatus, OrderStatus, any][] = [
    ['PLACED', 'ACCEPTED', 'restaurant'], ['ACCEPTED', 'READY', 'restaurant'],
    ['READY', 'PICKED_UP', 'rider'], ['PICKED_UP', 'DELIVERED', 'rider'],
    ['PLACED', 'CANCELLED', 'customer'], ['READY', 'CANCELLED', 'restaurant'], ['PICKED_UP', 'CANCELLED', 'admin'],
  ];
  it.each(legal)('%s -> %s by %s is legal', (f, t, r) => expect(checkTransition(f, t, r).ok).toBe(true));

  it('rejects every skip / backwards move', () => {
    const order = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
    for (const from of ORDER_STATUSES) for (const to of ORDER_STATUSES) {
      const forwardByOne = order.indexOf(to) === order.indexOf(from) + 1 && order.indexOf(from) >= 0;
      if (forwardByOne || to === 'CANCELLED') continue;
      const res = checkTransition(from, to, 'admin');
      expect(res.ok, `${from}->${to}`).toBe(false);
    }
  });
  it('terminal states have no exits', () => {
    for (const to of ORDER_STATUSES) {
      expect(checkTransition('DELIVERED', to, 'admin').ok).toBe(false);
      expect(checkTransition('CANCELLED', to, 'admin').ok).toBe(false);
    }
  });
  it('enforces cancellation rules by role', () => {
    expect(checkTransition('ACCEPTED', 'CANCELLED', 'customer')).toMatchObject({ ok: false, code: 'FORBIDDEN_TRANSITION' });
    expect(checkTransition('PICKED_UP', 'CANCELLED', 'restaurant').ok).toBe(false);
    expect(checkTransition('READY', 'PICKED_UP', 'restaurant').ok).toBe(false);
  });
});

describe('webhook signature', () => {
  const secret = 'whsec_aiopen_r2_test';
  const body = '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"x","amount":10}}';
  const now = 1_800_000_000;
  it('accepts a valid signature', () => {
    expect(verifySignature(`t=${now},v1=${sign(secret, now, body)}`, body, secret, 300, now).ok).toBe(true);
  });
  it('rejects a forged signature', () => {
    expect(verifySignature(`t=${now},v1=${sign('wrong', now, body)}`, body, secret, 300, now)).toEqual({ ok: false, code: 'INVALID_SIGNATURE' });
  });
  it('rejects a tampered body', () => {
    expect(verifySignature(`t=${now},v1=${sign(secret, now, body)}`, body.replace('10', '1'), secret, 300, now).ok).toBe(false);
  });
  it('rejects a stale (replayed) timestamp', () => {
    expect(verifySignature(`t=${now - 301},v1=${sign(secret, now - 301, body)}`, body, secret, 300, now)).toEqual({ ok: false, code: 'TIMESTAMP_OUT_OF_TOLERANCE' });
  });
  it('rejects missing / malformed headers', () => {
    expect(verifySignature(undefined, body, secret, 300, now).ok).toBe(false);
    expect(verifySignature('garbage', body, secret, 300, now).ok).toBe(false);
    expect(verifySignature(`t=${now},v1=zz`, body, secret, 300, now).ok).toBe(false);
  });
});

describe('eta', () => {
  const pickup = { lat: 12.97, lng: 77.59 };
  const dropoff = { lat: 12.99, lng: 77.61 };
  it('shrinks as the rider approaches the customer', () => {
    const far = computeEta({ status: 'PICKED_UP', pickup, dropoff, rider: pickup });
    const near = computeEta({ status: 'PICKED_UP', pickup, dropoff, rider: { lat: 12.985, lng: 77.605 } });
    expect(near.eta_seconds!).toBeLessThan(far.eta_seconds!);
    expect(far.phase).toBe('to_customer');
  });
  it('is sensible for a 3 km trip (5-20 min)', () => {
    const e = computeEta({ status: 'PICKED_UP', pickup, dropoff, rider: pickup });
    expect(e.eta_seconds!).toBeGreaterThan(5 * 60);
    expect(e.eta_seconds!).toBeLessThan(20 * 60);
  });
  it('is null once delivered', () => {
    expect(computeEta({ status: 'DELIVERED', pickup, dropoff }).eta_seconds).toBeNull();
  });
});

describe('support grounding guard', () => {
  it('flags an answer that claims delivery when not delivered', () => {
    expect(isGrounded('Your order has been delivered!', 'PICKED_UP')).toBe(false);
    expect(isGrounded('Your order has not been delivered yet; it is on its way.', 'PICKED_UP')).toBe(true);
    expect(isGrounded('Your order is being prepared.', 'ACCEPTED')).toBe(true);
    expect(isGrounded('It is out for delivery.', 'ACCEPTED')).toBe(false);
  });
  it('detects intent', () => {
    expect(detectIntent('where is my order?')).toBe('where_is_my_order');
    expect(detectIntent('why is it late?')).toBe('why_is_it_late');
  });
});
