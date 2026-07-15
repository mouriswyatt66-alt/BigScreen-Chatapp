const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { db, audit } = require('../db');
const { authenticate, writeLimiter, clientIp, validators } = require('../security');
const { broadcast } = require('../realtime');

const router = express.Router();
const valid = validators();
const avatarDir = path.join(__dirname, '..', '..', 'public', 'uploads', 'avatars');
fs.mkdirSync(avatarDir, { recursive: true });
router.use(authenticate);

function userView(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    avatarColor: user.avatar_color,
    avatarUrl: user.avatar_path || null,
    bio: user.bio || '',
    statusText: user.status_text || '',
    presenceMode: user.presence_mode || 'online',
    createdAt: user.created_at
  };
}

function getUser(id) {
  return db.prepare('SELECT id, username, display_name, avatar_color, avatar_path, bio, status_text, presence_mode, created_at FROM users WHERE id = ? AND disabled = 0').get(id);
}

function pair(a, b) {
  return a < b ? [a, b] : [b, a];
}

function friendship(a, b) {
  const [low, high] = pair(a, b);
  return db.prepare('SELECT * FROM friendships WHERE user_low = ? AND user_high = ?').get(low, high);
}

function areFriends(a, b) {
  const row = friendship(a, b);
  return !!row && row.status === 'accepted';
}

function requireConversation(req, res, next) {
  const id = Number(req.params.conversationId);
  const member = db.prepare('SELECT role, last_read_message_id FROM conversation_members WHERE conversation_id = ? AND user_id = ?').get(id, req.user.id);
  if (!member) return res.status(403).json({ error: 'You are not a member of this conversation.' });
  req.conversationId = id;
  req.conversationMember = member;
  return next();
}

function messageView(message) {
  return {
    id: message.id,
    conversationId: message.conversation_id,
    content: message.content,
    createdAt: message.created_at,
    editedAt: message.edited_at,
    author: userView({ ...message, id: message.author_id || message.user_id })
  };
}

