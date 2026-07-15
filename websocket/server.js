const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const config = require('../shared/config');
const { createLogger } = require('../shared/logger');

const log = createLogger('websocket');

const sockets = new Map();
const channelSubs = new Map();
const conversationSubs = new Map();
const voiceRooms = new Map();
const online = new Map();
const supportRooms = new Map();
const supportAgents = new Set();

function broadcastAll(payload, exceptId) {
  for (const [sid, s] of sockets) {
    if (sid === exceptId) continue;
    send(s.ws, payload);
  }
}

function markOnline(state) {
  const count = (online.get(state.user.id) || 0) + 1;
  online.set(state.user.id, count);
  if (count === 1) broadcastAll({ type: 'presence', event: 'online', userId: state.user.id }, state.id);
  send(state.ws, { type: 'presence', event: 'online_list', userIds: Array.from(online.keys()) });
}

function markOffline(state) {
  const count = (online.get(state.user.id) || 1) - 1;
  if (count <= 0) {
    online.delete(state.user.id);
    broadcastAll({ type: 'presence', event: 'offline', userId: state.user.id });
  } else {
    online.set(state.user.id, count);
  }
}

function backendVerify(pathName, token) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify({ token }));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: config.backendPort,
        path: pathName,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          'x-internal-secret': config.internalSecret
        }
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(null);
          try { resolve(JSON.parse(body)); } catch (err) { resolve(null); }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.write(data);
    req.end();
  });
}

function verifyTokenWithBackend(token) {
  return backendVerify('/internal/verify-token', token);
}

function verifySupportWithBackend(token) {
  return backendVerify('/internal/verify-support-token', token);
}

function sendToAgents(payload) {
  for (const sid of supportAgents) {
    const s = sockets.get(sid);
    if (s) send(s.ws, payload);
  }
}

function sendToSupportRoom(sessionId, payload) {
  const room = supportRooms.get(sessionId);
  if (!room) return;
  for (const sid of room) {
    const s = sockets.get(sid);
    if (s) send(s.ws, payload);
  }
}

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

function subscribe(state, channelId) {
  if (!state.allowedChannels.has(channelId)) return false;
  state.subscribed.add(channelId);
  if (!channelSubs.has(channelId)) channelSubs.set(channelId, new Set());
  channelSubs.get(channelId).add(state.id);
  return true;
}

function broadcastToChannel(channelId, payload, exceptId) {
  const subs = channelSubs.get(channelId);
  if (!subs) return;
  for (const id of subs) {
    if (id === exceptId) continue;
    const target = sockets.get(id);
    if (target) send(target.ws, payload);
  }
}

function subscribeConversation(state, conversationId) {
  if (!state.allowedConversations.has(conversationId)) return false;
  state.subscribedConversations.add(conversationId);
  if (!conversationSubs.has(conversationId)) conversationSubs.set(conversationId, new Set());
  conversationSubs.get(conversationId).add(state.id);
  return true;
}

function broadcastToConversation(conversationId, payload, exceptId) {
  const subscribers = conversationSubs.get(conversationId);
  if (!subscribers) return;
  for (const id of subscribers) {
    if (id === exceptId) continue;
    const target = sockets.get(id);
    if (target) send(target.ws, payload);
  }
}

function sendToUsers(userIds, payload) {
  const allowed = new Set((userIds || []).map(Number));
  for (const [, state] of sockets) {
    if (!state.isGuest && allowed.has(state.user.id)) {
      if (payload.conversationId && (payload.type === 'conversation_created' || payload.type === 'conversation_members_changed')) {
        state.allowedConversations.add(Number(payload.conversationId));
        subscribeConversation(state, Number(payload.conversationId));
      }
      send(state.ws, payload);
    }
  }
}

function leaveVoice(state) {
  if (!state.voiceChannel) return;
  const room = voiceRooms.get(state.voiceChannel);
  if (room) {
    room.delete(state.id);
    for (const peerId of room) {
      const peer = sockets.get(peerId);
      if (peer) send(peer.ws, { type: 'voice_peer_left', channelId: state.voiceChannel, peerId: state.id, userId: state.user.id });
    }
    if (room.size === 0) voiceRooms.delete(state.voiceChannel);
  }
  state.voiceChannel = null;
}

