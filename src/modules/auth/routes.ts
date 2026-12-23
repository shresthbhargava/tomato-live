import type { FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { config } from '../../config.js';
import { unauthorized } from '../../errors.js';
import { auth, signToken } from './auth.js';

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/admin-token', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      tags: ['auth'], summary: 'Exchange the ADMIN_API_KEY for an admin JWT',
      body: { type: 'object', required: ['api_key'], properties: { api_key: { type: 'string', minLength: 1 } } },
    },
  }, async (req) => {
    const key = Buffer.from((req.body as any).api_key);
    const want = Buffer.from(config.adminApiKey);
    if (!config.adminApiKey || key.length !== want.length || !timingSafeEqual(key, want)) throw unauthorized('Invalid API key');
    const id = '00000000-0000-0000-0000-000000000001';
    return { id, role: 'admin', token: signToken({ id, role: 'admin' }, '12h') };
  });

  app.get('/api/auth/me', {
    onRequest: auth(),
    schema: { tags: ['auth'], summary: 'Who am I (decoded token)', security: [{ bearerAuth: [] }] },
  }, async (req) => req.user);
}
