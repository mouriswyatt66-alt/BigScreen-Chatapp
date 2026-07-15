const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const config = require('../shared/config');
const { LOG_FILE, createLogger } = require('../shared/logger');

const log = createLogger('logger');
const PUBLIC_DIR = path.join(__dirname, 'public');
const clients = new Set();
const usageClients = new Set();
const USAGE_FILE = path.join(config.logDir, 'ai-usage.jsonl');

function ensureLogFile() {
  if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, '');
}
ensureLogFile();
if (!fs.existsSync(USAGE_FILE)) fs.writeFileSync(USAGE_FILE, '');

let lastSize = fs.statSync(LOG_FILE).size;
let pending = '';

function pushLine(line) {
  if (!line.trim()) return;
  for (const res of clients) {
    res.write(`data: ${line}\n\n`);
  }
}

function readNew() {
  try {
    const stats = fs.statSync(LOG_FILE);
    if (stats.size < lastSize) { lastSize = 0; pending = ''; }
    if (stats.size === lastSize) return;
    const stream = fs.createReadStream(LOG_FILE, { start: lastSize, end: stats.size });
    lastSize = stats.size;
    stream.on('data', (chunk) => {
      pending += chunk.toString();
      let idx;
      while ((idx = pending.indexOf('\n')) !== -1) {
        pushLine(pending.slice(0, idx));
        pending = pending.slice(idx + 1);
      }
    });
  } catch (err) {
    /* file rotating */
  }
}

fs.watchFile(LOG_FILE, { interval: 500 }, readNew);

function tail(lines) {
  try {
    const content = fs.readFileSync(LOG_FILE, 'utf8').trim();
    if (!content) return [];
    const all = content.split('\n');
    return all.slice(Math.max(0, all.length - lines));
  } catch (err) {
    return [];
  }
}

function usageTail(lines = 500) {
  try {
    const content = fs.readFileSync(USAGE_FILE, 'utf8').trim();
    if (!content) return [];
    return content.split('\n').slice(-lines).map((line) => JSON.parse(line));
  } catch (err) {
    return [];
  }
}

function usageSummary(events) {
  return events.reduce((summary, event) => {
    summary.inputTokens += event.inputTokens;
    summary.outputTokens += event.outputTokens;
    summary.cachedTokens += event.cachedTokens;
    summary.totalTokens += event.totalTokens;
    return summary;
  }, { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function readJson(req, limit = 32768) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > limit) reject(new Error('Payload too large')); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (err) { reject(err); } });
    req.on('error', reject);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write(': connected\n\n');
    clients.add(res);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(keepAlive); clients.delete(res); });
    return;
  }

  if (url.pathname === '/api/tail') {
    const n = Math.min(Math.max(Number(url.searchParams.get('lines')) || 300, 1), 5000);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ lines: tail(n) }));
  }

  if (url.pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ appName: config.appName, logFile: LOG_FILE }));
  }

  if (url.pathname === '/api/ai-usage' && req.method === 'GET') {
    const events = usageTail(Math.min(Math.max(Number(url.searchParams.get('limit')) || 500, 1), 5000));
    return sendJson(res, 200, { events, summary: usageSummary(events) });
  }

  if (url.pathname === '/api/ai-usage' && req.method === 'POST') {
    if (req.headers['x-ai-usage-secret'] !== config.aiUsageSecret) return sendJson(res, 401, { error: 'Invalid usage reporting secret.' });
    return readJson(req).then((body) => {
      const inputTokens = Math.max(0, Math.floor(Number(body.inputTokens) || 0));
      const outputTokens = Math.max(0, Math.floor(Number(body.outputTokens) || 0));
      const cachedTokens = Math.max(0, Math.floor(Number(body.cachedTokens) || 0));
      const explicitTotal = Math.max(0, Math.floor(Number(body.totalTokens) || 0));
      const event = {
        type: 'ai_usage',
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        provider: String(body.provider || 'other').slice(0, 32),
        model: String(body.model || 'unknown').slice(0, 96),
        task: String(body.task || '').slice(0, 160),
        inputTokens,
        outputTokens,
        cachedTokens,
        totalTokens: explicitTotal || inputTokens + outputTokens
      };
      if (!event.totalTokens) return sendJson(res, 400, { error: 'Report at least one token.' });
      fs.appendFileSync(USAGE_FILE, JSON.stringify(event) + '\n');
      const message = JSON.stringify(event);
      for (const client of usageClients) if (client.readyState === WebSocket.OPEN) client.send(message);
      log.info('AI usage reported', { provider: event.provider, model: event.model, totalTokens: event.totalTokens });
      return sendJson(res, 201, { ok: true, event });
    }).catch(() => sendJson(res, 400, { error: 'Invalid JSON payload.' }));
  }

  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(PUBLIC_DIR, filePath);
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full)) {
    res.writeHead(404); return res.end('Not found');
  }
  const ext = path.extname(full);
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
  res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

const usageWss = new WebSocketServer({ noServer: true });
usageWss.on('connection', (socket) => {
  usageClients.add(socket);
  socket.send(JSON.stringify({ type: 'ready' }));
  socket.on('close', () => usageClients.delete(socket));
  socket.on('error', () => usageClients.delete(socket));
});
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/usage-stream') return socket.destroy();
  usageWss.handleUpgrade(req, socket, head, (client) => usageWss.emit('connection', client, req));
});

server.listen(config.loggerPort, config.loggerHost, () => {
  log.info('Logger UI listening', { host: config.loggerHost, port: config.loggerPort, url: `http://${config.loggerHost}:${config.loggerPort}` });
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
