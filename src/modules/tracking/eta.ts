import { config } from '../../config.js';
import { haversineKm, type Point } from '../../lib/geo.js';

const ROAD_FACTOR = 1.35;     // straight line -> road distance in a dense city
const HANDOVER_MIN = 2;       // pickup handover at the restaurant
const DISPATCH_BUFFER_MIN = 3; // expected time to find & reach a rider when none assigned

export const travelMinutes = (km: number, speedKmh = config.avgSpeedKmh) => ((km * ROAD_FACTOR) / speedKmh) * 60;

export interface EtaInput {
  status: string;
  pickup: Point;
  dropoff: Point;
  rider?: Point | null;
  prepMinutesLeft?: number;
  riderSpeedKmh?: number | null;
}

export interface Eta {
  eta_seconds: number | null;
  eta_at: string | null;
  phase: 'preparing' | 'awaiting_rider' | 'to_restaurant' | 'to_customer' | 'done';
  remaining_km: number | null;
}

/**
 * Phase-aware ETA. Uses the rider's observed speed when it is plausible, otherwise the city average.
 * Recomputed on every rider ping, so it moves as the rider moves.
 */
export function computeEta(i: EtaInput, now = Date.now()): Eta {
  const speed = i.riderSpeedKmh && i.riderSpeedKmh > 5 && i.riderSpeedKmh < 60 ? i.riderSpeedKmh : config.avgSpeedKmh;
  const legDrop = haversineKm(i.pickup, i.dropoff);
  let minutes: number;
  let remaining: number;
  let phase: Eta['phase'];

  switch (i.status) {
    case 'PLACED':
    case 'ACCEPTED': {
      phase = 'preparing';
      remaining = legDrop;
      minutes = Math.max(i.prepMinutesLeft ?? 10, 0) + HANDOVER_MIN + travelMinutes(legDrop);
      break;
    }
    case 'READY': {
      if (i.rider) {
        phase = 'to_restaurant';
        const toPickup = haversineKm(i.rider, i.pickup);
        remaining = toPickup + legDrop;
        minutes = travelMinutes(toPickup, speed) + HANDOVER_MIN + travelMinutes(legDrop, speed);
      } else {
        phase = 'awaiting_rider';
        remaining = legDrop;
        minutes = DISPATCH_BUFFER_MIN + HANDOVER_MIN + travelMinutes(legDrop);
      }
      break;
    }
    case 'PICKED_UP': {
      phase = 'to_customer';
      remaining = i.rider ? haversineKm(i.rider, i.dropoff) : legDrop;
      minutes = travelMinutes(remaining, speed);
      break;
    }
    default:
      return { eta_seconds: null, eta_at: null, phase: 'done', remaining_km: null };
  }
  const secs = Math.max(30, Math.round(minutes * 60));
  return {
    eta_seconds: secs,
    eta_at: new Date(now + secs * 1000).toISOString(),
    phase,
    remaining_km: Math.round(remaining * 100) / 100,
  };
}
