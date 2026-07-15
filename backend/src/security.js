const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const config = require('../../shared/config');
const { verifyAccessToken } = require('./auth');
const { db, audit } = require('./db');
const { createLogger } = require('../../shared/logger');

const log = createLogger('backend');

function wsConnectSrc() {
  const list = new Set(["'self'", config.publicWebsocketUrl]);
  try {
    const url = new URL(config.publicWebsocketUrl);
    list.add(`${url.protocol}//${url.host}`);
  } catch (err) {
    /* ignore */
  }
  return Array.from(list);
}

function helmetMiddleware() {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: wsConnectSrc(),
        mediaSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"]
      }
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'no-referrer' }
  });
}

const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Try again later.' }
});

const writeLimiter = rateLimit({
  windowMs: 10 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false
});

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

function issueCsrfToken(res) {
  const token = crypto.randomBytes(24).toString('base64url');
  res.cookie('csrf_token', token, {
    httpOnly: false,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/',
    maxAge: config.refreshTokenTtl * 1000
  });
  return token;
}

function verifyCsrf(req, res, next) {
  const header = req.headers['x-csrf-token'];
  const cookie = req.cookies ? req.cookies.csrf_token : null;
  if (!header || !cookie || header !== cookie) {
    return res.status(403).json({ error: 'Invalid CSRF token.' });
  }
  return next();
}

function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing bearer token.' });
  }
  const token = header.slice(7).trim();
  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token.' });
  }
  const user = db.prepare('SELECT id, username, email, display_name, avatar_color, avatar_path, bio, status_text, presence_mode, is_admin, disabled FROM users WHERE id = ?')
    .get(Number(payload.sub));
  if (!user || user.disabled) {
    return res.status(401).json({ error: 'Account unavailable.' });
  }
  req.user = user;
  req.tokenPayload = payload;
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.user || !req.user.is_admin) {
    return res.status(403).json({ error: 'Administrator access required.' });
  }
  return next();
}

function requireAdminSecret(req, res, next) {
  const provided = req.headers['x-admin-secret'];
  if (!provided || provided.length !== config.adminSecret.length) {
    return res.status(403).json({ error: 'Invalid admin secret.' });
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(config.adminSecret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    audit(req.user ? req.user.id : null, 'admin_secret_failed', null, clientIp(req));
    return res.status(403).json({ error: 'Invalid admin secret.' });
  }
  return next();
}

function isMember(guildId, userId) {
  return db.prepare('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
}

function validators() {
  return {
    username: (v) => typeof v === 'string' && /^[a-zA-Z0-9_.-]{3,32}$/.test(v),
    email: (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 254,
    password: (v) => typeof v === 'string' && v.length >= 8 && v.length <= 200,
    displayName: (v) => typeof v === 'string' && v.trim().length >= 1 && v.length <= 48,
    guildName: (v) => typeof v === 'string' && v.trim().length >= 1 && v.length <= 64,
    channelName: (v) => typeof v === 'string' && /^[a-z0-9-]{1,48}$/.test(v),
    messageContent: (v) => typeof v === 'string' && v.trim().length >= 1 && v.length <= 4000
  };
}

module.exports = {
  helmetMiddleware,
  globalLimiter,
  authLimiter,
  writeLimiter,
  clientIp,
  issueCsrfToken,
  verifyCsrf,
  authenticate,
  requireAdmin,
  requireAdminSecret,
  isMember,
  validators,
  log
};
