// Vercel Function: every HTTP route is served by the same Fastify app (see vercel.json rewrites).
// Compiled sources live in dist/ (buildCommand: npm run build).
import { buildApp } from '../dist/src/app.js';
import { migrate } from '../dist/src/migrate.js';

let appPromise = null;
function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      await migrate();
      const app = await buildApp();
      await app.ready();
      return app;
    })().catch((e) => { appPromise = null; throw e; });
  }
  return appPromise;
}

export default async function handler(req, res) {
  const app = await getApp();
  app.server.emit('request', req, res);
}
