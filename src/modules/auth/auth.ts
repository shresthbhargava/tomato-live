import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../../config.js';
import { forbidden, unauthorized } from '../../errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Principal { id: string; role: Role }

declare module 'fastify' {
  interface FastifyRequest { user?: Principal }
}

export function signToken(p: Principal, expiresIn: jwt.SignOptions['expiresIn'] = '30d'): string {
  return jwt.sign({ role: p.role }, config.jwtSecret, { subject: p.id, expiresIn, issuer: 'tomato-live' });
}

export const TRACK_AUDIENCE = 'tomato-live:track';
export const TRACK_TOKEN_TTL_SEC = 600;

/**
 * Short-lived token for one order's SSE stream. EventSource can only authenticate through the URL,
 * and URLs end up in logs and browser history, so the URL should carry this (10 min, one order,
 * one route) rather than the 30-day login token.
 */
export function signTrackToken(p: Principal, orderId: string, ttlSec = TRACK_TOKEN_TTL_SEC): string {
  return jwt.sign({ role: p.role, ord: orderId }, config.jwtSecret, { subject: p.id, expiresIn: ttlSec, issuer: 'tomato-live', audience: TRACK_AUDIENCE });
}

const isTrackToken = (token: string) => (jwt.decode(token) as jwt.JwtPayload | null)?.aud === TRACK_AUDIENCE;

function verifyTrackToken(token: string, orderId: string | undefined): Principal {
  let d: jwt.JwtPayload;
  try {
    d = jwt.verify(token, config.jwtSecret, { issuer: 'tomato-live', audience: TRACK_AUDIENCE }) as jwt.JwtPayload;
  } catch {
    throw unauthorized('Invalid or expired tracking token');
  }
  if (!d.sub || !orderId || d.ord !== orderId) throw unauthorized('Tracking token is not valid for this order');
  return { id: d.sub, role: d.role };
}

export function verifyToken(token: string): Principal {
  try {
    const d = jwt.verify(token, config.jwtSecret, { issuer: 'tomato-live' }) as jwt.JwtPayload;
    // login tokens carry no audience: a tracking token is never accepted as a general credential
    if (d.aud !== undefined) throw new Error('scoped token');
    if (!d.sub || !['customer', 'restaurant', 'rider', 'admin'].includes(d.role)) throw new Error('bad claims');
    return { id: d.sub, role: d.role };
  } catch {
    throw unauthorized('Invalid or expired token');
  }
}

function extractToken(req: FastifyRequest, allowQuery: boolean): string | undefined {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return h.slice(7).trim();
  // EventSource cannot set headers, so the SSE route alone accepts ?token=
  if (allowQuery) {
    const t = (req.query as any)?.token;
    if (typeof t === 'string' && t) return t;
  }
  return undefined;
}

/**
 * onRequest factory: authenticate, then optionally restrict roles.
 * allowQueryToken (SSE only): also accept ?token=, and accept a tracking token for the :id order.
 */
export function auth(roles?: Role[], opts: { allowQueryToken?: boolean } = {}) {
  return async (req: FastifyRequest, _rep: FastifyReply) => {
    const tok = extractToken(req, !!opts.allowQueryToken);
    if (!tok) throw unauthorized();
    req.user = opts.allowQueryToken && isTrackToken(tok)
      ? verifyTrackToken(tok, (req.params as any)?.id)
      : verifyToken(tok);
    if (roles && !roles.includes(req.user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
  };
}

/** Rider-scoped routes: rider may only act as themself; admin may act as anyone. */
export function assertSelf(req: FastifyRequest, id: string) {
  if (req.user!.role === 'admin') return;
  if (req.user!.id !== id) throw forbidden('You can only act on your own rider account');
}
