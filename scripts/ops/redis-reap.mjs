// Ops helper: close Redis connections idle longer than N seconds (default 120), skipping pub/sub clients.
import { Redis } from 'ioredis';
const max = Number(process.argv[2] ?? 120);
const r = new Redis(process.env.REDIS_URL, { connectTimeout: 8000, maxRetriesPerRequest: 1 });
const list = String(await r.client('LIST')).split('\n').filter(Boolean);
let killed = 0, skipped = 0;
for (const l of list) {
  const id = /\bid=(\d+)/.exec(l)?.[1]; const idle = Number(/idle=(\d+)/.exec(l)?.[1]); const flags = /flags=(\S+)/.exec(l)?.[1] ?? '';
  if (!id || idle < max || flags.includes('P')) { skipped++; continue; }
  try { await r.client('KILL', 'ID', id); killed++; } catch (e) { console.log('kill failed:', e.message); break; }
}
console.log({ total: list.length, killed, skipped });
r.disconnect();
