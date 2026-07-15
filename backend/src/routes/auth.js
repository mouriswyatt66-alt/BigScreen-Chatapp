const express = require('express');
const config = require('../../../shared/config');
const { db, audit } = require('../db');
const {
  hashPassword,
  verifyPassword,
  issueAccessToken,
  issueRefreshToken,
  rotateRefreshToken,
  revokeRefreshFamilyByCookie,
  revokeAllForUser
} = require('../auth');
const {
  authLimiter,
  clientIp,
  issueCsrfToken,
  verifyCsrf,
  authenticate,
  validators
} = require('../security');

const router = express.Router();
const valid = validators();

const MAX_FAILED = 8;
const LOCK_MS = 15 * 60 * 1000;
const COLORS = ['#5865f2', '#eb459e', '#57f287', '#fee75c', '#ed4245', '#faa61a', '#3ba55d', '#9b59b6'];

function setRefreshCookie(res, refresh) {
  res.cookie('refresh_token', refresh.token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/api/auth',
    maxAge: config.refreshTokenTtl * 1000
  });
}

function clearRefreshCookie(res) {
  res.clearCookie('refresh_token', { path: '/api/auth' });
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    displayName: user.display_name,
    avatarColor: user.avatar_color,
    avatarUrl: user.avatar_path || null,
    bio: user.bio || '',
    statusText: user.status_text || '',
    presenceMode: user.presence_mode || 'online',
    isAdmin: !!user.is_admin
  };
}

router.post('/register', authLimiter, async (req, res) => {
  const { username, email, password, displayName } = req.body || {};
  if (!valid.username(username)) return res.status(400).json({ error: 'Username must be 3-32 chars (letters, numbers, . _ -).' });
  if (!valid.email(email)) return res.status(400).json({ error: 'A valid email is required.' });
  if (!valid.password(password)) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  const name = valid.displayName(displayName) ? displayName.trim() : username;

  const exists = db.prepare('SELECT 1 FROM users WHERE username = ? OR email = ?').get(username, email);
  if (exists) return res.status(409).json({ error: 'Username or email already registered.' });

  const hash = await hashPassword(password);
  const now = Date.now();
  const isFirstUser = db.prepare('SELECT COUNT(*) AS c FROM users').get().c === 0;
  const color = COLORS[Math.floor(Math.random() * COLORS.length)];

  const info = db.prepare(`
    INSERT INTO users (username, email, display_name, password_hash, avatar_color, is_admin, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(username, email, name, hash, color, isFirstUser ? 1 : 0, now, now);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  audit(user.id, 'register', { username, isAdmin: !!user.is_admin }, clientIp(req));

  const access = issueAccessToken(user);
  const refresh = issueRefreshToken(user, { ip: clientIp(req), userAgent: req.headers['user-agent'] });
  setRefreshCookie(res, refresh);
  const csrf = issueCsrfToken(res);

  return res.status(201).json({
    user: publicUser(user),
    accessToken: access.token,
    expiresIn: config.accessTokenTtl,
    csrfToken: csrf
  });
});

router.post('/login', authLimiter, async (req, res) => {
  const { identifier, password } = req.body || {};
  if (typeof identifier !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Credentials required.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ? OR email = ?').get(identifier, identifier);
  const recordLogin = (uid, success) =>
    db.prepare('INSERT INTO login_events (user_id, identifier, success, ip, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(uid, identifier, success ? 1 : 0, clientIp(req), Date.now());

  if (!user) {
    recordLogin(null, false);
    audit(null, 'login_failed', { identifier }, clientIp(req));
    return res.status(401).json({ error: 'Invalid credentials.' });
  }
  if (user.disabled) return res.status(403).json({ error: 'Account disabled.' });
  if (user.locked_until > Date.now()) {
    return res.status(429).json({ error: 'Account temporarily locked. Try again later.' });
  }

  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) {
    const attempts = user.failed_attempts + 1;
    const lock = attempts >= MAX_FAILED ? Date.now() + LOCK_MS : 0;
    db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?').run(attempts, lock, user.id);
    recordLogin(user.id, false);
    audit(user.id, 'login_failed', { attempts }, clientIp(req));
    return res.status(401).json({ error: 'Invalid credentials.' });
  }

  db.prepare('UPDATE users SET failed_attempts = 0, locked_until = 0 WHERE id = ?').run(user.id);
  recordLogin(user.id, true);
  audit(user.id, 'login', null, clientIp(req));

  const access = issueAccessToken(user);
  const refresh = issueRefreshToken(user, { ip: clientIp(req), userAgent: req.headers['user-agent'] });
  setRefreshCookie(res, refresh);
  const csrf = issueCsrfToken(res);

  return res.json({
    user: publicUser(user),
    accessToken: access.token,
    expiresIn: config.accessTokenTtl,
    csrfToken: csrf
  });
});

router.post('/refresh', verifyCsrf, (req, res) => {
  const cookie = req.cookies ? req.cookies.refresh_token : null;
  if (!cookie) return res.status(401).json({ error: 'No session.' });

  const result = rotateRefreshToken(cookie, { ip: clientIp(req), userAgent: req.headers['user-agent'] });
  if (!result.ok) {
    clearRefreshCookie(res);
    if (result.reason === 'reuse') audit(null, 'refresh_reuse_detected', null, clientIp(req));
    return res.status(401).json({ error: 'Session expired.' });
  }

  setRefreshCookie(res, result.refresh);
  const csrf = issueCsrfToken(res);
  return res.json({
    user: publicUser(result.user),
    accessToken: result.access.token,
    expiresIn: config.accessTokenTtl,
    csrfToken: csrf
  });
});

router.post('/logout', (req, res) => {
  const cookie = req.cookies ? req.cookies.refresh_token : null;
  if (cookie) revokeRefreshFamilyByCookie(cookie);
  clearRefreshCookie(res);
  res.clearCookie('csrf_token', { path: '/' });
  return res.json({ ok: true });
});

router.post('/logout-all', authenticate, (req, res) => {
  revokeAllForUser(req.user.id);
  clearRefreshCookie(res);
  audit(req.user.id, 'logout_all', null, clientIp(req));
  return res.json({ ok: true });
});

router.get('/me', authenticate, (req, res) => {
  return res.json({ user: publicUser(req.user) });
});

module.exports = router;
