/**
 * Dashboard HTML shell (epic AIPP-11, subtask 11.1).
 *
 * A self-contained, dependency-free page (rebranded aiproviderproxy) that polls
 * the local dashboard API. No external resources are loaded and no analytics
 * ping is sent (the legacy dashboard telemetry is deleted).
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
</style>
</head>
<body>
<h1>aiproviderproxy &mdash; local dashboard</h1>
<div class="grid" id="summary"></div>
<h2>Subscription windows</h2>
<div class="grid" id="windows"></div>
<h2>Prompt cache</h2>
<div class="grid" id="cache"></div>
<h2>Exporter health</h2>
<div class="grid" id="exporter"></div>
<h2>Recent requests</h2>
<table id="runs"><thead><tr><th>time</th><th>provider</th><th>model</th><th>outcome</th><th>tokens</th><th>cost</th></tr></thead><tbody></tbody></table>
<script>
async function j(u){ const r = await fetch(u); if(!r.ok) throw new Error(u+': '+r.status); return r.json(); }
// Every value that came from a request, a response or the log is escaped
// before it is put into the page (Task 93): model names and outcomes are
// client- or upstream-influenced.
function esc(v){ return String(v).replace(/[&<>"']/g,function(c){ return '&#'+c.charCodeAt(0)+';'; }); }
function card(l,n){ return '<div class="card"><div class="n">'+n+'</div><div class="l">'+l+'</div></div>'; }
async function refresh(){
  try {
    const s = await j('/api/summary');
    document.getElementById('summary').innerHTML =
      card('requests', s.totalRequests) +
      card('success', (s.successRate*100).toFixed(0)+'%') +
      card('cost (USD)', s.totalCostUsd.toFixed(4)) +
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
        const heading = f.state === 'runs-out' ? 'runs out in about '+span(f.exhaustsAt-Date.now()) :
          f.state === 'holds' ? 'about '+Math.round(f.projectedAtReset*100)+'% at reset' :
          f.state === 'exhausted' ? 'used up' :
          f.state === 'reset' ? 'has reset since this reading' : '';
        const bad = p >= warnAt || f.state === 'runs-out' || f.state === 'exhausted';
        return '<div class="card"><div class="n '+(bad?'bad':'ok')+'">'+p+'%</div><div class="l">'+esc(x.window)+' window, '+(f.state === 'reset' ? heading : left+(heading ? ', '+heading : ''))+'</div></div>';
      }).join(''); }).join('');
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
    const runs = await j('/api/runs');
    document.querySelector('#runs tbody').innerHTML = runs.map(function(r){
      return '<tr><td>'+esc(r.timestamp)+'</td><td>'+esc(r.provider)+'</td><td>'+esc(r.routedModel)+'</td>'+
        '<td class="'+(r.success?'ok':'bad')+'">'+esc(r.outcome)+'</td>'+
        '<td>'+(r.inputTokens==null?'?':esc(r.inputTokens))+'/'+(r.outputTokens==null?'?':esc(r.outputTokens))+'</td><td>'+esc((Number(r.costEstimateUsd)||0).toFixed(4))+'</td></tr>';
    }).join('');
  } catch (err) { console.error(err); }
}
refresh();
setInterval(refresh, 5000);
</script>
</body>
</html>`;
}
