const express = require('express');
const crypto = require('crypto');
const { db, audit } = require('../db');
const { authenticate, writeLimiter, isMember, clientIp, validators } = require('../security');
const { broadcast } = require('../realtime');

const router = express.Router();
const valid = validators();
const PERMISSIONS = { MANAGE_SERVER: 1, MANAGE_CHANNELS: 2, MANAGE_ROLES: 4, WARN_MEMBERS: 8, KICK_MEMBERS: 16, BAN_MEMBERS: 32, MANAGE_MESSAGES: 64, MANAGE_VOICE: 128 };

function memberPermissions(guildId, userId) {
  const membership = db.prepare('SELECT role FROM guild_members WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
  if (!membership) return 0;
  if (membership.role === 'owner' || membership.role === 'admin') return 0x7fffffff;
  const rows = db.prepare(`SELECT r.permissions FROM guild_member_roles mr JOIN guild_roles r ON r.id = mr.role_id WHERE mr.guild_id = ? AND mr.user_id = ?`).all(guildId, userId);
  return rows.reduce((permissions, row) => permissions | Number(row.permissions), 0);
}

function requirePermission(permission) {
  return (req, res, next) => {
    const guildId = Number(req.params.guildId);
    if ((memberPermissions(guildId, req.user.id) & permission) !== permission) return res.status(403).json({ error: 'You do not have permission for this server action.' });
    req.guildId = guildId;
    return next();
  };
}

router.use(authenticate);

function guildView(guild, userId) {
  const membership = db.prepare('SELECT role FROM guild_members WHERE guild_id = ? AND user_id = ?').get(guild.id, userId);
  return {
    id: guild.id,
    name: guild.name,
    iconColor: guild.icon_color,
    ownerId: guild.owner_id,
    inviteCode: guild.invite_code,
    description: guild.description || '',
    systemChannelId: guild.system_channel_id || null,
    role: membership ? membership.role : null,
    isOwner: guild.owner_id === userId
  };
}

function channelView(channel) {
  return {
    id: channel.id,
    guildId: channel.guild_id,
    name: channel.name,
    type: channel.type,
    position: channel.position
  };
}

router.get('/', (req, res) => {
  const guilds = db.prepare(`
    SELECT g.* FROM guilds g
    JOIN guild_members m ON m.guild_id = g.id
    WHERE m.user_id = ?
    ORDER BY g.created_at ASC
  `).all(req.user.id);
  res.json({ guilds: guilds.map((g) => guildView(g, req.user.id)) });
});

router.post('/', writeLimiter, (req, res) => {
  const { name } = req.body || {};
  if (!valid.guildName(name)) return res.status(400).json({ error: 'Server name must be 1-64 characters.' });

  const now = Date.now();
  const invite = crypto.randomBytes(6).toString('base64url');
  const info = db.prepare('INSERT INTO guilds (name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?)')
    .run(name.trim(), req.user.id, invite, now);
  const guildId = info.lastInsertRowid;

  db.prepare('INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
    .run(guildId, req.user.id, 'owner', now);
  db.prepare('INSERT INTO channels (guild_id, name, type, position, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(guildId, 'general', 'text', 0, now);
  db.prepare('INSERT INTO channels (guild_id, name, type, position, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(guildId, 'voice', 'voice', 1, now);

  audit(req.user.id, 'guild_create', { guildId, name }, clientIp(req));
  const guild = db.prepare('SELECT * FROM guilds WHERE id = ?').get(guildId);
  res.status(201).json({ guild: guildView(guild, req.user.id) });
});

router.post('/join', writeLimiter, (req, res) => {
  const { inviteCode } = req.body || {};
  if (typeof inviteCode !== 'string' || !inviteCode.trim()) return res.status(400).json({ error: 'Invite code required.' });
  const guild = db.prepare('SELECT * FROM guilds WHERE invite_code = ?').get(inviteCode.trim());
  if (!guild) return res.status(404).json({ error: 'Invite not found.' });
  if (isMember(guild.id, req.user.id)) return res.json({ guild: guildView(guild, req.user.id) });

  db.prepare('INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
    .run(guild.id, req.user.id, 'member', Date.now());
  audit(req.user.id, 'guild_join', { guildId: guild.id }, clientIp(req));
  broadcast({ type: 'presence', scope: 'guild', guildId: guild.id, event: 'member_joined', user: { id: req.user.id, displayName: req.user.display_name } });
  res.json({ guild: guildView(guild, req.user.id) });
});

router.get('/:guildId/channels', (req, res) => {
  const guildId = Number(req.params.guildId);
  if (!isMember(guildId, req.user.id)) return res.status(403).json({ error: 'Not a member of this server.' });
  const channels = db.prepare('SELECT * FROM channels WHERE guild_id = ? ORDER BY position ASC, id ASC').all(guildId);
  res.json({ channels: channels.map(channelView) });
});

router.post('/:guildId/channels', writeLimiter, (req, res) => {
  const guildId = Number(req.params.guildId);
  const membership = db.prepare('SELECT role FROM guild_members WHERE guild_id = ? AND user_id = ?').get(guildId, req.user.id);
  if (!membership || (membership.role !== 'owner' && membership.role !== 'admin')) {
    return res.status(403).json({ error: 'Only server admins can create channels.' });
  }
  let { name, type } = req.body || {};
  name = typeof name === 'string' ? name.trim().toLowerCase().replace(/\s+/g, '-') : '';
  if (!valid.channelName(name)) return res.status(400).json({ error: 'Channel name must be lowercase letters, numbers, or dashes.' });
  type = type === 'voice' ? 'voice' : 'text';

  const position = (db.prepare('SELECT MAX(position) AS p FROM channels WHERE guild_id = ?').get(guildId).p || 0) + 1;
  const info = db.prepare('INSERT INTO channels (guild_id, name, type, position, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(guildId, name, type, position, Date.now());
  const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(info.lastInsertRowid);
  audit(req.user.id, 'channel_create', { guildId, channelId: channel.id, type }, clientIp(req));
  broadcast({ type: 'channel_created', guildId, channel: channelView(channel) });
  res.status(201).json({ channel: channelView(channel) });
});

router.get('/:guildId/members', (req, res) => {
  const guildId = Number(req.params.guildId);
  if (!isMember(guildId, req.user.id)) return res.status(403).json({ error: 'Not a member of this server.' });
  const members = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.avatar_color, u.avatar_path, u.bio, u.status_text, m.role
    FROM guild_members m JOIN users u ON u.id = m.user_id
    WHERE m.guild_id = ?
    ORDER BY m.role DESC, u.display_name ASC
  `).all(guildId);
  res.json({
    members: members.map((m) => ({
      id: m.id,
      username: m.username,
      displayName: m.display_name,
      avatarColor: m.avatar_color,
      avatarUrl: m.avatar_path || null,
      bio: m.bio || '',
      statusText: m.status_text || '',
      role: m.role,
      permissions: memberPermissions(guildId, m.id),
      roles: db.prepare(`SELECT r.id, r.name, r.color, r.permissions, r.position FROM guild_member_roles mr JOIN guild_roles r ON r.id = mr.role_id WHERE mr.guild_id = ? AND mr.user_id = ? ORDER BY r.position DESC`).all(guildId, m.id)
    }))
  });
});

router.get('/:guildId/settings', (req, res) => {
  const guildId = Number(req.params.guildId);
  if (!isMember(guildId, req.user.id)) return res.status(403).json({ error: 'Not a member of this server.' });
  const guild = db.prepare('SELECT * FROM guilds WHERE id = ?').get(guildId);
  const roles = db.prepare('SELECT id, name, color, permissions, position FROM guild_roles WHERE guild_id = ? ORDER BY position DESC, id ASC').all(guildId);
  return res.json({ guild: guildView(guild, req.user.id), roles, permissions: memberPermissions(guildId, req.user.id), permissionMap: PERMISSIONS });
});

router.patch('/:guildId/settings', writeLimiter, requirePermission(PERMISSIONS.MANAGE_SERVER), (req, res) => {
  const guild = db.prepare('SELECT * FROM guilds WHERE id = ?').get(req.guildId);
  if (!guild) return res.status(404).json({ error: 'Server not found.' });
  const name = req.body.name === undefined ? guild.name : String(req.body.name).trim();
  const description = req.body.description === undefined ? guild.description : String(req.body.description).trim();
  const iconColor = req.body.iconColor === undefined ? guild.icon_color : String(req.body.iconColor);
  const systemChannelId = req.body.systemChannelId === undefined ? guild.system_channel_id : Number(req.body.systemChannelId) || null;
  if (!valid.guildName(name) || description.length > 300 || !/^#[0-9a-fA-F]{6}$/.test(iconColor)) return res.status(400).json({ error: 'Check the server name, description, and icon color.' });
  if (systemChannelId && !db.prepare('SELECT 1 FROM channels WHERE id = ? AND guild_id = ?').get(systemChannelId, req.guildId)) return res.status(400).json({ error: 'Invalid system channel.' });
  db.prepare('UPDATE guilds SET name = ?, description = ?, icon_color = ?, system_channel_id = ? WHERE id = ?').run(name, description, iconColor, systemChannelId, req.guildId);
  const updated = db.prepare('SELECT * FROM guilds WHERE id = ?').get(req.guildId);
  audit(req.user.id, 'guild_settings_update', { guildId: req.guildId }, clientIp(req));
  broadcast({ type: 'guild_updated', scope: 'guild', guildId: req.guildId, guild: guildView(updated, req.user.id) });
  return res.json({ guild: guildView(updated, req.user.id) });
});

router.post('/:guildId/roles', writeLimiter, requirePermission(PERMISSIONS.MANAGE_ROLES), (req, res) => {
  const name = String(req.body.name || '').trim();
  const color = String(req.body.color || '#6366f1');
  const permissions = Number(req.body.permissions) | 0;
  if (!name || name.length > 48 || !/^#[0-9a-fA-F]{6}$/.test(color) || permissions < 0 || permissions > 255) return res.status(400).json({ error: 'Invalid role settings.' });
  const position = (db.prepare('SELECT MAX(position) AS position FROM guild_roles WHERE guild_id = ?').get(req.guildId).position || 0) + 1;
  const info = db.prepare('INSERT INTO guild_roles (guild_id, name, color, permissions, position, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(req.guildId, name, color, permissions, position, Date.now());
  const role = db.prepare('SELECT id, name, color, permissions, position FROM guild_roles WHERE id = ?').get(info.lastInsertRowid);
  broadcast({ type: 'roles_updated', scope: 'guild', guildId: req.guildId });
  return res.status(201).json({ role });
});

router.patch('/:guildId/roles/:roleId', writeLimiter, requirePermission(PERMISSIONS.MANAGE_ROLES), (req, res) => {
  const role = db.prepare('SELECT * FROM guild_roles WHERE id = ? AND guild_id = ?').get(Number(req.params.roleId), req.guildId);
  if (!role) return res.status(404).json({ error: 'Role not found.' });
  const name = req.body.name === undefined ? role.name : String(req.body.name).trim();
  const color = req.body.color === undefined ? role.color : String(req.body.color);
  const permissions = req.body.permissions === undefined ? role.permissions : Number(req.body.permissions) | 0;
  if (!name || name.length > 48 || !/^#[0-9a-fA-F]{6}$/.test(color) || permissions < 0 || permissions > 255) return res.status(400).json({ error: 'Invalid role settings.' });
  db.prepare('UPDATE guild_roles SET name = ?, color = ?, permissions = ? WHERE id = ?').run(name, color, permissions, role.id);
  broadcast({ type: 'roles_updated', scope: 'guild', guildId: req.guildId });
  return res.json({ role: { id: role.id, name, color, permissions, position: role.position } });
});

router.delete('/:guildId/roles/:roleId', writeLimiter, requirePermission(PERMISSIONS.MANAGE_ROLES), (req, res) => {
  db.prepare('DELETE FROM guild_roles WHERE id = ? AND guild_id = ?').run(Number(req.params.roleId), req.guildId);
  broadcast({ type: 'roles_updated', scope: 'guild', guildId: req.guildId });
  return res.json({ ok: true });
});

router.post('/:guildId/members/:userId/roles/:roleId', writeLimiter, requirePermission(PERMISSIONS.MANAGE_ROLES), (req, res) => {
  const userId = Number(req.params.userId);
  const roleId = Number(req.params.roleId);
  if (!db.prepare('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?').get(req.guildId, userId) || !db.prepare('SELECT 1 FROM guild_roles WHERE guild_id = ? AND id = ?').get(req.guildId, roleId)) return res.status(404).json({ error: 'Member or role not found.' });
  db.prepare('INSERT OR IGNORE INTO guild_member_roles (guild_id, user_id, role_id, assigned_at) VALUES (?, ?, ?, ?)').run(req.guildId, userId, roleId, Date.now());
  broadcast({ type: 'roles_updated', scope: 'guild', guildId: req.guildId, userId });
  return res.json({ ok: true });
});

router.delete('/:guildId/members/:userId/roles/:roleId', writeLimiter, requirePermission(PERMISSIONS.MANAGE_ROLES), (req, res) => {
  db.prepare('DELETE FROM guild_member_roles WHERE guild_id = ? AND user_id = ? AND role_id = ?').run(req.guildId, Number(req.params.userId), Number(req.params.roleId));
  broadcast({ type: 'roles_updated', scope: 'guild', guildId: req.guildId, userId: Number(req.params.userId) });
  return res.json({ ok: true });
});

router.get('/:guildId/warnings', (req, res) => {
  const guildId = Number(req.params.guildId);
  const canModerate = (memberPermissions(guildId, req.user.id) & PERMISSIONS.WARN_MEMBERS) === PERMISSIONS.WARN_MEMBERS;
  const rows = canModerate ? db.prepare(`SELECT w.*, u.username, u.display_name, m.username AS moderator_username FROM moderation_warnings w JOIN users u ON u.id = w.user_id JOIN users m ON m.id = w.moderator_id WHERE w.guild_id = ? ORDER BY w.id DESC LIMIT 200`).all(guildId) : db.prepare(`SELECT w.*, u.username, u.display_name, m.username AS moderator_username FROM moderation_warnings w JOIN users u ON u.id = w.user_id JOIN users m ON m.id = w.moderator_id WHERE w.guild_id = ? AND w.user_id = ? ORDER BY w.id DESC LIMIT 100`).all(guildId, req.user.id);
  return res.json({ warnings: rows.map((row) => ({ id: row.id, guildId: row.guild_id, userId: row.user_id, username: row.username, displayName: row.display_name, moderatorUsername: row.moderator_username, reason: row.reason, severity: row.severity, acknowledgedAt: row.acknowledged_at, createdAt: row.created_at })), canModerate });
});

router.post('/:guildId/warnings', writeLimiter, requirePermission(PERMISSIONS.WARN_MEMBERS), (req, res) => {
  const userId = Number(req.body.userId);
  const reason = String(req.body.reason || '').trim();
  const severity = Math.min(Math.max(Number(req.body.severity) || 1, 1), 3);
  if (!reason || reason.length > 500 || !db.prepare('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?').get(req.guildId, userId)) return res.status(400).json({ error: 'Choose a valid member and provide a reason.' });
  const info = db.prepare('INSERT INTO moderation_warnings (guild_id, user_id, moderator_id, reason, severity, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(req.guildId, userId, req.user.id, reason, severity, Date.now());
  audit(req.user.id, 'member_warning', { guildId: req.guildId, targetId: userId, warningId: info.lastInsertRowid, severity }, clientIp(req));
  broadcast({ type: 'moderation_warning', scope: 'users', userIds: [userId], guildId: req.guildId, warning: { id: info.lastInsertRowid, reason, severity, moderatorUsername: req.user.username, createdAt: Date.now() } });
  return res.status(201).json({ warningId: info.lastInsertRowid });
});

router.post('/:guildId/warnings/:warningId/acknowledge', writeLimiter, (req, res) => {
  const warning = db.prepare('SELECT * FROM moderation_warnings WHERE id = ? AND guild_id = ? AND user_id = ?').get(Number(req.params.warningId), Number(req.params.guildId), req.user.id);
  if (!warning) return res.status(404).json({ error: 'Warning not found.' });
  db.prepare('UPDATE moderation_warnings SET acknowledged_at = ? WHERE id = ?').run(Date.now(), warning.id);
  return res.json({ ok: true });
});

router.delete('/:guildId/leave', writeLimiter, (req, res) => {
  const guildId = Number(req.params.guildId);
  const guild = db.prepare('SELECT * FROM guilds WHERE id = ?').get(guildId);
  if (!guild) return res.status(404).json({ error: 'Server not found.' });
  if (guild.owner_id === req.user.id) return res.status(400).json({ error: 'Owner cannot leave. Delete the server instead.' });
  db.prepare('DELETE FROM guild_members WHERE guild_id = ? AND user_id = ?').run(guildId, req.user.id);
  audit(req.user.id, 'guild_leave', { guildId }, clientIp(req));
  res.json({ ok: true });
});

module.exports = router;
