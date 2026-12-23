// Ops helper: Redis client count and memory for the configured REDIS_URL.
import { Redis } from 'ioredis';
const r = new Redis(process.env.REDIS_URL, { connectTimeout: 8000, maxRetriesPerRequest: 1 });
const info = await r.info();
console.log(info.split('\n').filter((l) => /^(connected_clients|maxclients|blocked_clients|used_memory_human|maxmemory_human|maxmemory_policy|redis_version|rejected_connections|total_connections_received)/.test(l)).join('\n'));
const list = (await r.client('LIST').catch((e) => e.message)).toString().split('\n').filter(Boolean);
const idle = list.map((l) => Number(/idle=(\d+)/.exec(l)?.[1] ?? -1)).sort((a, b) => b - a);
console.log('clients', list.length, 'idle seconds (max..):', idle.slice(0, 10).join(','));
r.disconnect();
