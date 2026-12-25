/**
 * Dashboard HTML shell (epic AIPP-11, subtask 11.1).
 *
 * A self-contained, dependency-free page (rebranded aiproviderproxy) that polls
 * the local dashboard API. No external resources are loaded and no analytics
 * ping is sent (the legacy dashboard telemetry is deleted).
 *
 * Second generation (Task 123): budget and overflow spend, local keys,
 * sessions with a timeline, a live tail of requests, the route one request
 * took, and the outbox's dead letters with a redrive action. The rules of
 * the first page hold for all of it: every value that came from a request,
 * a response or a log is escaped before it is put into the page, a row is
 * told apart by a data attribute and never by generated script, and the
 * page talks to nothing but this gateway. Request and response content is
 * shown only when the API returns it, which it does only while content
 * logging is on.
 */

/** The dashboard page HTML. Static and self-contained. */
export function dashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>aiproviderproxy dashboard</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 1.5rem; background: #0f1115; color: #e6e6e6; }
  h1 { font-size: 1.25rem; } h2 { font-size: 1rem; margin-top: 1.5rem; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 0.75rem; }
  .card { background: #171a21; border: 1px solid #262b36; border-radius: 8px; padding: 0.75rem 1rem; }
  .card .n { font-size: 1.5rem; font-weight: 600; } .card .l { color: #8b93a1; font-size: 0.8rem; }
  table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
  th, td { text-align: left; padding: 0.35rem 0.5rem; border-bottom: 1px solid #262b36; }
  .ok { color: #4ade80; } .bad { color: #f87171; }
  .l { color: #8b93a1; font-size: 0.8rem; }
  tr.pick { cursor: pointer; } tr.pick:hover { background: #1d212b; }
  button { background: #262b36; color: #e6e6e6; border: 1px solid #3a4150; border-radius: 6px; padding: 0.3rem 0.7rem; cursor: pointer; }
  #detail:empty { display: none; }
  #detail { background: #171a21; border: 1px solid #3a4150; border-radius: 8px; padding: 0.25rem 1rem 1rem; margin-top: 1rem; }
  pre { white-space: pre-wrap; word-break: break-word; background: #0f1115; padding: 0.75rem; border-radius: 6px; max-height: 24rem; overflow: auto; font-size: 0.8rem; }
</style>
</head>
<body>
<h1>aiproviderproxy &mdash; local dashboard</h1>
<div class="grid" id="summary"></div>
<h2>Budget and overflow</h2>
<div class="grid" id="budget"></div>
<h2>Subscription windows</h2>
<div class="grid" id="windows"></div>
<h2>Prompt cache</h2>
<div class="grid" id="cache"></div>
<h2>Exporter health</h2>
<div class="grid" id="exporter"></div>
<div id="deadnote" class="l"></div>
<div id="dead"></div>
<div id="conformance"></div>
<h2>Local keys</h2>
<table><thead><tr><th>key</th><th>requests</th><th>cost</th></tr></thead><tbody id="keys"></tbody></table>
<h2>Sessions</h2>
<table><thead><tr><th>last request</th><th>session</th><th>requests</th><th>models</th><th>tokens in/out</th><th>cost</th><th>key</th></tr></thead><tbody id="sessions"></tbody></table>
<h2>Recent requests <label class="l"><input type="checkbox" id="live" /> live tail</label></h2>
<p class="l">Costs in the tables are of requests with a known price.</p><table id="runs"><thead><tr><th>time</th><th>provider</th><th>model</th><th>outcome</th><th>tokens</th><th>cost</th></tr></thead><tbody></tbody></table>
<div id="detail"></div>
<script>
async function j(u){ const r = await fetch(u); if(!r.ok) throw new Error(u+': '+r.status); return r.json(); }
// Every value that came from a request, a response or the log is escaped
// before it is put into the page (Task 93): model names and outcomes are
// client- or upstream-influenced.
function esc(v){ return String(v).replace(/[&<>"']/g,function(c){ return '&#'+c.charCodeAt(0)+';'; }); }
function card(l,n){ return '<div class="card"><div class="n">'+n+'</div><div class="l">'+l+'</div></div>'; }
function el(id){ return document.getElementById(id); }
// A part of the page whose data is not there shows nothing rather than
// stopping the parts after it.
function quiet(u){ return j(u).catch(function(){ return null; }); }
function money(v){ return '$'+(Number(v)||0).toFixed(2); }
function count(v){ return v == null ? '?' : esc(v); }
function dur(ms){ ms = Number(ms)||0; return ms < 1000 ? Math.round(ms)+' ms' : ms < 60000 ? (ms/1000).toFixed(1)+' s' : Math.floor(ms/60000)+' min '+Math.round(ms%60000/1000)+' s'; }
function meter(label, used, limit){
  const over = limit > 0 && used >= limit;
  return '<div class="card"><div class="n '+(over?'bad':'ok')+'">'+money(used)+'</div><div class="l">'+label+(limit > 0 ? ' of '+money(limit) : '')+'</div></div>';
}
// The requests the table shows, newest first.
let shown = [];
const SHOWN_MAX = 300;
// A plan request costs nothing per token; an unknown cost is not $0.
function costOf(r){ return r.costEstimateUsd == null ? (r.credentialClass === 'subscription' ? 'plan' : '?') : esc(Number(r.costEstimateUsd).toFixed(4)); }
function runRow(r){
  return '<tr class="pick" data-run="'+esc(r.id)+'"><td>'+esc(r.timestamp)+'</td><td>'+esc(r.provider)+'</td><td>'+esc(r.routedModel)+'</td>'+
    '<td class="'+(r.success?'ok':'bad')+'">'+esc(r.outcome)+'</td>'+
    '<td>'+(r.inputTokens==null?'?':esc(r.inputTokens))+'/'+(r.outputTokens==null?'?':esc(r.outputTokens))+'</td><td>'+costOf(r)+'</td></tr>';
}
function renderRuns(){ document.querySelector('#runs tbody').innerHTML = shown.map(runRow).join(''); }
// Live tail: only what is newer than the newest row is asked for.
async function tail(){
  const live = el('live');
  if (!live || !live.checked) return;
  const newest = shown.length > 0 ? Date.parse(shown[0].timestamp) : 0;
  const fresh = await quiet('/api/runs?limit=200'+(newest > 0 ? '&since='+newest : ''));
  if (!fresh || fresh.length === 0) return;
  const have = {};
  shown.forEach(function(r){ have[r.id] = true; });
  const added = fresh.filter(function(r){ return !have[r.id]; });
  if (added.length === 0) return;
  shown = added.concat(shown).slice(0, SHOWN_MAX);
  renderRuns();
}
async function refreshBudget(){
  const b = await quiet('/api/budget');
  const o = await quiet('/api/overflow');
  let h = '';
  if (!b) h += card('budget', '&ndash;');
  else if (!b.enabled) h += card('budget', 'off');
  else {
    h += meter('spent today', b.dailySpend, b.dailyLimit) + meter('spent this hour', b.hourlySpend, b.hourlyLimit);
    if (b.monthlyLimit > 0) h += meter('spent this month', b.monthlySpend, b.monthlyLimit);
    if (b.breached) h += '<div class="card"><div class="n bad">'+esc(b.breachType)+'</div><div class="l">budget breached</div></div>';
    if (b.unpricedEvents > 0) h += card('requests without a price', esc(b.unpricedEvents));
    if (b.uncertainEvents > 0) h += card('requests with unknown usage', esc(b.uncertainEvents));
    if (b.subscriptionEvents > 0) h += card('on a subscription, worth at API prices', money(b.subscriptionEquivalentUsd));
  }
  if (o) h += o.mode === 'off' ? card('overflow', 'off') :
    meter('overflow this month ('+esc(o.mode)+')', (Number(o.bookedUsd)||0)+(Number(o.reservedUsd)||0), o.capUsd);
  el('budget').innerHTML = h;
}
function renderKeys(s){
  const keys = Object.keys((s && s.byClientKey) || {}).sort();
  el('keys').innerHTML = keys.length === 0 ? '<tr><td colspan="3" class="l">no request presented a local key</td></tr>' :
    keys.map(function(k){ const v = s.byClientKey[k]; return '<tr><td>'+esc(k)+'</td><td>'+esc(v.requests)+'</td><td>'+esc(money(v.costUsd))+'</td></tr>'; }).join('');
}
async function refreshSessions(){
  const list = await quiet('/api/sessions');
  if (!list) return;
  el('sessions').innerHTML = list.length === 0 ? '<tr><td colspan="7" class="l">no session yet</td></tr>' :
    list.map(function(s){
      return '<tr class="pick" data-session="'+esc(s.sessionId)+'"><td>'+esc(s.lastAt)+'</td><td>'+esc(String(s.sessionId).slice(0,8))+'</td>'+
        '<td>'+esc(s.requests)+(s.failures > 0 ? ' <span class="bad">('+esc(s.failures)+' failed)</span>' : '')+'</td>'+
        '<td>'+esc((s.models || []).join(', '))+'</td><td>'+esc(s.inputTokens)+'/'+esc(s.outputTokens)+'</td>'+
        '<td>'+esc(money(s.costUsd))+'</td><td>'+esc((s.clientKeys || []).join(', '))+'</td></tr>';
    }).join('');
}
async function refreshConformance(){
  const c = await quiet('/api/conformance');
  if (!c) return;
  if (!c.targets || c.targets.length === 0) { el('conformance').innerHTML = ''; return; }
  const run = c.lastRun;
  let h = '<h2>Provider conformance</h2>';
  if (!run) {
    h += '<p class="l">no probe has run yet'+(c.enabled ? '' : '; the schedule is off')+'</p>';
  } else {
    h += '<p class="l">last probe '+esc(run.startedAt)+' ('+esc(run.trigger)+')'+(c.nextDueAt ? ', next from '+esc(c.nextDueAt) : '')+'</p>'+
      '<table><thead><tr><th>model</th><th>check</th><th>result</th><th>seen</th><th>took</th></tr></thead><tbody>'+
      run.targets.map(function(t){
        if (t.skipped) return '<tr><td>'+esc(t.model)+'</td><td colspan="4">skipped: '+esc(t.skipped)+'</td></tr>';
        return t.checks.map(function(k){
          return '<tr><td>'+esc(t.model)+'</td><td>'+esc(k.check)+'</td><td class="'+(k.ok ? 'ok' : 'bad')+'">'+(k.ok ? 'ok' : 'failed')+'</td>'+
            '<td>'+esc(k.detail)+'</td><td>'+esc(k.latencyMs === undefined ? '' : dur(k.latencyMs))+'</td></tr>';
        }).join('');
      }).join('')+'</tbody></table>';
  }
  el('conformance').innerHTML = h;
}
async function refreshDead(){
  const d = await quiet('/api/exporter/dead');
  if (!d) return;
  el('dead').innerHTML = d.total === 0 ? '' :
    '<p><span class="bad">'+esc(d.total)+' event(s) could not be delivered to Tokemetry.</span> <button data-action="redrive">Put them back in the queue</button></p>'+
    '<table><thead><tr><th>events</th><th>last error</th></tr></thead><tbody>'+
    d.byError.map(function(e){ return '<tr><td>'+esc(e.count)+'</td><td>'+esc(e.error || '(no error recorded)')+'</td></tr>'; }).join('')+'</tbody></table>'+
    '<table><thead><tr><th>dead since</th><th>attempts</th><th>provider</th><th>model</th><th>request</th></tr></thead><tbody>'+
    d.rows.map(function(r){
      return '<tr'+(r.logicalRequestId ? ' class="pick" data-run="'+esc(r.logicalRequestId)+'"' : '')+'><td>'+esc(r.deadAt ? new Date(r.deadAt).toISOString() : '')+'</td><td>'+esc(r.attempts)+'</td>'+
        '<td>'+esc(r.provider || '')+'</td><td>'+esc(r.model || '')+'</td><td>'+esc(String(r.logicalRequestId || '').slice(0,8))+'</td></tr>';
    }).join('')+'</tbody></table>'+
    (d.total > d.rows.length ? '<p class="l">the oldest '+esc(d.rows.length)+' of '+esc(d.total)+' are listed</p>' : '');
}
// The page's one change. A POST with a JSON content type from this
// origin: the gateway refuses it from anywhere else.
async function redrive(){
  let note;
  try {
    const r = await fetch('/api/exporter/redrive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const d = await r.json();
    note = r.ok ? esc(d.revived)+' event(s) put back in the queue' : 'not done: '+esc(d.error || r.status);
  } catch (err) { note = 'not done: '+esc(err && err.message || err); }
  el('deadnote').innerHTML = note;
  await refreshDead();
}
function openDetail(html){
  const d = el('detail');
  d.innerHTML = html;
  // It stands below the lists: without this a click seems to do nothing.
  if (d.scrollIntoView) d.scrollIntoView();
}
async function showSession(id){
  const d = await quiet('/api/sessions/'+encodeURIComponent(id));
  const runs = (d && d.runs) || [];
  let before = 0;
  openDetail('<h2>Session '+esc(id)+' <button data-action="close">close</button></h2>'+
    (runs.length === 0 ? '<p class="l">no request of this session is among the newest requests</p>' :
    '<table><thead><tr><th>time</th><th>after</th><th>model</th><th>outcome</th><th>tokens in/out</th><th>read from cache</th><th>took</th><th>cost</th></tr></thead><tbody>'+
    runs.map(function(r){
      const at = Date.parse(r.timestamp);
      const gap = before > 0 && at >= before ? dur(at-before) : '';
      before = at;
      return '<tr class="pick" data-run="'+esc(r.id)+'"><td>'+esc(r.timestamp)+'</td><td>'+esc(gap)+'</td><td>'+esc(r.routedModel)+'</td>'+
        '<td class="'+(r.success?'ok':'bad')+'">'+esc(r.outcome)+'</td><td>'+count(r.inputTokens)+'/'+count(r.outputTokens)+'</td>'+
        '<td>'+count(r.cacheReadTokens)+'</td><td>'+esc(dur(r.latencyMs))+'</td><td>'+costOf(r)+'</td></tr>';
    }).join('')+'</tbody></table>'));
}
let contentKey = null;
async function showRun(id){
  let key = null;
  try { key = sessionStorage.getItem('aipp-content-key'); } catch (e) { key = contentKey; }
  let run = null;
  try {
    const r = await fetch('/api/runs/'+encodeURIComponent(id), key ? { headers: { 'x-aipp-content-key': key } } : {});
    if (r.ok) run = await r.json();
  } catch (e) { /* shown as missing */ }
  const route = await quiet('/api/runs/'+encodeURIComponent(id)+'/route');
  const attempts = (route && route.attempts) || [];
  const field = function(l, v){ return v == null || v === '' ? '' : '<tr><td class="l">'+l+'</td><td>'+esc(v)+'</td></tr>'; };
  let h = '<h2>Request '+esc(id)+' <button data-action="close">close</button></h2>';
  if (!run) h += '<p class="l">this request is no longer in the history log</p>';
  else {
    h += '<table><tbody>'+field('time', run.timestamp)+field('asked for', run.requestedModel)+field('served by', run.provider+' / '+run.routedModel)+
      field('outcome', run.outcome)+field('tokens in / out', (run.inputTokens == null ? '?' : run.inputTokens)+' / '+(run.outputTokens == null ? '?' : run.outputTokens))+
      field('read from cache', run.cacheReadTokens)+field('took', dur(run.latencyMs))+field('cost estimate', costOf(run))+
      field('credential', run.credentialClass)+field('session', run.sessionId)+field('local key', run.clientKey)+'</tbody></table>';
    if (run.sessionId) h += '<p><button data-session="'+esc(run.sessionId)+'">show its session</button></p>';
  }
  h += '<h2>Route</h2>'+(attempts.length === 0 ? '<p class="l">the routing log has no record of this request</p>' :
    '<table><thead><tr><th>#</th><th>provider</th><th>model</th><th>outcome</th><th>status</th><th>took</th><th>why</th><th>skipped before it</th></tr></thead><tbody>'+
    attempts.map(function(a){
      const why = [a.policy, a.reason, a.fallbackFrom ? 'after '+a.fallbackFrom+(a.fallbackTrigger ? ' ('+a.fallbackTrigger+')' : '') : ''].filter(Boolean).join('; ');
      return '<tr><td>'+esc(a.attemptIndex)+'</td><td>'+esc(a.provider)+'</td><td>'+esc(a.routedModel)+'</td><td class="'+(a.success?'ok':'bad')+'">'+esc(a.outcome)+'</td>'+
        '<td>'+esc(a.httpStatus == null ? '' : a.httpStatus)+'</td><td>'+esc(dur(a.latencyMs))+'</td><td>'+esc(why)+'</td><td>'+esc((a.eligibilityExclusions || []).join(', '))+'</td></tr>';
    }).join('')+'</tbody></table>');
  // Content is there only while content logging is on.
  if (run && run.content !== undefined) h += '<h2>Content</h2><pre>'+esc(JSON.stringify(run.content, null, 2))+'</pre>';
  else if (run && run.contentLocked) h += '<h2>Content</h2><p class="l">Prompts and answers are locked. Run <code>aipp content-log key</code> and paste the key here; it is kept until this tab closes.</p>'+
    '<p><input id="contentkey" type="password" autocomplete="off" aria-label="content key" /> <button data-action="unlock" data-id="'+esc(id)+'">show</button></p>';
  else if (run) h += '<p class="l">Request and response content is not shown: none was recorded for this request (content logging is off, or was when it ran).</p>';
  openDetail(h);
}
if (document.addEventListener) document.addEventListener('click', function(ev){
  const target = ev.target;
  if (!target || !target.closest) return;
  const action = target.closest('[data-action]');
  if (action) {
    if (action.getAttribute('data-action') === 'redrive') redrive();
    else if (action.getAttribute('data-action') === 'unlock') {
      contentKey = el('contentkey').value.trim();
      try { sessionStorage.setItem('aipp-content-key', contentKey); } catch (e) { /* this page only */ }
      showRun(action.getAttribute('data-id'));
    }
    else if (action.getAttribute('data-action') === 'close') el('detail').innerHTML = '';
    return;
  }
  const run = target.closest('[data-run]');
  if (run) { showRun(run.getAttribute('data-run')); return; }
  const session = target.closest('[data-session]');
  if (session) showSession(session.getAttribute('data-session'));
});
async function refresh(){
  try {
    const s = await j('/api/summary');
    renderKeys(s);
    document.getElementById('summary').innerHTML =
      card('requests', s.totalRequests) +
      card('success', (s.successRate*100).toFixed(0)+'%') +
      card(s.unpricedRequests > 0 ? 'cost (USD), '+s.unpricedRequests+' without a price' : 'cost (USD)', (s.unpricedRequests > 0 ? '&ge; ' : '')+s.totalCostUsd.toFixed(4)) +
      card('in tokens', s.totalInputTokens) +
      card('out tokens', s.totalOutputTokens);
    const w = await j('/api/subscription-windows');
    const warnAt = Math.min.apply(null, w.thresholds || [80]);
    document.getElementById('windows').innerHTML = !w.enabled ? card('subscription windows', 'off') :
      w.snapshots.length === 0 ? card('no reading yet', '&ndash;') :
      w.snapshots.map(function(s){ return s.windows.map(function(x, i){
        const p = Math.round(x.utilization*100);
        const left = x.resetsAt ? Math.max(0, Math.round((x.resetsAt-Date.now())/3600000)) + 'h to reset' : 'reset unknown';
        // Task 116: where the window is heading, from the gateway's forecast.
        const f = (s.forecast || [])[i] || {};
        const span = function(ms){ const m = Math.max(0, Math.round(ms/60000)); return m >= 1440 ? Math.floor(m/1440)+'d '+Math.floor(m%1440/60)+'h' : m >= 60 ? Math.floor(m/60)+'h '+(m%60)+'m' : m+'m'; };
        const heading = f.state === 'runs-out' ? (f.exhaustsAt <= Date.now() ? 'may be used up by now' : 'runs out in about '+span(f.exhaustsAt-Date.now())) :
          f.state === 'holds' ? 'about '+Math.round(f.projectedAtReset*100)+'% at reset' :
          f.state === 'exhausted' ? 'used up' :
          f.state === 'reset' ? 'has reset since this reading' : '';
        const bad = f.state !== 'reset' && (p >= warnAt || f.state === 'runs-out' || f.state === 'exhausted');
        return '<div class="card"><div class="n '+(bad?'bad':'ok')+'">'+p+'%</div><div class="l">'+esc(x.window)+' window, '+(f.state === 'reset' ? heading : left+(heading ? ', '+heading : ''))+'</div></div>';
      }).join('') + (s.planStopped ? '<div class="card"><div class="n bad">stopped</div><div class="l">the plan refused the last request</div></div>' : ''); }).join('');
    // Task 118: the share of each session's prompt read from cache.
    const c = await j('/api/cache-health');
    const causes = { 'idle': 'a break longer than the cache lifetime', 'tools-changed': 'the tool list changed between turns', 'system-changed': 'the system prompt changed between turns', 'new-context': 'a new or compacted conversation', 'model-changed': 'the model changed' };
    document.getElementById('cache').innerHTML = !c.enabled ? card('prompt cache health', 'off') :
      c.reports.length === 0 ? card('no cached session lately', '&ndash;') :
      c.reports.map(function(r){
        const bad = r.state === 'degraded';
        const top = Object.keys(r.causes).sort(function(a, b){ return r.causes[b]-r.causes[a]; })[0];
        const note = bad ? 'not reused'+(causes[top] ? ': '+causes[top] : '') : r.state === 'warming' ? 'too few requests to judge' : 'read from cache';
        return '<div class="card"><div class="n '+(bad?'bad':'ok')+'">'+Math.round(r.readShare*100)+'%</div><div class="l">'+esc(String(r.sessionId).slice(0,8))+' '+esc(r.model)+', '+note+' ('+esc(r.requests)+' requests)</div></div>';
      }).join('');
    const e = await j('/api/exporter');
    document.getElementById('exporter').innerHTML =
      card('queue depth', e.pending) +
      card('exported', e.exported) +
      card('dead-lettered', e.dead) +
      '<div class="card"><div class="n '+(e.healthy?'ok':'bad')+'">'+(e.healthy?'healthy':'degraded')+'</div><div class="l">status</div></div>';
    const latest = await j('/api/runs');
    // While the live tail runs it owns the list: a refresh must not cut it
    // back to the newest hundred.
    const live = el('live');
    if (!(live && live.checked) || shown.length === 0) shown = latest;
    renderRuns();
    await refreshBudget();
    await refreshSessions();
    await refreshDead();
    await refreshConformance();
  } catch (err) { console.error(err); }
}
refresh();
setInterval(refresh, 5000);
setInterval(tail, 2000);
</script>
</body>
</html>`;
}
