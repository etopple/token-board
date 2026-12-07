// The board page. Plain HTML, CSS and JS; it polls /api/board every 30 seconds.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderPage({ repoUrl = '', boardUrl = '' } = {}) {
  const repo = /^https:\/\/[^\s"'<>]+$/.test(repoUrl) ? repoUrl : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Token Board</title>
<style>
  :root{
    --bg:#0b0d12; --panel:#131722; --panel2:#1a1f2e; --line:#262c3d;
    --text:#e8ebf2; --muted:#8a93a8; --gold:#f5c451; --accent:#6ea8ff; --hot:#ff6b5b; --good:#4fd18b; --warn:#ffb36b;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  .wrap{max-width:980px;margin:0 auto;padding:28px 18px 60px}
  header{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:14px;margin:10px 0 22px}
  h1{margin:6px 0 2px;font-size:30px;letter-spacing:-.5px;color:var(--accent)}
  .sub{color:var(--muted)}
  .controls{display:flex;flex-wrap:wrap;gap:8px}
  .tabs{display:flex;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:4px}
  .tabs button{background:none;border:0;color:var(--muted);padding:8px 14px;border-radius:9px;font:inherit;cursor:pointer}
  .tabs button.on{background:var(--panel2);color:var(--text);outline:1px solid var(--line)}
  .stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:22px}
  .stat{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px}
  .stat b{display:block;font-size:22px;margin-top:2px}
  .stat small{color:var(--muted)}
  .podium{display:grid;grid-template-columns:1fr 1.15fr 1fr;gap:12px;align-items:end;margin-bottom:22px}
  .pod{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:16px;text-align:center;position:relative;min-height:120px}
  .pod.p1{border-color:#5a4a1d;background:#211d12;padding-top:26px}
  .pod .av{width:56px;height:56px;border-radius:50%;margin:0 auto 8px;display:grid;place-items:center;font-weight:800;font-size:20px;color:#0b0d12}
  .pod.p1 .av{width:70px;height:70px;font-size:24px}
  .pod .medal{position:absolute;top:10px;left:12px;font-size:20px}
  .pod .tok{font-size:20px;font-weight:800}
  .pod .name{font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .board{background:var(--panel);border:1px solid var(--line);border-radius:16px;overflow:hidden}
  .row{display:grid;grid-template-columns:44px 1.4fr 2.2fr 110px 92px;gap:12px;align-items:center;padding:12px 16px;border-top:1px solid var(--line)}
  .row:first-child{border-top:0}
  .row.head{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.6px;background:var(--panel2)}
  .rank{font-weight:800;color:var(--muted);text-align:center}
  .who{display:flex;align-items:center;gap:10px;min-width:0}
  .who .av{width:34px;height:34px;flex:none;border-radius:50%;display:grid;place-items:center;font-weight:800;color:#0b0d12;font-size:13px}
  .who .nm{font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .badges{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}
  .badge{font-size:11px;color:var(--muted);background:var(--panel2);border:1px solid var(--line);border-radius:999px;padding:0 7px;white-space:nowrap}
  .badge.unv{color:var(--warn);border-color:#5a3f1d}
  .badge.held{color:var(--hot);border-color:#5a2a24}
  .bar{height:10px;background:var(--panel2);border-radius:99px;overflow:hidden}
  .bar i{display:block;height:100%;border-radius:99px;background:var(--accent);width:0;transition:width .7s cubic-bezier(.2,.8,.2,1)}
  .num{font-weight:750;text-align:right;font-variant-numeric:tabular-nums}
  .delta{font-size:12px;text-align:right;color:var(--muted)}
  .up{color:var(--good)} .down{color:var(--hot)}
  svg.spark{width:100%;height:28px;display:block;margin-top:6px}
  .grid2{display:grid;grid-template-columns:1.3fr 1fr;gap:14px;margin-top:22px}
  .grid2>*{min-width:0}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:16px}
  .card h2{margin:0 0 10px;font-size:15px}
  .feed div{padding:7px 0;border-top:1px solid var(--line);color:var(--muted);font-size:14px}
  .feed div:first-of-type{border-top:0}
  .feed b{color:var(--text)}
  pre{background:#0a0c11;border:1px solid var(--line);border-radius:10px;padding:12px;overflow:auto;font-size:12.5px;color:#cfe1ff;margin:8px 0 0}
  .priv li{margin:4px 0;color:var(--muted)} .priv li b{color:var(--text)}
  .live{display:inline-flex;align-items:center;gap:6px;color:var(--good);font-size:13px}
  .live:before{content:"";width:8px;height:8px;border-radius:50%;background:currentColor}
  .live.off{color:var(--muted)}
  .empty{padding:28px;text-align:center;color:var(--muted)}
  .note{color:var(--muted);font-size:13px;margin-top:10px}
  .period{color:var(--muted);font-size:13px;margin:-8px 0 14px}
  .period b{color:var(--text);font-weight:650}
  a{color:var(--accent)}
  @media (max-width:720px){
    .stats{grid-template-columns:repeat(2,1fr)}
    .controls,.tabs{width:100%}
    .tabs button{flex:1;padding:8px 4px;font-size:14px}
    .row{grid-template-columns:30px 1.5fr 1fr 70px}
    .row .delta,.row.head .dh{display:none}
    .grid2{grid-template-columns:1fr}
    .podium{gap:8px}
    .pod{padding:10px}
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Token Board</h1>
      <div class="sub">Who's building the most. Token totals only: no prompts, no code, no project names. <span class="live off" id="live">connecting</span></div>
    </div>
    <div class="controls">
      <div class="tabs" id="view" title="Verified counts only native telemetry. All adds self-reported days.">
        <button data-v="verified" class="on">Verified</button>
        <button data-v="all">All</button>
      </div>
      <div class="tabs" id="tabs" title="Rank by period">
        <button data-p="week" class="on">7 days</button>
        <button data-p="hour">Hourly</button>
        <button data-p="today">Daily</button>
        <button data-p="thisweek">Weekly</button>
        <button data-p="thismonth">Monthly</button>
      </div>
    </div>
  </header>

  <div class="stats">
    <div class="stat"><small>Crew total</small><b id="sTotal">-</b></div>
    <div class="stat"><small>Builders reporting</small><b id="sPeople">-</b></div>
    <div class="stat"><small>Longest streak</small><b id="sStreak">-</b></div>
    <div class="stat"><small>Biggest single day</small><b id="sBig">-</b></div>
  </div>

  <div class="period" id="periodNote"></div>
  <div class="podium" id="podium"></div>
  <div class="board" id="board"><div class="empty">Loading...</div></div>
  <div class="note" id="viewNote"></div>

  <div class="grid2">
    <div class="card">
      <h2>Activity</h2>
      <div class="feed" id="feed"></div>
    </div>
    <div class="card">
      <h2>What gets reported</h2>
      <ul class="priv">
        <li><b>Kept:</b> your handle, the UTC date and hour, the tool (Claude Code, Codex, Grok or Antigravity) and token counts (input, output, cache read, cache write).</li>
        <li><b>Never kept:</b> prompts, code, file or project names, repos, email, account or session ids, costs.</li>
        <li><b>Verified</b> rows come from the tool's own telemetry. <b>Unverified</b> rows come from the log reporter.</li>
        <li>The code is open source.${repo ? ` <a href="${esc(repo)}">Read it before you join.</a>` : ''}</li>
      </ul>
      <pre># Claude Code: add to ~/.claude/settings.json "env"
CLAUDE_CODE_ENABLE_TELEMETRY=1
OTEL_METRICS_EXPORTER=otlp
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=${esc(boardUrl || 'https://board.example.com')}/v1/metrics
OTEL_EXPORTER_OTLP_METRICS_HEADERS=Authorization=Bearer &lt;your key&gt;</pre>
    </div>
  </div>
</div>

<script>
(function(){
  var PERIODS = { week: 1, hour: 1, today: 1, thisweek: 1, thismonth: 1 };
  var q = new URLSearchParams(location.search);
  var state = { period: PERIODS[q.get('period')] ? q.get('period') : 'week', view: q.get('view') === 'all' ? 'all' : 'verified' };
  var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var md = function(d){ return d ? MON[Number(d.slice(5,7))-1] + ' ' + Number(d.slice(8,10)) : ''; };
  function periodText(d){
    if (d.period === 'hour') return '<b>Hourly:</b> the last 60 minutes, from telemetry only. Self-reported totals have no time of day, so they are not in this view.';
    if (d.period === 'today') return '<b>Daily:</b> today, ' + md(d.today) + ', from midnight Pacific time to now.';
    if (d.period === 'thisweek') return '<b>Weekly:</b> this week, Monday ' + md(d.start) + ' to now, Pacific time.';
    if (d.period === 'thismonth') return '<b>Monthly:</b> this month, ' + md(d.start) + ' to now, Pacific time.';
    return '<b>7 days:</b> the last 7 days by UTC date, ' + md(d.start) + ' to ' + md(d.today) + '.';
  }
  var esc = function(s){ return String(s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); };
  var fmt = function(n){ n = Number(n)||0; if (n >= 1e9) return (n/1e9).toFixed(2)+'B'; if (n >= 1e6) return (n/1e6).toFixed(1)+'M'; if (n >= 1e3) return (n/1e3).toFixed(0)+'K'; return String(n); };
  var color = function(c){ return /^#[0-9a-fA-F]{6}$/.test(c) ? c : '#8a93a8'; };
  var TOOL = { 'claude-code': 'Claude Code', 'codex': 'Codex', 'grok': 'Grok', 'antigravity': 'Antigravity' };
  function spark(vals, c){
    var w = 200, h = 28, mx = Math.max.apply(null, vals.concat([1]));
    var pts = vals.map(function(v,i){ return (i/Math.max(1, vals.length-1))*w + ',' + (h-2-(v/mx)*(h-4)); }).join(' ');
    return '<svg class="spark" viewBox="0 0 '+w+' '+h+'" preserveAspectRatio="none"><polyline fill="none" stroke="'+color(c)+'" stroke-width="2" points="'+pts+'"/></svg>';
  }
  function tags(r){
    var out = r.badges.map(function(b){ return '<span class="badge">'+esc(b)+'</span>'; });
    if (r.unverified) out.push('<span class="badge unv">unverified</span>');
    if (r.held) out.push('<span class="badge held">day under review</span>');
    if (r.mismatch) out.push('<span class="badge unv">sources disagree</span>');
    return out.join('');
  }
  function render(d){
    document.getElementById('periodNote').innerHTML = periodText(d);
    document.getElementById('sTotal').textContent = fmt(d.stats.total);
    document.getElementById('sPeople').textContent = d.stats.builders;
    var ls = d.stats.longestStreak; document.getElementById('sStreak').textContent = ls.handle ? ls.days + ' days · ' + ls.handle : '-';
    var bd = d.stats.biggestDay; document.getElementById('sBig').textContent = bd.handle ? fmt(bd.tokens) + ' · ' + bd.handle : '-';
    document.getElementById('viewNote').textContent = d.view === 'all'
      ? 'All: telemetry where it exists, else self-reported totals (tagged unverified).'
      : 'Verified: native telemetry only. Days above the ceiling are held until the owner checks them.';
    var rows = d.rows;
    var medal = ['\\u{1F947}','\\u{1F948}','\\u{1F949}'], order = [1,0,2];
    document.getElementById('podium').innerHTML = order.filter(function(i){ return rows[i]; }).map(function(i){ var p = rows[i]; return (
      '<div class="pod p'+(i+1)+'"><span class="medal">'+medal[i]+'</span>'+
      '<div class="av" style="background:'+color(p.color)+'">'+esc(p.handle[0].toUpperCase())+'</div>'+
      '<div class="name">'+esc(p.handle)+'</div><div class="tok">'+fmt(p.total)+'</div>'+spark(p.series, p.color)+'</div>'); }).join('');
    if (!rows.length) { document.getElementById('board').innerHTML = '<div class="empty">No tokens in this period yet.</div>'; }
    else {
      var max = rows[0].total || 1;
      document.getElementById('board').innerHTML =
        '<div class="row head"><div>#</div><div>Builder</div><div>Tokens</div><div class="num">Total</div><div class="delta dh">vs last</div></div>' +
        rows.map(function(p){
          var ch = p.change === null ? '<span>new</span>' : '<span class="'+(p.change>=0?'up':'down')+'">'+(p.change>=0?'\\u25B2':'\\u25BC')+' '+Math.abs(p.change).toFixed(0)+'%</span>';
          var rc = p.rankChange ? ' <span class="'+(p.rankChange>0?'up':'down')+'">'+(p.rankChange>0?'+':'')+p.rankChange+'</span>' : '';
          return '<div class="row"><div class="rank">'+p.rank+'</div>'+
            '<div class="who"><div class="av" style="background:'+color(p.color)+'">'+esc(p.handle[0].toUpperCase())+'</div>'+
            '<div style="min-width:0"><div class="nm">'+esc(p.handle)+(p.streak>=7?' \\u{1F525}':'')+'</div><div class="badges">'+tags(p)+'</div></div></div>'+
            '<div class="bar" title="'+esc(p.tools.map(function(t){return TOOL[t]||t;}).join(', '))+'"><i data-w="'+(p.total/max*100).toFixed(1)+'"></i></div>'+
            '<div class="num">'+fmt(p.total)+'</div><div class="delta">'+ch+rc+'</div></div>';
        }).join('');
      requestAnimationFrame(function(){ document.querySelectorAll('.bar i').forEach(function(e){ e.style.width = e.dataset.w + '%'; }); });
    }
    document.getElementById('feed').innerHTML = (d.feed.length ? d.feed : [{kind:'none'}]).map(function(f){
      if (f.kind === 'report') return '<div><b>'+esc(f.handle)+'</b> logged <b>'+fmt(f.tokens)+'</b> on '+esc(TOOL[f.tool]||f.tool)+' for '+esc(f.date)+(f.verified?'':' (unverified)')+'</div>';
      if (f.kind === 'join') return '<div><b>'+esc(f.handle)+'</b> joined the board</div>';
      if (f.kind === 'climber') return '<div><b>'+esc(f.handle)+'</b> climbed the most spots this week</div>';
      if (f.kind === 'streak') return '<div><b>'+esc(f.handle)+'</b> hit a '+f.days+'-day streak \\u{1F525}</div>';
      return '<div>Nothing yet. Be first.</div>';
    }).join('');
  }
  var live = document.getElementById('live');
  function load(){
    fetch('/api/board?period='+state.period+'&view='+state.view, { cache: 'no-store' })
      .then(function(r){ if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function(d){ render(d); live.textContent = 'live'; live.className = 'live'; })
      .catch(function(){ live.textContent = 'offline, retrying'; live.className = 'live off'; });
  }
  function wire(id, attr, key){
    document.getElementById(id).onclick = function(e){ var b = e.target.closest('button'); if (!b) return;
      document.querySelectorAll('#'+id+' button').forEach(function(x){ x.classList.toggle('on', x === b); });
      state[key] = b.dataset[attr];
      try { var u = new URL(location.href); u.searchParams.set(key, state[key]); history.replaceState(null, '', u); } catch (_) {}
      load(); };
  }
  function mark(id, attr, val){ document.querySelectorAll('#'+id+' button').forEach(function(x){ x.classList.toggle('on', x.dataset[attr] === val); }); }
  mark('tabs', 'p', state.period); mark('view', 'v', state.view);
  wire('tabs', 'p', 'period'); wire('view', 'v', 'view');
  load(); setInterval(load, 30000);
})();
</script>
</body>
</html>`;
}
