import { Redis } from 'ioredis';
import { keys, newRedis, redis } from '../../redis.js';

export interface OrderEvent {
  type: 'status' | 'rider_assigned' | 'location' | 'eta' | 'payment' | 'dispatch';
  order_id: string;
  at: string;
  [k: string]: unknown;
}

/** Cross-instance fan-out: any API replica can serve any SSE client. */
export async function publishOrderEvent(ev: { type: OrderEvent['type']; order_id: string; [k: string]: unknown }): Promise<void> {
  const payload = JSON.stringify({ at: new Date().toISOString(), ...ev });
  await redis.publish(keys.orderChannel(ev.order_id as string), payload);
}

type Listener = (ev: OrderEvent) => void;

/** One shared subscriber connection per process; channels subscribed on demand. */
class Subscriber {
  private sub: Redis | null = null;
  private listeners = new Map<string, Set<Listener>>();

  private conn(): Redis {
    if (!this.sub) {
      this.sub = newRedis();
      this.sub.on('message', (channel: string, msg: string) => {
        const set = this.listeners.get(channel);
        if (!set) return;
        let ev: OrderEvent;
        try { ev = JSON.parse(msg); } catch { return; }
        for (const l of set) l(ev);
      });
    }
    return this.sub;
  }

  async on(orderId: string, l: Listener): Promise<() => Promise<void>> {
    const ch = keys.orderChannel(orderId);
    let set = this.listeners.get(ch);
    if (!set) {
      set = new Set();
      this.listeners.set(ch, set);
      await this.conn().subscribe(ch);
    }
    set.add(l);
    return async () => {
      const s = this.listeners.get(ch);
      if (!s) return;
      s.delete(l);
      if (s.size === 0) {
        this.listeners.delete(ch);
        await this.conn().unsubscribe(ch).catch(() => {});
      }
    };
  }

  async close() { await this.sub?.quit().catch(() => {}); this.sub = null; }
}

export const subscriber = new Subscriber();
