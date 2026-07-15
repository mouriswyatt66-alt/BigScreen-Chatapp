const express = require('express');
const rateLimit = require('express-rate-limit');
const { db, audit } = require('../db');
const { issueSupportToken, verifySupportToken } = require('../auth');
const { authenticate, requireAdmin, clientIp, validators } = require('../security');
const { broadcast } = require('../realtime');

const router = express.Router();
const valid = validators();

const WELCOME = "Hi there! Thanks for reaching out. Tell us what you need help with and a member of our team will be right with you.";

const sessionLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });
const messageLimiter = rateLimit({ windowMs: 10 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });

function messageView(row) {
  return {
    id: row.id,
    sessionId: row.session_id,
    senderType: row.sender_type,
    senderName: row.sender_name,
    content: row.content,
    createdAt: row.created_at
  };
}

function sessionView(row) {
  const last = db.prepare('SELECT * FROM support_messages WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(row.id);
  return {
    id: row.id,
    guestName: row.guest_name,
    status: row.status,
    unreadAgent: row.unread_agent,
    agentId: row.agent_id,
    createdAt: row.created_at,
    lastActivity: row.last_activity,
    lastMessage: last ? { senderType: last.sender_type, content: last.content, createdAt: last.created_at } : null
  };
}

function authenticateSupport(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return res.status(401).json({ error: 'Support session required.' });
  try {
    const payload = verifySupportToken(header.slice(7).trim());
    const session = db.prepare('SELECT * FROM support_sessions WHERE id = ?').get(payload.sid);
    if (!session || session.token_jti !== payload.jti) return res.status(401).json({ error: 'Invalid support session.' });
    req.support = session;
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid support session.' });
  }
}

router.post('/session', sessionLimiter, (req, res) => {
  let { name } = req.body || {};
  name = typeof name === 'string' && name.trim() ? name.trim().slice(0, 48) : 'Guest';
  const now = Date.now();
  const info = db.prepare(`
    INSERT INTO support_sessions (guest_name, token_jti, status, ip, user_agent, unread_agent, created_at, last_activity)
    VALUES (?, '', 'open', ?, ?, 1, ?, ?)
  `).run(name, clientIp(req), (req.headers['user-agent'] || '').slice(0, 200), now, now);
  const sessionId = info.lastInsertRowid;

  const { token, jti } = issueSupportToken(sessionId, name);
  db.prepare('UPDATE support_sessions SET token_jti = ? WHERE id = ?').run(jti, sessionId);

  db.prepare('INSERT INTO support_messages (session_id, sender_type, sender_name, content, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(sessionId, 'bot', 'Support Bot', WELCOME, now);

  const messages = db.prepare('SELECT * FROM support_messages WHERE session_id = ? ORDER BY id ASC').all(sessionId);
  const session = db.prepare('SELECT * FROM support_sessions WHERE id = ?').get(sessionId);
  broadcast({ type: 'support_session_new', scope: 'support_agents', session: sessionView(session) });

  res.status(201).json({ sessionId, token, name, messages: messages.map(messageView) });
});

router.get('/messages', authenticateSupport, (req, res) => {
  const rows = db.prepare('SELECT * FROM support_messages WHERE session_id = ? ORDER BY id ASC').all(req.support.id);
  db.prepare('UPDATE support_sessions SET unread_guest = 0 WHERE id = ?').run(req.support.id);
  res.json({ sessionId: req.support.id, messages: rows.map(messageView) });
});

router.post('/messages', messageLimiter, authenticateSupport, (req, res) => {
  const { content } = req.body || {};
  if (!valid.messageContent(content)) return res.status(400).json({ error: 'Message must be 1-4000 characters.' });
  if (req.support.status === 'closed') return res.status(409).json({ error: 'This support session is closed.' });
  const now = Date.now();
  const info = db.prepare('INSERT INTO support_messages (session_id, sender_type, sender_name, content, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(req.support.id, 'guest', req.support.guest_name, content.trim(), now);
  db.prepare('UPDATE support_sessions SET last_activity = ?, unread_agent = unread_agent + 1 WHERE id = ?').run(now, req.support.id);
  const row = db.prepare('SELECT * FROM support_messages WHERE id = ?').get(info.lastInsertRowid);
  const view = messageView(row);
  broadcast({ type: 'support_message', sessionId: req.support.id, message: view, toAgents: true });
  res.status(201).json({ message: view });
});

router.use('/sessions', authenticate, requireAdmin);

router.get('/sessions', (req, res) => {
  const status = req.query.status;
  const rows = status
    ? db.prepare('SELECT * FROM support_sessions WHERE status = ? ORDER BY last_activity DESC LIMIT 200').all(status)
    : db.prepare('SELECT * FROM support_sessions ORDER BY last_activity DESC LIMIT 200').all();
  res.json({
    sessions: rows.map(sessionView),
    openCount: db.prepare("SELECT COUNT(*) c FROM support_sessions WHERE status='open'").get().c,
    unreadTotal: db.prepare('SELECT COALESCE(SUM(unread_agent),0) c FROM support_sessions').get().c
  });
});

router.get('/sessions/:id/messages', (req, res) => {
  const id = Number(req.params.id);
  const session = db.prepare('SELECT * FROM support_sessions WHERE id = ?').get(id);
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  db.prepare('UPDATE support_sessions SET unread_agent = 0 WHERE id = ?').run(id);
  const rows = db.prepare('SELECT * FROM support_messages WHERE session_id = ? ORDER BY id ASC').all(id);
  res.json({ session: sessionView(session), messages: rows.map(messageView) });
});

router.post('/sessions/:id/messages', (req, res) => {
  const id = Number(req.params.id);
  const session = db.prepare('SELECT * FROM support_sessions WHERE id = ?').get(id);
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  const { content } = req.body || {};
  if (!valid.messageContent(content)) return res.status(400).json({ error: 'Message must be 1-4000 characters.' });
  const now = Date.now();
  const info = db.prepare('INSERT INTO support_messages (session_id, sender_type, sender_name, content, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, 'agent', req.user.display_name, content.trim(), now);
  db.prepare('UPDATE support_sessions SET last_activity = ?, unread_guest = unread_guest + 1, agent_id = ?, status = CASE WHEN status = \'closed\' THEN \'open\' ELSE status END WHERE id = ?')
    .run(now, req.user.id, id);
  const row = db.prepare('SELECT * FROM support_messages WHERE id = ?').get(info.lastInsertRowid);
  const view = messageView(row);
  broadcast({ type: 'support_message', sessionId: id, message: view, toAgents: true });
  res.status(201).json({ message: view });
});

router.post('/sessions/:id/close', (req, res) => {
  const id = Number(req.params.id);
  const session = db.prepare('SELECT * FROM support_sessions WHERE id = ?').get(id);
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  db.prepare("UPDATE support_sessions SET status = 'closed' WHERE id = ?").run(id);
  audit(req.user.id, 'support_close', { sessionId: id }, clientIp(req));
  broadcast({ type: 'support_closed', sessionId: id, toAgents: true });
  res.json({ ok: true });
});

module.exports = router;
