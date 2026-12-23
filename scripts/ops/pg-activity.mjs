// Ops helper: show open transactions and lock waits on the configured database.
import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED }); await c.connect();
const rows = (await c.query(`SELECT pid, state, wait_event_type, wait_event, now()-xact_start AS xact_age, now()-state_change AS since, left(query,90) q
  FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() ORDER BY xact_start NULLS LAST`)).rows;
console.table(rows.map(r=>({pid:r.pid,state:r.state,wait:r.wait_event_type?`${r.wait_event_type}/${r.wait_event}`:'',xact_age:r.xact_age?JSON.stringify(r.xact_age):'',q:r.q})));
const s = (await c.query(`SHOW idle_in_transaction_session_timeout`)).rows[0];
console.log('idle_in_transaction_session_timeout', s);
await c.end();
