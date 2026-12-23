import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 60000,
    hookTimeout: 60000,
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/tomato_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:56379/1',
      ENABLE_EVAL_HOOKS: 'true',
      OFFER_TTL_SECONDS: '2',
      RATE_LIMIT_PER_MINUTE: '100000',
      EVAL_RATE_LIMIT_PER_MINUTE: '100000',
      WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      ANTHROPIC_API_KEY: '',
      ADMIN_API_KEY: 'test-admin-key',
      DISPATCH_CONCURRENCY: '16',
    },
  },
});
