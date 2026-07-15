const express = require('express');
const crypto = require('crypto');
const config = require('../../../shared/config');
const { db } = require('../db');
const { verifyAccessToken, verifySupportToken } = require('../auth');

const router = express.Router();

function requireInternal(req, res, next) {
  const provided = req.headers['x-internal-secret'];
  if (!provided) return res.status(403).json({ error: 'forbidden' });
  const a = Buffer.from(provided);
  const b = Buffer.from(config.internalSecret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  return next();
}

router.use(requireInternal);

router.post('/verify-token', (req, res) => {
  const { token } = req.body || {};
  if (typeof token !== 'string') return res.status(400).json({ error: 'token required' });
  try {
    const payload = verifyAccessToken(token);
    const user = db.prepare('SELECT id, username, display_name, avatar_color, avatar_path, disabled, is_admin FROM users WHERE id = ?')
      .get(Number(payload.sub));
    if (!user || user.disabled) return res.status(401).json({ error: 'invalid' });
    const channels = db.prepare(`
      SELECT c.id FROM channels c
      JOIN guild_members m ON m.guild_id = c.guild_id
      WHERE m.user_id = ?
    `).all(user.id).map((r) => r.id);
    const conversations = db.prepare('SELECT conversation_id FROM conversation_members WHERE user_id = ?').all(user.id).map((row) => row.conversation_id);
    return res.json({
      user: {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        avatarColor: user.avatar_color,
        avatarUrl: user.avatar_path || null,
        isAdmin: !!user.is_admin
      },
      channels,
      conversations
    });
  } catch (err) {
    return res.status(401).json({ error: 'invalid' });
  }
});

router.post('/verify-support-token', (req, res) => {
  const { token } = req.body || {};
  if (typeof token !== 'string') return res.status(400).json({ error: 'token required' });
  try {
    const payload = verifySupportToken(token);
    const session = db.prepare('SELECT id, guest_name, token_jti, status FROM support_sessions WHERE id = ?').get(payload.sid);
    if (!session || session.token_jti !== payload.jti) return res.status(401).json({ error: 'invalid' });
    return res.json({ sessionId: session.id, name: session.guest_name, status: session.status });
  } catch (err) {
    return res.status(401).json({ error: 'invalid' });
  }
});

module.exports = router;
