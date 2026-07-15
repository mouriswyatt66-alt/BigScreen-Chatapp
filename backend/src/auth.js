const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const config = require('../../shared/config');
const { db } = require('./db');
const { createLogger } = require('../../shared/logger');

const log = createLogger('backend');
const BCRYPT_ROUNDS = 12;

function hashPassword(plain) {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

function verifyPassword(plain, hash) {
  return bcrypt.compare(plain, hash);
}

function newNonce() {
  return crypto.randomBytes(24).toString('base64url');
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function consumeNonce(nonce, purpose) {
  const now = Date.now();
  try {
    db.prepare('INSERT INTO used_nonces (nonce, purpose, created_at) VALUES (?, ?, ?)').run(nonce, purpose, now);
    return true;
  } catch (err) {
    return false;
  }
}

function issueAccessToken(user) {
  const jti = newNonce();
  const token = jwt.sign(
    {
      sub: String(user.id),
      username: user.username,
      admin: !!user.is_admin,
      nonce: newNonce()
    },
    config.jwtAccessSecret,
    {
      algorithm: 'HS256',
      expiresIn: config.accessTokenTtl,
      jwtid: jti,
      issuer: config.appName,
      audience: 'chat-client'
    }
  );
  log.token('token_issued', { kind: 'access', jti, user: user.username });
  return { token, jti };
}

function verifyAccessToken(token) {
  return jwt.verify(token, config.jwtAccessSecret, {
    algorithms: ['HS256'],
    issuer: config.appName,
    audience: 'chat-client'
  });
}

function issueRefreshToken(user, meta, family) {
  const jti = newNonce();
  const nonce = newNonce();
  const tokenFamily = family || newNonce();
  const secretPart = crypto.randomBytes(48).toString('base64url');
  const raw = `${jti}.${secretPart}`;
  const expiresAt = Date.now() + config.refreshTokenTtl * 1000;

  db.prepare(`
    INSERT INTO refresh_tokens (user_id, jti, nonce, token_hash, family, expires_at, ip, user_agent, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    user.id,
    jti,
    nonce,
    sha256(raw),
    tokenFamily,
    expiresAt,
    meta.ip || null,
    meta.userAgent || null,
    Date.now()
  );

  const signed = jwt.sign(
    { sub: String(user.id), jti, nonce, family: tokenFamily },
    config.jwtRefreshSecret,
    { algorithm: 'HS256', expiresIn: config.refreshTokenTtl, issuer: config.appName, audience: 'chat-refresh' }
  );
  log.token('token_issued', { kind: 'refresh', jti, user: user.username });
  return { token: `${signed}::${secretPart}`, jti, family: tokenFamily, expiresAt };
}

function parseRefreshCookie(value) {
  if (typeof value !== 'string') return null;
  const idx = value.lastIndexOf('::');
  if (idx === -1) return null;
  return { signed: value.slice(0, idx), secretPart: value.slice(idx + 2) };
}

function rotateRefreshToken(cookieValue, meta) {
  const parsed = parseRefreshCookie(cookieValue);
  if (!parsed) return { ok: false, reason: 'malformed' };

  let payload;
  try {
    payload = jwt.verify(parsed.signed, config.jwtRefreshSecret, {
      algorithms: ['HS256'],
      issuer: config.appName,
      audience: 'chat-refresh'
    });
  } catch (err) {
    return { ok: false, reason: 'invalid' };
  }

  const record = db.prepare('SELECT * FROM refresh_tokens WHERE jti = ?').get(payload.jti);
  if (!record) return { ok: false, reason: 'unknown' };

  if (record.revoked) {
    db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE family = ?').run(record.family);
    return { ok: false, reason: 'reuse' };
  }

  if (record.expires_at < Date.now()) return { ok: false, reason: 'expired' };

  const raw = `${payload.jti}.${parsed.secretPart}`;
  if (sha256(raw) !== record.token_hash) {
    db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE family = ?').run(record.family);
    return { ok: false, reason: 'mismatch' };
  }

  if (record.nonce !== payload.nonce) return { ok: false, reason: 'nonce' };

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(record.user_id);
  if (!user || user.disabled) return { ok: false, reason: 'user' };

  const next = issueRefreshToken(user, meta, record.family);
  db.prepare('UPDATE refresh_tokens SET revoked = 1, replaced_by = ? WHERE jti = ?').run(next.jti, record.jti);

  const access = issueAccessToken(user);
  return { ok: true, user, access, refresh: next };
}

function revokeRefreshFamilyByCookie(cookieValue) {
  const parsed = parseRefreshCookie(cookieValue);
  if (!parsed) return;
  try {
    const payload = jwt.verify(parsed.signed, config.jwtRefreshSecret, {
      algorithms: ['HS256'],
      issuer: config.appName,
      audience: 'chat-refresh'
    });
    db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE family = ?').run(payload.family);
  } catch (err) {
    /* token already invalid */
  }
}

function revokeAllForUser(userId) {
  db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?').run(userId);
}

function issueSupportToken(sessionId, name) {
  const jti = newNonce();
  const token = jwt.sign(
    { sid: sessionId, name, nonce: newNonce() },
    config.jwtAccessSecret,
    { algorithm: 'HS256', expiresIn: 24 * 3600, jwtid: jti, issuer: config.appName, audience: 'support-guest' }
  );
  return { token, jti };
}

function verifySupportToken(token) {
  return jwt.verify(token, config.jwtAccessSecret, {
    algorithms: ['HS256'],
    issuer: config.appName,
    audience: 'support-guest'
  });
}

module.exports = {
  hashPassword,
  verifyPassword,
  newNonce,
  consumeNonce,
  issueAccessToken,
  verifyAccessToken,
  issueRefreshToken,
  rotateRefreshToken,
  revokeRefreshFamilyByCookie,
  revokeAllForUser,
  issueSupportToken,
  verifySupportToken
};
