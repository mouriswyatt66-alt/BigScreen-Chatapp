const logEl = document.getElementById('log');
const searchEl = document.getElementById('search');
const levelEl = document.getElementById('level');
const serviceEl = document.getElementById('service');
const pauseBtn = document.getElementById('pause');
const clearBtn = document.getElementById('clear');
const autoscrollBtn = document.getElementById('autoscroll');
const countEl = document.getElementById('count');
const fileEl = document.getElementById('file');
const statusDot = document.getElementById('statusDot');

let paused = false;
let autoscroll = true;
let entries = [];
const MAX_ENTRIES = 5000;

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function matches(entry) {
  if (levelEl.value && entry.level !== levelEl.value) return false;
  if (serviceEl.value && entry.service !== serviceEl.value) return false;
  const q = searchEl.value.trim().toLowerCase();
  if (q) {
    const hay = (entry.message + ' ' + JSON.stringify(entry.meta || {})).toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function rowHtml(entry) {
  const ts = new Date(entry.ts).toLocaleTimeString('en-US', { hour12: false }) + '.' + String(new Date(entry.ts).getMilliseconds()).padStart(3, '0');
  const metaKeys = entry.meta && Object.keys(entry.meta).length ? escapeHtml(JSON.stringify(entry.meta)) : '';
  return `<div class="row ${entry.level}">
    <span class="ts">${ts}</span>
    <span class="svc">${escapeHtml(entry.service)}</span>
    <span class="lvl ${entry.level}">${escapeHtml(entry.level)}</span>
    <span class="msg">${escapeHtml(entry.message)}${metaKeys ? ` <span class="meta">${metaKeys}</span>` : ''}</span>
  </div>`;
}

function render() {
  const visible = entries.filter(matches);
  logEl.innerHTML = visible.map(rowHtml).join('');
  countEl.textContent = `${visible.length} shown / ${entries.length} total`;
  if (autoscroll) logEl.scrollTop = logEl.scrollHeight;
}

function addEntry(entry) {
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
  if (paused) return;
  if (matches(entry)) {
    logEl.insertAdjacentHTML('beforeend', rowHtml(entry));
    while (logEl.childElementCount > MAX_ENTRIES) logEl.removeChild(logEl.firstChild);
    countEl.textContent = `${logEl.childElementCount} shown / ${entries.length} total`;
    if (autoscroll) logEl.scrollTop = logEl.scrollHeight;
  }
}

function parse(line) {
  try { return JSON.parse(line); } catch (err) { return null; }
}

const tokenStats = { total: 0, access: 0, refresh: 0, cached: 0, events: [], peak: 0 };
const SPARK_BUCKETS = 30;
let displayedTotal = 0;

const tokenTotalEl = document.getElementById('tokenTotal');
const tokenAccessEl = document.getElementById('tokenAccess');
const tokenRefreshEl = document.getElementById('tokenRefresh');
const tokenCachedEl = document.getElementById('tokenCached');
const rateNowEl = document.getElementById('rateNow');
const ratePeakEl = document.getElementById('ratePeak');
const rateFillEl = document.getElementById('rateFill');
const sparkEl = document.getElementById('spark');

const sparkBars = [];
for (let i = 0; i < SPARK_BUCKETS; i++) {
  const b = document.createElement('div');
  b.style.height = '2px';
  sparkEl.appendChild(b);
  sparkBars.push(b);
}

function animateNumber(el, from, to) {
  const start = performance.now();
  const dur = 500;
  el.dataset.target = String(to);
  function step(now) {
    if (el.dataset.target !== String(to)) return;
    const t = Math.min((now - start) / dur, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = Math.round(from + (to - from) * eased).toLocaleString();
    if (t < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
  setTimeout(() => {
    if (el.dataset.target === String(to)) el.textContent = to.toLocaleString();
  }, dur + 80);
}

function countToken(event) {
  const amount = Math.max(0, Number(event.totalTokens) || 0);
  tokenStats.total += amount;
  tokenStats.access += Math.max(0, Number(event.inputTokens) || 0);
  tokenStats.refresh += Math.max(0, Number(event.outputTokens) || 0);
  tokenStats.cached += Math.max(0, Number(event.cachedTokens) || 0);
  tokenStats.events.push({ time: new Date(event.ts || Date.now()).getTime(), amount });
}

function bumpTokenDisplay(animate) {
  if (animate && tokenStats.total !== displayedTotal) {
    animateNumber(tokenTotalEl, displayedTotal, tokenStats.total);
    tokenTotalEl.classList.remove('bump');
    void tokenTotalEl.offsetWidth;
    tokenTotalEl.classList.add('bump');
    rateFillEl.classList.remove('pulse');
    void rateFillEl.offsetWidth;
    rateFillEl.classList.add('pulse');
  } else {
    tokenTotalEl.textContent = tokenStats.total.toLocaleString();
  }
  displayedTotal = tokenStats.total;
  tokenAccessEl.textContent = tokenStats.access.toLocaleString();
  tokenRefreshEl.textContent = tokenStats.refresh.toLocaleString();
  tokenCachedEl.textContent = tokenStats.cached.toLocaleString();
}

function refreshRate() {
  const now = Date.now();
  tokenStats.events = tokenStats.events.filter((event) => now - event.time < 60000);
  const perMin = tokenStats.events.reduce((sum, event) => sum + event.amount, 0);
  if (perMin > tokenStats.peak) tokenStats.peak = perMin;
  const scale = Math.max(tokenStats.peak, 10);
  const pct = Math.min((perMin / scale) * 100, 100);
  rateFillEl.style.width = pct + '%';
  rateNowEl.textContent = perMin + ' tokens / min';
  ratePeakEl.textContent = 'peak ' + tokenStats.peak;

  const bucketMs = 2000;
  const counts = new Array(SPARK_BUCKETS).fill(0);
  for (const event of tokenStats.events) {
    const idx = SPARK_BUCKETS - 1 - Math.floor((now - event.time) / bucketMs);
    if (idx >= 0 && idx < SPARK_BUCKETS) counts[idx] += event.amount;
  }
  const max = Math.max(1, ...counts);
  counts.forEach((c, i) => { sparkBars[i].style.height = (2 + (c / max) * 38) + 'px'; });
}
setInterval(refreshRate, 1000);

async function init() {
  try {
    const info = await (await fetch('/api/info')).json();
    document.getElementById('title').textContent = info.appName + ' — Live Logs';
    document.title = info.appName + ' — Logs';
    fileEl.textContent = info.logFile;
  } catch (err) { /* ignore */ }

  try {
    const data = await (await fetch('/api/tail?lines=5000')).json();
    entries = data.lines.map(parse).filter(Boolean);
    entries = entries.slice(-MAX_ENTRIES);
    render();
  } catch (err) { /* ignore */ }

  const es = new EventSource('/stream');
  es.onmessage = (ev) => { const entry = parse(ev.data); if (entry) addEntry(entry); };
  es.onopen = () => { statusDot.style.background = '#57f287'; statusDot.style.boxShadow = '0 0 8px #57f287'; };
  es.onerror = () => { statusDot.style.background = '#ed4245'; statusDot.style.boxShadow = '0 0 8px #ed4245'; };

  try {
    const usage = await (await fetch('/api/ai-usage?limit=5000')).json();
    for (const event of usage.events || []) countToken(event);
    bumpTokenDisplay(false);
    refreshRate();
  } catch (err) { /* ignore */ }

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const usageSocket = new WebSocket(`${protocol}//${location.host}/usage-stream`);
  usageSocket.onmessage = (message) => {
    const event = parse(message.data);
    if (!event || event.type !== 'ai_usage') return;
    countToken(event);
    bumpTokenDisplay(true);
    refreshRate();
  };
}

pauseBtn.addEventListener('click', () => {
  paused = !paused;
  pauseBtn.textContent = paused ? 'Resume' : 'Pause';
  pauseBtn.classList.toggle('active', paused);
  if (!paused) render();
});
clearBtn.addEventListener('click', () => { entries = []; render(); });
autoscrollBtn.addEventListener('click', () => {
  autoscroll = !autoscroll;
  autoscrollBtn.classList.toggle('active', autoscroll);
});
[searchEl, levelEl, serviceEl].forEach((el) => el.addEventListener('input', render));

init();
