import Fastify, { type FastifyError } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';
import { redis } from './redis.js';
import { authRoutes } from './modules/auth/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { WEB_FILES } from './generated/web.js';
import { queueDriver } from './modules/dispatch/queue.js';
import { maybeSweep } from './modules/dispatch/jobs.js';

export async function buildApp() {
  const app = Fastify({
    logger: process.env.NODE_ENV === 'test' ? false : { level: process.env.LOG_LEVEL ?? 'info' },
    trustProxy: true,
    forceCloseConnections: true, // SSE streams must not block shutdown
    bodyLimit: 256 * 1024,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, allErrors: true } },
  });

  // Keep the raw body: webhook signatures are computed over the exact bytes received.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    if (body === '' || body === undefined) return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch {
      done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON'), undefined);
    }
  });

  await app.register(cors, { origin: true });
  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitPerMinute,
    timeWindow: '1 minute',
    // Shared Redis counters across replicas by default; RATE_LIMIT_STORE=memory keeps them per instance
    // (used on serverless to keep Redis round trips off every request).
    ...(process.env.RATE_LIMIT_STORE === 'memory' ? {} : { redis, nameSpace: 'rl:' }),
    // per authenticated principal when a token is present, otherwise per IP
    keyGenerator: (req) => {
      // Only a token with a valid signature earns a per-user bucket. Decoding without verifying would
      // let anyone mint a fresh bucket per request by sending forged tokens with random subjects.
      const h = req.headers.authorization;
      if (h?.startsWith('Bearer ')) {
        try {
          const d = jwt.verify(h.slice(7), config.jwtSecret, { issuer: 'tomato-live' }) as jwt.JwtPayload;
          if (d?.sub) return `u:${d.sub}`;
        } catch { /* invalid token: fall through to the IP bucket */ }
      }
      return `ip:${req.ip}`;
    },
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      error: { code: 'RATE_LIMITED', message: `Rate limit exceeded, retry in ${Math.ceil(ctx.ttl / 1000)}s` },
    }),
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: { title: 'Tomato Live API', version: '1.0.0', description: 'Order dispatch and live tracking backend. Errors: `{ "error": { "code", "message", "details?" } }`.' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: ['orders', 'riders', 'tracking', 'payments', 'support', 'ops', 'auth', 'eval'].map((name) => ({ name })),
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.setErrorHandler((err: FastifyError & { error?: any }, req, rep) => {
    if (err instanceof AppError) {
      return rep.code(err.statusCode).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    if (err.validation) {
      return rep.code(400).send({ error: { code: 'VALIDATION_ERROR', message: err.message, details: err.validation.map((v) => ({ path: v.instancePath || v.params?.missingProperty, message: v.message })) } });
    }
    if (err.statusCode === 429) {
      return rep.code(429).send({ error: { code: 'RATE_LIMITED', message: err.message } });
    }
    if (err.statusCode && err.statusCode < 500) {
      return rep.code(err.statusCode).send({ error: { code: err.code ?? 'BAD_REQUEST', message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return rep.code(500).send({ error: { code: 'INTERNAL', message: 'Internal server error' } });
  });
  app.setNotFoundHandler((req, rep) => rep.code(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url.split('?')[0]} not found` } }));

  app.get('/health', { config: { rateLimit: false }, schema: { hide: true } }, async (_req, rep) => {
    try {
      await pool.query('SELECT 1');
      await redis.ping();
      return { ok: true, role: config.role, eval_hooks: config.enableEvalHooks, ai: config.anthropicApiKey ? 'claude' : 'rules' };
    } catch (e: any) {
      return rep.code(503).send({ ok: false, error: { code: 'UNHEALTHY', message: e.message } });
    }
  });
  // the demo console: journey at /, live city at /city, race lab at /race, plus their shared CSS/JS
  for (const [route, file] of Object.entries(WEB_FILES)) {
    app.get(route, { schema: { hide: true } }, async (_req, rep) => rep.type(file.type).header('cache-control', 'no-cache').send(file.body));
  }

  if (queueDriver === 'vercel') {
    // No long-lived process on Vercel Hobby: piggyback the (Redis-gated, lock-throttled) sweeps on traffic.
    // Rider pings arrive every 5 s while anyone is active, so this runs every ~3 s exactly when it matters.
    const { waitUntil } = await import('@vercel/functions');
    app.addHook('onResponse', async () => { waitUntil(maybeSweep().catch(() => {})); });
  }

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(evalRoutes);
  return app;
}
