const express = require('express');
const http = require('http');
const config = require('../../../shared/config');
const { db, audit } = require('../db');
const runtime = require('../runtime');
const { authenticate, requireAdmin, requireAdminSecret, clientIp } = require('../security');

const router = express.Router();

function fetchWsStats() {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: config.websocketPort, path: '/internal/stats', method: 'GET', headers: { 'x-internal-secret': config.internalSecret }, timeout: 1500 },
      (r) => {
        let body = '';
        r.on('data', (c) => { body += c; });
        r.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

router.use(authenticate, requireAdmin);

router.get('/maintenance', (req, res) => {
  res.json({ maintenance: runtime.maintenance });
});

router.post('/maintenance', requireAdminSecret, (req, res) => {
  runtime.maintenance = !!(req.body && req.body.enabled);
  audit(req.user.id, 'admin_maintenance_toggle', { maintenance: runtime.maintenance }, clientIp(req));
  res.json({ maintenance: runtime.maintenance });
});

router.get('/stats', (req, res) => {
  const stats = {
    users: db.prepare('SELECT COUNT(*) AS c FROM users').get().c,
    guilds: db.prepare('SELECT COUNT(*) AS c FROM guilds').get().c,
    channels: db.prepare('SELECT COUNT(*) AS c FROM channels').get().c,
    messages: db.prepare('SELECT COUNT(*) AS c FROM messages WHERE deleted = 0').get().c,
    activeSessions: db.prepare('SELECT COUNT(*) AS c FROM refresh_tokens WHERE revoked = 0 AND expires_at > ?').get(Date.now()).c
  };
  res.json({ stats });
});

router.get('/users', (req, res) => {
  const users = db.prepare(`
    SELECT id, username, email, display_name, is_admin, disabled, created_at, locked_until
    FROM users ORDER BY created_at DESC LIMIT 500
  `).all();
  res.json({
    users: users.map((u) => ({
      id: u.id,
      username: u.username,
      email: u.email,
      displayName: u.display_name,
      isAdmin: !!u.is_admin,
      disabled: !!u.disabled,
      locked: u.locked_until > Date.now(),
      createdAt: u.created_at
    }))
  });
});

function dayBuckets(days) {
  const out = [];
  const dayMs = 24 * 3600 * 1000;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  for (let i = days - 1; i >= 0; i--) {
    const from = start.getTime() - i * dayMs;
    out.push({ label: new Date(from).toISOString().slice(5, 10), from, to: from + dayMs });
  }
  return out;
}

router.get('/analytics', (req, res) => {
  const now = Date.now();
  const dayMs = 24 * 3600 * 1000;
  const buckets = dayBuckets(14);
  const usersByDay = buckets.map((b) => ({
    label: b.label,
    value: db.prepare('SELECT COUNT(*) c FROM users WHERE created_at >= ? AND created_at < ?').get(b.from, b.to).c
  }));
  const messagesByDay = buckets.map((b) => ({
    label: b.label,
    value: db.prepare('SELECT COUNT(*) c FROM messages WHERE created_at >= ? AND created_at < ?').get(b.from, b.to).c
  }));
  const totals = {
    users: db.prepare('SELECT COUNT(*) c FROM users').get().c,
    newUsers7d: db.prepare('SELECT COUNT(*) c FROM users WHERE created_at >= ?').get(now - 7 * dayMs).c,
    guilds: db.prepare('SELECT COUNT(*) c FROM guilds').get().c,
    channels: db.prepare('SELECT COUNT(*) c FROM channels').get().c,
    messages: db.prepare('SELECT COUNT(*) c FROM messages WHERE deleted = 0').get().c,
    messages24h: db.prepare('SELECT COUNT(*) c FROM messages WHERE created_at >= ?').get(now - dayMs).c,
    admins: db.prepare('SELECT COUNT(*) c FROM users WHERE is_admin = 1').get().c,
    supportOpen: db.prepare("SELECT COUNT(*) c FROM support_sessions WHERE status='open'").get().c
  };
  const topGuilds = db.prepare(`
    SELECT g.name, COUNT(m.id) AS messages FROM guilds g
    LEFT JOIN channels c ON c.guild_id = g.id
    LEFT JOIN messages m ON m.channel_id = c.id AND m.deleted = 0
    GROUP BY g.id ORDER BY messages DESC LIMIT 5
  `).all();
  res.json({ totals, usersByDay, messagesByDay, topGuilds });
});

router.get('/security', (req, res) => {
  const now = Date.now();
  const dayMs = 24 * 3600 * 1000;
  const buckets = dayBuckets(14);
  const loginsByDay = buckets.map((b) => ({
    label: b.label,
    success: db.prepare('SELECT COUNT(*) c FROM login_events WHERE success = 1 AND created_at >= ? AND created_at < ?').get(b.from, b.to).c,
    failed: db.prepare('SELECT COUNT(*) c FROM login_events WHERE success = 0 AND created_at >= ? AND created_at < ?').get(b.from, b.to).c
  }));
  const metrics = {
    failedLogins24h: db.prepare('SELECT COUNT(*) c FROM login_events WHERE success = 0 AND created_at >= ?').get(now - dayMs).c,
    successfulLogins24h: db.prepare('SELECT COUNT(*) c FROM login_events WHERE success = 1 AND created_at >= ?').get(now - dayMs).c,
    lockedAccounts: db.prepare('SELECT COUNT(*) c FROM users WHERE locked_until > ?').get(now).c,
    disabledAccounts: db.prepare('SELECT COUNT(*) c FROM users WHERE disabled = 1').get().c,
    activeSessions: db.prepare('SELECT COUNT(*) c FROM refresh_tokens WHERE revoked = 0 AND expires_at > ?').get(now).c,
    revokedSessions: db.prepare('SELECT COUNT(*) c FROM refresh_tokens WHERE revoked = 1').get().c,
    reuseDetections: db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'refresh_reuse_detected'").get().c,
    adminSecretFailures: db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'admin_secret_failed'").get().c,
    nonceRecords: db.prepare('SELECT COUNT(*) c FROM used_nonces').get().c
  };
  const suspiciousIps = db.prepare(`
    SELECT ip, COUNT(*) AS attempts FROM login_events
    WHERE success = 0 AND created_at >= ? AND ip IS NOT NULL
    GROUP BY ip ORDER BY attempts DESC LIMIT 8
  `).all(now - 7 * dayMs);
  const recentFailures = db.prepare(`
    SELECT le.identifier, le.ip, le.created_at, u.username
    FROM login_events le LEFT JOIN users u ON u.id = le.user_id
    WHERE le.success = 0 ORDER BY le.id DESC LIMIT 12
  `).all();
  const securityEvents = db.prepare(`
    SELECT a.action, a.detail, a.ip, a.created_at, u.username FROM audit_log a
    LEFT JOIN users u ON u.id = a.user_id
    WHERE a.action IN ('login_failed','refresh_reuse_detected','admin_secret_failed','admin_disable_user','admin_promote_user','admin_maintenance_toggle','logout_all')
    ORDER BY a.id DESC LIMIT 20
  `).all();
  res.json({ metrics, loginsByDay, suspiciousIps, recentFailures, securityEvents });
});

router.get('/realtime', async (req, res) => {
  try {
    const stats = await fetchWsStats();
    res.json({ realtime: stats });
  } catch (err) {
    res.json({ realtime: { online: 0, sockets: 0, voiceRooms: 0, supportAgents: 0, unavailable: true } });
  }
});

router.get('/audit', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const rows = db.prepare(`
    SELECT a.*, u.username FROM audit_log a
    LEFT JOIN users u ON u.id = a.user_id
    ORDER BY a.id DESC LIMIT ?
  `).all(limit);
  res.json({ audit: rows });
});

router.post('/users/:id/disable', requireAdminSecret, (req, res) => {
  const id = Number(req.params.id);
  const disabled = req.body && req.body.disabled ? 1 : 0;
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (target.id === req.user.id) return res.status(400).json({ error: 'You cannot disable your own account.' });
  db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(disabled, id);
  if (disabled) db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?').run(id);
  audit(req.user.id, 'admin_disable_user', { targetId: id, disabled: !!disabled }, clientIp(req));
  res.json({ ok: true });
});

router.post('/users/:id/promote', requireAdminSecret, (req, res) => {
  const id = Number(req.params.id);
  const makeAdmin = req.body && req.body.isAdmin ? 1 : 0;
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(makeAdmin, id);
  audit(req.user.id, 'admin_promote_user', { targetId: id, isAdmin: !!makeAdmin }, clientIp(req));
  res.json({ ok: true });
});

module.exports = router;
