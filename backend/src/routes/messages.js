const express = require('express');
const { db, audit } = require('../db');
const { authenticate, writeLimiter, isMember, clientIp, validators } = require('../security');
const { broadcast } = require('../realtime');

const router = express.Router();
const valid = validators();

router.use(authenticate);

function channelGuard(req, res, next) {
  const channelId = Number(req.params.channelId);
  const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId);
  if (!channel) return res.status(404).json({ error: 'Channel not found.' });
  if (!isMember(channel.guild_id, req.user.id)) return res.status(403).json({ error: 'Not a member of this server.' });
  req.channel = channel;
  return next();
}

function messageView(row) {
  return {
    id: row.id,
    channelId: row.channel_id,
    content: row.content,
    createdAt: row.created_at,
    editedAt: row.edited_at,
    author: {
      id: row.user_id,
      displayName: row.display_name,
      username: row.username,
      avatarColor: row.avatar_color,
      avatarUrl: row.avatar_path || null
    }
  };
}

router.get('/:channelId/messages', channelGuard, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const rows = db.prepare(`
    SELECT m.*, u.display_name, u.username, u.avatar_color, u.avatar_path
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.channel_id = ? AND m.deleted = 0 AND m.id < ?
    ORDER BY m.id DESC LIMIT ?
  `).all(req.channel.id, before, limit);
  res.json({ messages: rows.reverse().map(messageView) });
});

router.post('/:channelId/messages', writeLimiter, channelGuard, (req, res) => {
  const { content } = req.body || {};
  if (!valid.messageContent(content)) return res.status(400).json({ error: 'Message must be 1-4000 characters.' });
  const now = Date.now();
  const info = db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?)')
    .run(req.channel.id, req.user.id, content.trim(), now);
  const row = db.prepare(`
    SELECT m.*, u.display_name, u.username, u.avatar_color, u.avatar_path
    FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?
  `).get(info.lastInsertRowid);
  const view = messageView(row);
  broadcast({ type: 'message', guildId: req.channel.guild_id, channelId: req.channel.id, message: view });
  res.status(201).json({ message: view });
});

router.patch('/:channelId/messages/:messageId', writeLimiter, channelGuard, (req, res) => {
  const messageId = Number(req.params.messageId);
  const message = db.prepare('SELECT * FROM messages WHERE id = ? AND channel_id = ?').get(messageId, req.channel.id);
  if (!message || message.deleted) return res.status(404).json({ error: 'Message not found.' });
  if (message.user_id !== req.user.id) return res.status(403).json({ error: 'You can only edit your own messages.' });
  const { content } = req.body || {};
  if (!valid.messageContent(content)) return res.status(400).json({ error: 'Message must be 1-4000 characters.' });
  db.prepare('UPDATE messages SET content = ?, edited_at = ? WHERE id = ?').run(content.trim(), Date.now(), messageId);
  const row = db.prepare(`
    SELECT m.*, u.display_name, u.username, u.avatar_color, u.avatar_path
    FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?
  `).get(messageId);
  const view = messageView(row);
  broadcast({ type: 'message_edit', guildId: req.channel.guild_id, channelId: req.channel.id, message: view });
  res.json({ message: view });
});

router.delete('/:channelId/messages/:messageId', writeLimiter, channelGuard, (req, res) => {
  const messageId = Number(req.params.messageId);
  const message = db.prepare('SELECT * FROM messages WHERE id = ? AND channel_id = ?').get(messageId, req.channel.id);
  if (!message || message.deleted) return res.status(404).json({ error: 'Message not found.' });
  const canDelete = message.user_id === req.user.id || req.user.is_admin;
  if (!canDelete) return res.status(403).json({ error: 'Not allowed to delete this message.' });
  db.prepare('UPDATE messages SET deleted = 1 WHERE id = ?').run(messageId);
  audit(req.user.id, 'message_delete', { messageId }, clientIp(req));
  broadcast({ type: 'message_delete', guildId: req.channel.guild_id, channelId: req.channel.id, messageId });
  res.json({ ok: true });
});

module.exports = router;