function joinVoice(state, channelId) {
  if (!state.allowedChannels.has(channelId)) {
    send(state.ws, { type: 'error', message: 'Not authorized for this voice channel.' });
    return;
  }
  leaveVoice(state);
  state.voiceChannel = channelId;
  if (!voiceRooms.has(channelId)) voiceRooms.set(channelId, new Set());
  const room = voiceRooms.get(channelId);

  const peers = [];
  for (const peerId of room) {
    const peer = sockets.get(peerId);
    if (peer) peers.push({ peerId, userId: peer.user.id, displayName: peer.user.displayName, avatarColor: peer.user.avatarColor });
  }
  room.add(state.id);
  send(state.ws, { type: 'voice_peers', channelId, selfId: state.id, peers });
  for (const peerId of room) {
    if (peerId === state.id) continue;
    const peer = sockets.get(peerId);
    if (peer) {
      send(peer.ws, {
        type: 'voice_peer_joined',
        channelId,
        peerId: state.id,
        userId: state.user.id,
        displayName: state.user.displayName,
        avatarColor: state.user.avatarColor
      });
    }
  }
}

function relaySignal(state, msg) {
  const target = sockets.get(msg.targetId);
  if (!target || target.voiceChannel !== state.voiceChannel) return;
  send(target.ws, {
    type: msg.type,
    channelId: state.voiceChannel,
    fromId: state.id,
    userId: state.user.id,
    payload: msg.payload
  });
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/internal/broadcast') {
    const provided = req.headers['x-internal-secret'];
    if (provided !== config.internalSecret) {
      res.writeHead(403); return res.end('forbidden');
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try {
        const event = JSON.parse(body);
        if (event.type === 'support_message') {
          sendToSupportRoom(event.sessionId, event);
          if (event.toAgents) sendToAgents(event);
        } else if (event.type === 'support_session_new' || event.scope === 'support_agents') {
          sendToAgents(event);
        } else if (event.type === 'support_closed') {
          sendToSupportRoom(event.sessionId, event);
          sendToAgents(event);
        } else if (event.scope === 'users') {
          sendToUsers(event.userIds, event);
        } else if (event.conversationId) {
          broadcastToConversation(Number(event.conversationId), event);
        } else if (event.scope === 'user_network') {
          broadcastAll(event);
        } else if (event.channelId) {
          broadcastToChannel(event.channelId, event);
        } else if (event.scope === 'guild' && event.guildId) {
          for (const [, s] of sockets) send(s.ws, event);
        }
      } catch (err) {
        log.warn('bad_broadcast', { error: err.message });
      }
      res.writeHead(200); res.end('ok');
    });
    return;
  }
  if (req.url === '/internal/stats') {
    if (req.headers['x-internal-secret'] !== config.internalSecret) { res.writeHead(403); return res.end('forbidden'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      online: online.size,
      sockets: sockets.size,
      voiceRooms: voiceRooms.size,
      supportAgents: supportAgents.size,
      supportRooms: supportRooms.size
    }));
  }
  if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
  res.writeHead(404); res.end('not found');
});

const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });

function handleClientMessage(state, raw) {
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch (err) { return; }
  if (!msg || typeof msg.type !== 'string') return;

  if (state.isGuest) {
    if (msg.type === 'support_typing') {
      sendToAgents({ type: 'support_typing', sessionId: state.support.sessionId, from: 'guest', name: state.support.name });
    }
    return;
  }

  switch (msg.type) {
    case 'client_ping':
      send(state.ws, { type: 'client_pong', sentAt: Number(msg.sentAt) || Date.now() });
      break;
    case 'support_agent_subscribe':
      if (state.isAdmin) {
        supportAgents.add(state.id);
        send(state.ws, { type: 'support_agent_ready' });
      }
      break;
    case 'support_typing':
      if (state.isAdmin && msg.sessionId) {
        sendToSupportRoom(Number(msg.sessionId), { type: 'support_typing', sessionId: Number(msg.sessionId), from: 'agent', name: state.user.displayName });
      }
      break;
    case 'subscribe':
      if (Array.isArray(msg.channelIds)) {
        for (const cid of msg.channelIds) subscribe(state, Number(cid));
      }
      if (Array.isArray(msg.conversationIds)) {
        for (const id of msg.conversationIds) subscribeConversation(state, Number(id));
      }
      break;
    case 'typing':
      if (state.subscribed.has(Number(msg.channelId))) {
        broadcastToChannel(Number(msg.channelId), {
          type: 'typing',
          channelId: Number(msg.channelId),
          userId: state.user.id,
          displayName: state.user.displayName
        }, state.id);
      }
      break;
    case 'conversation_typing':
      if (state.subscribedConversations.has(Number(msg.conversationId))) {
        broadcastToConversation(Number(msg.conversationId), {
          type: 'conversation_typing',
          conversationId: Number(msg.conversationId),
          userId: state.user.id,
          displayName: state.user.displayName
        }, state.id);
      }
      break;
    case 'voice_join':
      joinVoice(state, Number(msg.channelId));
      break;
    case 'voice_leave':
      leaveVoice(state);
      break;
    case 'voice_offer':
    case 'voice_answer':
    case 'voice_ice':
      if (msg.targetId) relaySignal(state, msg);
      break;
    default:
      break;
  }
}

