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

export function verifyToken(token: string): Principal {
  try {
    const d = jwt.verify(token, config.jwtSecret, { issuer: 'tomato-live' }) as jwt.JwtPayload;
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

/** preHandler factory: authenticate, then optionally restrict roles. */
export function auth(roles?: Role[], opts: { allowQueryToken?: boolean } = {}) {
  return async (req: FastifyRequest, _rep: FastifyReply) => {
    const tok = extractToken(req, !!opts.allowQueryToken);
    if (!tok) throw unauthorized();
    req.user = verifyToken(tok);
    if (roles && !roles.includes(req.user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
  };
}

/** Rider-scoped routes: rider may only act as themself; admin may act as anyone. */
export function assertSelf(req: FastifyRequest, id: string) {
  if (req.user!.role === 'admin') return;
  if (req.user!.id !== id) throw forbidden('You can only act on your own rider account');
}