function conversationView(conversation, userId) {
  const members = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.avatar_color, u.avatar_path, u.bio, u.status_text, u.presence_mode, u.created_at, cm.role
    FROM conversation_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.conversation_id = ? ORDER BY cm.role DESC, u.display_name COLLATE NOCASE
  `).all(conversation.id);
  const last = db.prepare(`
    SELECT dm.*, u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_path, u.bio, u.status_text, u.presence_mode, u.created_at
    FROM direct_messages dm JOIN users u ON u.id = dm.user_id
    WHERE dm.conversation_id = ? AND dm.deleted = 0 ORDER BY dm.id DESC LIMIT 1
  `).get(conversation.id);
  const membership = db.prepare('SELECT last_read_message_id FROM conversation_members WHERE conversation_id = ? AND user_id = ?').get(conversation.id, userId);
  const unread = db.prepare('SELECT COUNT(*) AS count FROM direct_messages WHERE conversation_id = ? AND id > ? AND user_id != ? AND deleted = 0')
    .get(conversation.id, membership ? membership.last_read_message_id : 0, userId).count;
  const other = conversation.type === 'dm' ? members.find((member) => member.id !== userId) : null;
  return {
    id: conversation.id,
    type: conversation.type,
    name: conversation.type === 'dm' && other ? other.display_name : conversation.name,
    iconUrl: conversation.type === 'dm' && other ? other.avatar_path : conversation.icon_path,
    ownerId: conversation.owner_id,
    updatedAt: conversation.updated_at,
    members: members.map((member) => ({ ...userView(member), role: member.role })),
    lastMessage: last ? messageView(last) : null,
    unread
  };
}

router.get('/profiles/:userId', (req, res) => {
  const user = getUser(Number(req.params.userId));
  if (!user) return res.status(404).json({ error: 'Profile not found.' });
  const relation = user.id === req.user.id ? 'self' : (friendship(req.user.id, user.id) || {}).status || 'none';
  return res.json({ profile: userView(user), relation });
});

router.patch('/profile', writeLimiter, (req, res) => {
  const { displayName, bio, statusText, presenceMode } = req.body || {};
  if (displayName !== undefined && !valid.displayName(displayName)) return res.status(400).json({ error: 'Display name must be 1-48 characters.' });
  if (bio !== undefined && (typeof bio !== 'string' || bio.length > 300)) return res.status(400).json({ error: 'Bio must be 300 characters or less.' });
  if (statusText !== undefined && (typeof statusText !== 'string' || statusText.length > 80)) return res.status(400).json({ error: 'Status must be 80 characters or less.' });
  const allowedPresence = ['online', 'idle', 'busy', 'invisible'];
  if (presenceMode !== undefined && !allowedPresence.includes(presenceMode)) return res.status(400).json({ error: 'Invalid presence mode.' });
  const current = getUser(req.user.id);
  db.prepare('UPDATE users SET display_name = ?, bio = ?, status_text = ?, presence_mode = ?, updated_at = ? WHERE id = ?').run(
    displayName === undefined ? current.display_name : displayName.trim(),
    bio === undefined ? current.bio : bio.trim(),
    statusText === undefined ? current.status_text : statusText.trim(),
    presenceMode === undefined ? current.presence_mode : presenceMode,
    Date.now(), req.user.id
  );
  const profile = userView(getUser(req.user.id));
  broadcast({ type: 'profile_updated', scope: 'user_network', userId: req.user.id, profile });
  audit(req.user.id, 'profile_update', null, clientIp(req));
  return res.json({ profile });
});

router.post('/profile/avatar', writeLimiter, (req, res) => {
  const { dataUrl } = req.body || {};
  if (typeof dataUrl !== 'string') return res.status(400).json({ error: 'Avatar image required.' });
  const match = dataUrl.match(/^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return res.status(400).json({ error: 'Use a PNG, JPEG, GIF, or WebP image.' });
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 2 * 1024 * 1024) return res.status(400).json({ error: 'Avatar must be 2 MB or less.' });
  const extension = match[1] === 'jpeg' ? 'jpg' : match[1];
  const filename = `${req.user.id}-${crypto.randomBytes(8).toString('hex')}.${extension}`;
  fs.writeFileSync(path.join(avatarDir, filename), bytes, { flag: 'wx' });
  const avatarUrl = `/uploads/avatars/${filename}`;
  const previous = db.prepare('SELECT avatar_path FROM users WHERE id = ?').get(req.user.id).avatar_path;
  db.prepare('UPDATE users SET avatar_path = ?, updated_at = ? WHERE id = ?').run(avatarUrl, Date.now(), req.user.id);
  if (previous && previous.startsWith('/uploads/avatars/')) {
    try { fs.unlinkSync(path.join(avatarDir, path.basename(previous))); } catch (err) { }
  }
  const profile = userView(getUser(req.user.id));
  broadcast({ type: 'profile_updated', scope: 'user_network', userId: req.user.id, profile });
  return res.json({ profile });
});

router.get('/users/search', (req, res) => {
  const query = String(req.query.q || '').trim();
  if (query.length < 2) return res.json({ users: [] });
  const users = db.prepare(`
    SELECT id, username, display_name, avatar_color, avatar_path, bio, status_text, presence_mode, created_at
    FROM users WHERE disabled = 0 AND id != ? AND (username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')
    ORDER BY username COLLATE NOCASE LIMIT 20
  `).all(req.user.id, `%${query.replace(/[\\%_]/g, '\\$&')}%`, `%${query.replace(/[\\%_]/g, '\\$&')}%`);
  return res.json({ users: users.map((user) => ({ ...userView(user), relation: (friendship(req.user.id, user.id) || {}).status || 'none' })) });
});

router.get('/friends', (req, res) => {
  const rows = db.prepare(`
    SELECT f.*, u.id, u.username, u.display_name, u.avatar_color, u.avatar_path, u.bio, u.status_text, u.presence_mode, u.created_at
    FROM friendships f JOIN users u ON u.id = CASE WHEN f.user_low = ? THEN f.user_high ELSE f.user_low END
    WHERE (f.user_low = ? OR f.user_high = ?) ORDER BY f.updated_at DESC
  `).all(req.user.id, req.user.id, req.user.id);
  const items = rows.map((row) => ({ ...userView(row), status: row.status, direction: row.status === 'pending' ? (row.requester_id === req.user.id ? 'outgoing' : 'incoming') : 'accepted' }));
  return res.json({ friends: items.filter((item) => item.status === 'accepted'), incoming: items.filter((item) => item.direction === 'incoming'), outgoing: items.filter((item) => item.direction === 'outgoing') });
});

router.post('/friends/request', writeLimiter, (req, res) => {
  const username = String((req.body || {}).username || '').trim();
  const target = db.prepare('SELECT id, username, display_name, avatar_color, avatar_path, bio, status_text, presence_mode, created_at FROM users WHERE username = ? COLLATE NOCASE AND disabled = 0').get(username);
  if (!target || target.id === req.user.id) return res.status(404).json({ error: 'User not found.' });
  const existing = friendship(req.user.id, target.id);
  if (existing && existing.status === 'accepted') return res.status(409).json({ error: 'You are already friends.' });
  const [low, high] = pair(req.user.id, target.id);
  const now = Date.now();
  db.prepare(`INSERT INTO friendships (user_low, user_high, requester_id, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)
    ON CONFLICT(user_low, user_high) DO UPDATE SET requester_id = excluded.requester_id, status = 'pending', updated_at = excluded.updated_at`)
    .run(low, high, req.user.id, now, now);
  broadcast({ type: 'friend_request', scope: 'users', userIds: [target.id], from: userView(getUser(req.user.id)) });
  return res.status(201).json({ request: { ...userView(target), direction: 'outgoing' } });
});

router.post('/friends/:userId/accept', writeLimiter, (req, res) => {
  const targetId = Number(req.params.userId);
  const row = friendship(req.user.id, targetId);
  if (!row || row.status !== 'pending' || row.requester_id === req.user.id) return res.status(404).json({ error: 'Friend request not found.' });
  db.prepare("UPDATE friendships SET status = 'accepted', updated_at = ? WHERE user_low = ? AND user_high = ?").run(Date.now(), row.user_low, row.user_high);
  broadcast({ type: 'friend_accepted', scope: 'users', userIds: [targetId], user: userView(getUser(req.user.id)) });
  return res.json({ friend: userView(getUser(targetId)) });
});

router.delete('/friends/:userId', writeLimiter, (req, res) => {
  const [low, high] = pair(req.user.id, Number(req.params.userId));
  db.prepare('DELETE FROM friendships WHERE user_low = ? AND user_high = ?').run(low, high);
  broadcast({ type: 'friend_removed', scope: 'users', userIds: [Number(req.params.userId)], userId: req.user.id });
  return res.json({ ok: true });
});

router.get('/conversations', (req, res) => {
  const rows = db.prepare(`SELECT c.* FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id WHERE cm.user_id = ? ORDER BY c.updated_at DESC`).all(req.user.id);
  return res.json({ conversations: rows.map((row) => conversationView(row, req.user.id)) });
});

router.post('/conversations/direct/:userId', writeLimiter, (req, res) => {
  const targetId = Number(req.params.userId);
  if (!areFriends(req.user.id, targetId)) return res.status(403).json({ error: 'Direct messages are available after becoming friends.' });
  const existing = db.prepare(`
    SELECT c.* FROM conversations c
    JOIN conversation_members a ON a.conversation_id = c.id AND a.user_id = ?
    JOIN conversation_members b ON b.conversation_id = c.id AND b.user_id = ?
    WHERE c.type = 'dm' AND (SELECT COUNT(*) FROM conversation_members cm WHERE cm.conversation_id = c.id) = 2 LIMIT 1
  `).get(req.user.id, targetId);
  if (existing) return res.json({ conversation: conversationView(existing, req.user.id) });
  const now = Date.now();
  const create = db.transaction(() => {
    const info = db.prepare("INSERT INTO conversations (type, owner_id, created_at, updated_at) VALUES ('dm', ?, ?, ?)").run(req.user.id, now, now);
    db.prepare("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(info.lastInsertRowid, req.user.id, now);
    db.prepare("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(info.lastInsertRowid, targetId, now);
    return db.prepare('SELECT * FROM conversations WHERE id = ?').get(info.lastInsertRowid);
  });
  const conversation = create();
  const view = conversationView(conversation, req.user.id);
  broadcast({ type: 'conversation_created', scope: 'users', userIds: [req.user.id, targetId], conversationId: conversation.id });
  return res.status(201).json({ conversation: view });
});

router.post('/conversations/group', writeLimiter, (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  const memberIds = Array.from(new Set(((req.body || {}).memberIds || []).map(Number))).filter((id) => id !== req.user.id);
  if (!name || name.length > 64) return res.status(400).json({ error: 'Group name must be 1-64 characters.' });
  if (!memberIds.length || memberIds.length > 19) return res.status(400).json({ error: 'Choose between 1 and 19 friends.' });
  if (memberIds.some((id) => !areFriends(req.user.id, id))) return res.status(403).json({ error: 'Every group member must be your friend.' });
  const now = Date.now();
  const create = db.transaction(() => {
    const info = db.prepare("INSERT INTO conversations (type, name, owner_id, created_at, updated_at) VALUES ('group', ?, ?, ?, ?)").run(name, req.user.id, now, now);
    const insert = db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)');
    insert.run(info.lastInsertRowid, req.user.id, 'owner', now);
    for (const id of memberIds) insert.run(info.lastInsertRowid, id, 'member', now);
    return db.prepare('SELECT * FROM conversations WHERE id = ?').get(info.lastInsertRowid);
  });
  const conversation = create();
  broadcast({ type: 'conversation_created', scope: 'users', userIds: [req.user.id, ...memberIds], conversationId: conversation.id });
  return res.status(201).json({ conversation: conversationView(conversation, req.user.id) });
});

router.get('/conversations/:conversationId/messages', requireConversation, (req, res) => {
  const before = Number(req.query.before || Number.MAX_SAFE_INTEGER);
  const messages = db.prepare(`
    SELECT dm.*, u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_path, u.bio, u.status_text, u.presence_mode, u.created_at
    FROM direct_messages dm JOIN users u ON u.id = dm.user_id
    WHERE dm.conversation_id = ? AND dm.id < ? AND dm.deleted = 0 ORDER BY dm.id DESC LIMIT 50
  `).all(req.conversationId, before).reverse();
  return res.json({ messages: messages.map(messageView) });
});

router.post('/conversations/:conversationId/messages', writeLimiter, requireConversation, (req, res) => {
  const content = String((req.body || {}).content || '').trim();
  if (!valid.messageContent(content)) return res.status(400).json({ error: 'Message must be 1-4000 characters.' });
  const now = Date.now();
  const info = db.prepare('INSERT INTO direct_messages (conversation_id, user_id, content, created_at) VALUES (?, ?, ?, ?)').run(req.conversationId, req.user.id, content, now);
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, req.conversationId);
  const message = db.prepare(`SELECT dm.*, u.id AS author_id, u.username, u.display_name, u.avatar_color, u.avatar_path, u.bio, u.status_text, u.presence_mode, u.created_at FROM direct_messages dm JOIN users u ON u.id = dm.user_id WHERE dm.id = ?`).get(info.lastInsertRowid);
  const view = messageView(message);
  broadcast({ type: 'direct_message', conversationId: req.conversationId, message: view });
  return res.status(201).json({ message: view });
});

router.post('/conversations/:conversationId/read', requireConversation, (req, res) => {
  const latest = db.prepare('SELECT MAX(id) AS id FROM direct_messages WHERE conversation_id = ?').get(req.conversationId).id || 0;
  db.prepare('UPDATE conversation_members SET last_read_message_id = ? WHERE conversation_id = ? AND user_id = ?').run(latest, req.conversationId, req.user.id);
  return res.json({ ok: true, lastReadMessageId: latest });
});

router.post('/conversations/:conversationId/members', writeLimiter, requireConversation, (req, res) => {
  const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(req.conversationId);
  if (!conversation || conversation.type !== 'group' || !['owner', 'admin'].includes(req.conversationMember.role)) return res.status(403).json({ error: 'Only group managers can add members.' });
  const userId = Number((req.body || {}).userId);
  if (!areFriends(req.user.id, userId)) return res.status(403).json({ error: 'Add friends to the group.' });
  db.prepare("INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(req.conversationId, userId, Date.now());
  broadcast({ type: 'conversation_members_changed', scope: 'users', userIds: [userId], conversationId: req.conversationId });
  broadcast({ type: 'conversation_members_changed', conversationId: req.conversationId });
  return res.json({ conversation: conversationView(conversation, req.user.id) });
});

module.exports = router;
