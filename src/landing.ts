export const landingPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tomato Live API</title>
<style>
  body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;color:#1f2328}
  h1{margin-bottom:4px} code{background:#f4f4f5;padding:1px 5px;border-radius:4px}
  input{width:100%;padding:8px;margin:4px 0 10px;border:1px solid #ccc;border-radius:6px;font:inherit;box-sizing:border-box}
  button{padding:8px 14px;border:0;border-radius:6px;background:#d62828;color:#fff;font:inherit;cursor:pointer}
  pre{background:#0d1117;color:#e6edf3;padding:12px;border-radius:8px;height:280px;overflow:auto;font-size:12px}
  label{font-weight:600}
</style></head><body>
<h1>Tomato Live</h1>
<p>Order dispatch and live tracking backend. API docs: <a href="/docs">/docs</a> · health: <a href="/health">/health</a></p>
<h2>Live tracking viewer</h2>
<p>Subscribes to <code>GET /api/orders/:id/track</code> (Server-Sent Events).</p>
<label for="oid">Order id</label><input id="oid" placeholder="uuid">
<label for="tok">Customer token</label><input id="tok" placeholder="JWT">
<button id="go">Track</button>
<pre id="log" aria-live="polite"></pre>
<script>
let es;
document.getElementById('go').onclick = async () => {
  const id = document.getElementById('oid').value.trim();
  const t = document.getElementById('tok').value.trim();
  const log = document.getElementById('log');
  if (es) es.close();
  log.textContent = '';
  const add = (type, d) => { log.textContent += new Date().toLocaleTimeString() + ' ' + type + ' ' + d + '\\n'; log.scrollTop = log.scrollHeight; };
  // exchange the login token (sent in a header) for a 10-minute token that is safe in the URL
  const r = await fetch('/api/orders/' + encodeURIComponent(id) + '/track-token', { method: 'POST', headers: { authorization: 'Bearer ' + t } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) { add('error', (body.error && body.error.message) || ('HTTP ' + r.status)); return; }
  es = new EventSource(body.track_url);
  ['snapshot','status','rider_assigned','location','payment','dispatch'].forEach(ev => es.addEventListener(ev, e => add(ev, e.data)));
  es.onerror = () => add('error', 'connection closed or unauthorized');
};
</script>
</body></html>`;
