/**
 * The page of the runtime (GET /): commission a new Matter device with its pairing
 * code, see the progress, list the commissioned nodes and open a commissioning
 * window for another app (multi-admin), and set the DDSR tags of a node, which its
 * implementations ask for when they register. One static page; it uses the HTTP API of
 * main.ts (POST/GET /commission, GET /nodes, GET/PUT /nodes/<node>/tags,
 * POST /nodes/<node>/commissioning-window).
 */
export const COMMISSION_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Matter devices</title>
<style>
:root {
  --bg: #eef1f4; --panel: #ffffff; --line: #d3dae1; --text: #16202a; --muted: #55646f;
  --accent: #1f6feb; --on-accent: #fff; --ok: #1f7a4a; --bad: #c4242f; --warn: #8a5a0c;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117; --panel: #161b22; --line: #2a3541; --text: #e6edf3; --muted: #9aa7b4;
    --accent: #58a6ff; --on-accent: #08131c; --ok: #3fb950; --bad: #f85149; --warn: #d29922;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.45 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; background: var(--bg); color: var(--text); }
main { max-width: 880px; margin: 0 auto; padding: 20px 16px 40px; }
h1 { font-size: 20px; margin: 0 0 4px; }
h2 { font-size: 15px; margin: 0 0 10px; }
.sub { color: var(--muted); margin: 0 0 18px; }
section { background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 14px 16px; margin-bottom: 16px; }
label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 3px; }
input, button, option { font: inherit; color: var(--text); background: var(--bg); }
input { width: 100%; border: 1px solid var(--line); border-radius: 4px; padding: 6px 8px; }
input.code { font: 16px ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.04em; }
button { border: 1px solid var(--line); border-radius: 4px; padding: 6px 12px; cursor: pointer; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
button:disabled { opacity: 0.5; cursor: default; }
.row { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; }
.row > div { flex: 1; min-width: 200px; }
details { margin-top: 10px; }
summary { cursor: pointer; color: var(--muted); font-size: 13px; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 8px; }
@media (max-width: 560px) { .grid2 { grid-template-columns: 1fr; } }
.chips { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; font-size: 12px; }
.chip { border: 1px solid var(--line); border-radius: 10px; padding: 1px 8px; color: var(--muted); }
.chip.on { color: var(--ok); border-color: var(--ok); }
.chip.off { color: var(--warn); border-color: var(--warn); }
.status { margin-top: 12px; padding: 8px 10px; border-radius: 4px; border-left: 3px solid var(--line); background: var(--bg); display: none; }
.status.running { display: block; border-color: var(--accent); }
.status.done { display: block; border-color: var(--ok); }
.status.failed { display: block; border-color: var(--bad); }
.hint { color: var(--muted); font-size: 12px; margin: 8px 0 0; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 7px 6px; border-top: 1px solid var(--line); vertical-align: top; }
th { font-size: 12px; color: var(--muted); font-weight: 500; border-top: none; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; background: var(--bad); }
.dot.on { background: var(--ok); }
.muted { color: var(--muted); }
.ep { font-size: 12px; }
.ep b { font-weight: 600; }
.codes { margin-top: 6px; font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; }
.table-wrap { overflow-x: auto; }
.tagedit { display: flex; gap: 6px; min-width: 220px; }
.tagedit input { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; padding: 4px 6px; }
.tagedit button { padding: 4px 8px; font-size: 12px; }
.tagstate { margin-top: 5px; font-size: 12px; display: flex; flex-wrap: wrap; gap: 4px; }
.tag { border-radius: 9px; padding: 0 7px; border: 1px solid var(--line); }
.tag.carried { color: var(--ok); border-color: var(--ok); }
.tag.requested { color: var(--warn); border-color: var(--warn); }
.tag.asked { color: var(--muted); }
</style>
</head>
<body>
<main>
  <h1>Matter devices</h1>
  <p class="sub">Commission a new device into the fabric of this runtime. It is registered with DDSR afterwards.</p>

  <section>
    <h2>Add a device</h2>
    <div class="chips" id="chips"></div>
    <form id="form" autocomplete="off">
      <div class="row">
        <div>
          <label for="code">Pairing code (11 digits from the label, or the QR code text "MT:…")</label>
          <input id="code" class="code" required placeholder="1234-567-8901">
        </div>
        <button id="go" class="primary" type="submit">Commission</button>
      </div>
      <div style="margin-top:10px">
        <label for="tags">DDSR tags (optional, comma separated, e.g. haus/eg/flur, sensor/bewegung)</label>
        <input id="tags" class="code" style="font-size:13px" placeholder="haus/eg/flur">
      </div>
      <details>
        <summary>WiFi device (not Thread)</summary>
        <div class="grid2">
          <div><label for="ssid">WiFi name (SSID)</label><input id="ssid"></div>
          <div><label for="pw">WiFi password</label><input id="pw" type="password"></div>
        </div>
      </details>
    </form>
    <p class="hint">Put the device in pairing mode first (new, or after a factory reset). A device that another app already uses:
      share it there ("add to another app"), then use the new code. The search takes up to 3 minutes.</p>
    <div id="status" class="status"></div>
  </section>

  <section>
    <h2>Commissioned nodes</h2>
    <div class="table-wrap"><table>
      <thead><tr><th>Node</th><th>Device</th><th>Endpoints and clusters</th><th>DDSR tags</th><th></th></tr></thead>
      <tbody id="nodes"><tr><td colspan="5" class="muted">loading …</td></tr></tbody>
    </table></div>
    <p class="hint">The tags are asked for at registration. The broker gives a tag at once only when it exists and is
      self-assignable (<span class="tag carried">carried</span>); any other tag waits for an administrator
      (<span class="tag requested">requested</span>). Extra tags for one endpoint: PUT /nodes/&lt;node&gt;/&lt;endpoint&gt;/tags.</p>
  </section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let polling;

async function api(path, body, method) {
  const res = await fetch(path, body === undefined ? {} : { method: method || 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function showStatus(s) {
  const el = $('status');
  el.className = 'status ' + (s.state === 'idle' ? '' : s.state);
  const title = { running: 'Commissioning …', done: 'Done', failed: 'Failed' }[s.state] || '';
  el.innerHTML = title ? '<b>' + title + '</b> ' + esc(s.message) + (s.name ? ' <span class="muted">(' + esc(s.name) + ')</span>' : '') : '';
  $('go').disabled = s.state === 'running';
  const chips = [
    ['Bluetooth', s.ble, s.ble ? 'on' : 'off: only devices on the IP network'],
    ['Thread dataset', s.thread, s.thread ? 'stored' : 'missing'],
  ];
  $('chips').innerHTML = chips.map(([n, on, t]) => '<span class="chip ' + (on ? 'on' : 'off') + '">' + n + ': ' + esc(t) + '</span>').join('');
}

async function pollStatus() {
  try {
    const s = await api('/commission');
    showStatus(s);
    clearTimeout(polling);
    if (s.state === 'running') polling = setTimeout(pollStatus, 1000);
    else if (s.state === 'done') loadNodes(true);
  } catch (e) { $('status').className = 'status failed'; $('status').textContent = e.message; }
}

$('form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    showStatus(await api('/commission', { code: $('code').value, tags: $('tags').value, wifiSsid: $('ssid').value, wifiPassword: $('pw').value }));
    pollStatus();
  } catch (e) { showStatus({ state: 'failed', message: e.message }); }
});

async function share(nodeId, btn) {
  btn.disabled = true;
  const out = $('codes-' + nodeId);
  try {
    const w = await api('/nodes/' + encodeURIComponent(nodeId) + '/commissioning-window', { seconds: 900 });
    out.innerHTML = 'Code: <b>' + esc(w.manualPairingCode) + '</b><br>QR: ' + esc(w.qrPairingCode) + '<br><span class="muted">open for 15 minutes</span>';
  } catch (e) { out.textContent = e.message; }
  btn.disabled = false;
}

// tag fields the user is editing: the periodic refresh leaves the table alone
const editing = () => [...document.querySelectorAll('.tagedit input')].some((i) => i === document.activeElement || i.value !== i.dataset.saved);

async function loadNodes(force) {
  if (!force && editing()) return;
  try {
    const nodes = await api('/nodes');
    nodes.sort((a, b) => Number(a.nodeId) - Number(b.nodeId));
    $('nodes').innerHTML = nodes.map((n) => {
      const eps = Object.entries(n.endpoints || {}).filter(([e]) => e !== '0')
        .map(([e, cs]) => '<div class="ep"><b>' + esc(e) + '</b> ' + esc(cs.filter((c) => !/^(Descriptor|Identify|Groups|Binding|FixedLabel|UserLabel)$/.test(c)).join(', ')) + '</div>').join('');
      const tags = (n.tags || []).join(', ');
      return '<tr><td><span class="dot' + (n.online ? ' on' : '') + '" title="' + (n.online ? 'online' : 'offline') + '"></span>' + esc(n.nodeId) + '</td>'
        + '<td>' + esc(n.name) + '<div class="muted ep">' + esc([n.vendorName, n.productName].filter(Boolean).join(' · ')) + '</div></td>'
        + '<td>' + (eps || '<span class="muted">—</span>') + '</td>'
        + '<td><div class="tagedit"><input data-tags="' + esc(n.nodeId) + '" data-saved="' + esc(tags) + '" value="' + esc(tags) + '" placeholder="haus/eg/flur">'
        + '<button data-save="' + esc(n.nodeId) + '">Save</button></div><div class="tagstate" id="tagstate-' + esc(n.nodeId) + '"></div></td>'
        + '<td><button data-node="' + esc(n.nodeId) + '" title="Open a commissioning window, so another app can add this device">Share</button><div class="codes" id="codes-' + esc(n.nodeId) + '"></div></td></tr>';
    }).join('') || '<tr><td colspan="5" class="muted">no nodes</td></tr>';
    for (const n of nodes) loadTagState(n.nodeId);
  } catch (e) { $('nodes').innerHTML = '<tr><td colspan="5">' + esc(e.message) + '</td></tr>'; }
}

/** What the broker made of the tags of a node: per endpoint carried, requested, or not (yet) seen. */
async function loadTagState(nodeId) {
  const el = $('tagstate-' + nodeId);
  if (!el) return;
  try {
    const s = await api('/nodes/' + encodeURIComponent(nodeId) + '/tags');
    const chips = new Map();
    for (const [ep, st] of Object.entries(s.endpoints || {})) {
      const carried = new Map((st.carried || []).map((t) => [t.path, t.origin]));
      for (const path of new Set([...(st.asked || []), ...carried.keys()])) {
        const state = carried.has(path) ? 'carried' : (st.requested || []).includes(path) ? 'requested' : 'asked';
        const title = state === 'carried' ? 'carried (' + carried.get(path) + ')' : state === 'requested' ? 'requested: an administrator must accept it' : 'asked for, the broker has not answered yet';
        const k = path + '|' + state;
        if (!chips.has(k)) chips.set(k, { path, state, title, eps: [] });
        chips.get(k).eps.push(ep);
      }
    }
    el.innerHTML = [...chips.values()].map((c) => '<span class="tag ' + c.state + '" title="' + esc(c.title + ', endpoint ' + c.eps.join(', ')) + '">' + esc(c.path) + '</span>').join('');
  } catch (e) { el.textContent = e.message; }
}

async function saveTags(nodeId, btn) {
  const input = document.querySelector('input[data-tags="' + CSS.escape(nodeId) + '"]');
  btn.disabled = true;
  try {
    const r = await api('/nodes/' + encodeURIComponent(nodeId) + '/tags', { tags: input.value }, 'PUT');
    input.value = input.dataset.saved = r.tags.join(', ');
    $('tagstate-' + nodeId).textContent = 'saved, registering again …';
    setTimeout(() => loadTagState(nodeId), 4000);
  } catch (e) { $('tagstate-' + nodeId).textContent = e.message; }
  btn.disabled = false;
}

$('nodes').addEventListener('click', (ev) => {
  const share_ = ev.target.closest('button[data-node]'); if (share_) share(share_.dataset.node, share_);
  const save = ev.target.closest('button[data-save]'); if (save) saveTags(save.dataset.save, save);
});
$('nodes').addEventListener('keydown', (ev) => {
  const input = ev.target.closest('input[data-tags]');
  if (input && ev.key === 'Enter') saveTags(input.dataset.tags, input.nextElementSibling);
});

pollStatus();
loadNodes(true);
setInterval(() => loadNodes(false), 10000);
</script>
</body>
</html>
`;