wss.on('connection', async (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const token = url.searchParams.get('token');
  const supportToken = url.searchParams.get('support');

  ws.on('pong', () => { if (ws._state) ws._state.alive = true; });

  if (supportToken) {
    const verified = await verifySupportWithBackend(supportToken);
    if (!verified) { send(ws, { type: 'error', message: 'Invalid support session.' }); return ws.close(); }
    const id = crypto.randomBytes(12).toString('hex');
    const state = { id, ws, isGuest: true, support: { sessionId: verified.sessionId, name: verified.name }, alive: true };
    ws._state = state;
    sockets.set(id, state);
    if (!supportRooms.has(verified.sessionId)) supportRooms.set(verified.sessionId, new Set());
    supportRooms.get(verified.sessionId).add(id);
    ws.on('message', (raw) => handleClientMessage(state, raw));
    send(ws, { type: 'support_ready', sessionId: verified.sessionId });
    log.info('support_guest_connected', { sessionId: verified.sessionId, socketId: id });
    ws.on('close', () => {
      const room = supportRooms.get(verified.sessionId);
      if (room) { room.delete(id); if (room.size === 0) supportRooms.delete(verified.sessionId); }
      sockets.delete(id);
      log.info('support_guest_disconnected', { sessionId: verified.sessionId, socketId: id });
    });
    return;
  }

  if (!token) { send(ws, { type: 'error', message: 'Token required.' }); return ws.close(); }

  const earlyMessages = [];
  const bufferEarly = (raw) => earlyMessages.push(raw);
  ws.on('message', bufferEarly);

  const verified = await verifyTokenWithBackend(token);
  if (!verified) { send(ws, { type: 'error', message: 'Invalid token.' }); return ws.close(); }

  const id = crypto.randomBytes(12).toString('hex');
  const state = {
    id,
    ws,
    user: verified.user,
    isAdmin: !!verified.user.isAdmin,
    allowedChannels: new Set(verified.channels),
    allowedConversations: new Set(verified.conversations || []),
    subscribed: new Set(),
    subscribedConversations: new Set(),
    voiceChannel: null,
    alive: true
  };
  ws._state = state;
  sockets.set(id, state);
  log.info('ws_connected', { userId: state.user.id, socketId: id });

  ws.off('message', bufferEarly);
  ws.on('message', (raw) => handleClientMessage(state, raw));
  for (const raw of earlyMessages) handleClientMessage(state, raw);

  send(ws, { type: 'ready', socketId: id, user: state.user });
  markOnline(state);

  ws.on('close', () => {
    leaveVoice(state);
    for (const cid of state.subscribed) {
      const subs = channelSubs.get(cid);
      if (subs) { subs.delete(state.id); if (subs.size === 0) channelSubs.delete(cid); }
    }
    for (const conversationId of state.subscribedConversations) {
      const subscribers = conversationSubs.get(conversationId);
      if (subscribers) { subscribers.delete(state.id); if (subscribers.size === 0) conversationSubs.delete(conversationId); }
    }
    supportAgents.delete(id);
    sockets.delete(id);
    markOffline(state);
    log.info('ws_disconnected', { userId: state.user.id, socketId: id });
  });
});

const heartbeat = setInterval(() => {
  for (const [, state] of sockets) {
    if (!state.alive) { state.ws.terminate(); continue; }
    state.alive = false;
    try { state.ws.ping(); } catch (err) { /* ignore */ }
  }
}, 30000);
heartbeat.unref();

server.listen(config.websocketPort, config.websocketHost, () => {
  log.info('WebSocket listening', { host: config.websocketHost, port: config.websocketPort });
});

process.on('SIGINT', () => { clearInterval(heartbeat); server.close(() => process.exit(0)); });
process.on('SIGTERM', () => { clearInterval(heartbeat); server.close(() => process.exit(0)); });
process.on('uncaughtException', (err) => log.error('ws_uncaught', { message: err.message }));
