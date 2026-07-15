const container = document.getElementById('particles');
for (let i = 0; i < 24; i++) {
  const p = document.createElement('div');
  p.className = 'particle';
  p.style.left = Math.random() * 100 + '%';
  p.style.animationDuration = (6 + Math.random() * 10) + 's';
  p.style.animationDelay = (Math.random() * 8) + 's';
  const size = 3 + Math.random() * 6;
  p.style.width = size + 'px';
  p.style.height = size + 'px';
  container.appendChild(p);
}

async function loadName() {
  try {
    const cfg = await (await fetch('/api/config')).json();
    document.getElementById('appName').textContent = cfg.appName;
    document.title = cfg.appName + ' — Maintenance';
  } catch (err) { /* ignore */ }
}

async function poll() {
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    const data = await res.json();
    if (!data.maintenance) {
      document.getElementById('statusText').textContent = 'Service restored — reconnecting…';
      setTimeout(() => { location.href = '/'; }, 1200);
      return;
    }
    document.getElementById('statusText').textContent = 'Maintenance in progress — this page updates automatically';
  } catch (err) {
    document.getElementById('statusText').textContent = 'Waiting for the server…';
  }
  setTimeout(poll, 5000);
}

loadName();
poll();
