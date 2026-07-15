const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const config = require('../shared/config');
const { createLogger } = require('../shared/logger');
const {
  helmetMiddleware,
  globalLimiter,
  clientIp
} = require('./src/security');

require('./src/db');
const runtime = require('./src/runtime');

const authRoutes = require('./src/routes/auth');
const guildRoutes = require('./src/routes/guilds');
const messageRoutes = require('./src/routes/messages');
const adminRoutes = require('./src/routes/admin');
const supportRoutes = require('./src/routes/support');
const socialRoutes = require('./src/routes/social');
const internalRoutes = require('./src/routes/internal');

const log = createLogger('backend');
const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(helmetMiddleware());
app.use(express.json({ limit: '3mb' }));
app.use(cookieParser());

app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    log.info('http_request', {
      method: req.method,
      path: req.path,
      status: res.statusCode,
      ms: Date.now() - start,
      ip: clientIp(req)
    });
  });
  next();
});

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'backend', time: Date.now() }));
app.get('/api/config', (req, res) => {
  res.json({
    appName: config.appName,
    websocketUrl: config.publicWebsocketUrl
  });
});
app.get('/api/status', (req, res) => {
  res.json({ maintenance: runtime.maintenance, time: Date.now() });
});

app.use('/api', globalLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/guilds', guildRoutes);
app.use('/api/channels', messageRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/social', socialRoutes);
app.use('/internal', internalRoutes);

const publicDir = path.join(__dirname, 'public');

app.get('/maintenance', (req, res) => res.sendFile(path.join(publicDir, 'maintenance.html')));

app.use((req, res, next) => {
  if (!runtime.maintenance) return next();
  if (req.path.startsWith('/api') || req.path.startsWith('/internal')) return next();
  if (req.path === '/maintenance' || req.path === '/maintenance.js') return next();
  return res.status(503).sendFile(path.join(publicDir, 'maintenance.html'));
});

app.use(express.static(publicDir, { extensions: ['html'] }));

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/internal')) return next();
  return res.sendFile(path.join(publicDir, 'index.html'));
});

app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => {
  log.error('unhandled_error', { message: err.message, path: req.path });
  res.status(500).json({ error: 'Internal server error.' });
});

const server = app.listen(config.backendPort, config.backendHost, () => {
  log.info('Backend listening', { host: config.backendHost, port: config.backendPort, url: config.publicOrigin });
  log.audit('admin_secret_active', { hint: 'ADMIN_SECRET is stored in .secrets.json at project root' });
});

process.on('SIGINT', () => { log.warn('Backend shutting down'); server.close(() => process.exit(0)); });
process.on('SIGTERM', () => { log.warn('Backend shutting down'); server.close(() => process.exit(0)); });
process.on('uncaughtException', (err) => log.error('uncaught_exception', { message: err.message, stack: err.stack }));
process.on('unhandledRejection', (err) => log.error('unhandled_rejection', { message: String(err) }));
