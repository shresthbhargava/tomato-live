function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} must be a number`);
  return n;
}

function str(name: string, def?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (def === undefined) throw new Error(`Missing required env ${name}`);
    return def;
  }
  return v;
}

// Deployments must set their own JWT secret: with the dev default anyone could sign an admin token.
const isProduction = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
if (isProduction && !process.env.JWT_SECRET) throw new Error('JWT_SECRET must be set in production');

export const config = {
  port: num('PORT', 3000),
  databaseUrl: str('DATABASE_URL', 'postgres://postgres:postgres@localhost:55432/tomato'),
  redisUrl: str('REDIS_URL', 'redis://localhost:56379'),
  jwtSecret: str('JWT_SECRET', 'dev-only-jwt-secret'),
  webhookSecret: str('WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
  webhookToleranceSec: num('WEBHOOK_TOLERANCE_SECONDS', 300),
  enableEvalHooks: process.env.ENABLE_EVAL_HOOKS === 'true',
  role: (process.env.PROCESS_ROLE ?? 'all') as 'all' | 'api' | 'worker',
  offerTtlSec: num('OFFER_TTL_SECONDS', 30),
  dispatchRadiusKm: num('DISPATCH_RADIUS_KM', 5),
  dispatchMaxRadiusKm: num('DISPATCH_MAX_RADIUS_KM', 15),
  riderOfflineSec: num('RIDER_OFFLINE_SECONDS', 60),
  dispatchConcurrency: num('DISPATCH_CONCURRENCY', 16),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
  anthropicModel: str('ANTHROPIC_MODEL', 'claude-haiku-5-5'),
  rateLimitPerMinute: num('RATE_LIMIT_PER_MINUTE', 1200),
  evalRateLimitPerMinute: num('EVAL_RATE_LIMIT_PER_MINUTE', 30),
  adminApiKey: process.env.ADMIN_API_KEY ?? '',
  avgSpeedKmh: num('AVG_SPEED_KMH', 22),
};
