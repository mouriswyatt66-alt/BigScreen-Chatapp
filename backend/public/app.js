const state = {
  config: { appName: 'Working In BigScreen Chatapp', websocketUrl: 'ws://localhost:8081' },
  accessToken: null,
  csrfToken: null,
  user: null,
  guilds: [],
  channels: [],
  members: [],
  currentGuildId: null,
  currentChannelId: null,
  ws: null,
  socketId: null,
  wsReconnect: null,
  refreshTimer: null,
  typingTimers: {},
  typingUsers: new Map(),
  unreadChannels: new Map(),
  wsConnectedAt: 0,
  latency: null,
  latencyTimer: null,
  onlineUsers: new Set(),
  friends: [],
  friendRequests: { incoming: [], outgoing: [] },
  conversations: [],
  socialMode: false,
  currentConversationId: null,
  conversationTyping: new Map(),
  support: { sessionId: null, token: null, ws: null, open: false, reconnect: null },
  agent: { subscribed: false, sessions: [], activeSession: null, messages: [], unread: 0 },
  voice: {
    channelId: null,
    localStream: null,
    peers: new Map(),
    peerInfo: new Map(),
    muted: false,
    video: false,
    audioInputId: localStorage.getItem('media_audio_input') || '',
    videoInputId: localStorage.getItem('media_video_input') || '',
    audioOutputId: localStorage.getItem('media_audio_output') || '',
    devices: [],
    previewStream: null
  }
};

const $ = (id) => document.getElementById(id);

function getCookie(name) {
  const match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return match ? decodeURIComponent(match[1]) : null;
}

function initials(name) {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
}

function avatarContent(user) {
  const url = user && (user.avatarUrl || user.avatar_path);
  if (url && /^\/uploads\/avatars\/[a-zA-Z0-9.-]+$/.test(url)) return `<img src="${url}" alt="" />`;
  return escapeHtml(initials(user && (user.displayName || user.display_name)));
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

async function api(pathName, options = {}) {
  const opts = { method: options.method || 'GET', headers: {}, credentials: 'same-origin' };
  if (options.body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(options.body);
  }
  if (state.accessToken) opts.headers['Authorization'] = 'Bearer ' + state.accessToken;
  if (opts.method !== 'GET') {
    const csrf = getCookie('csrf_token') || state.csrfToken;
    if (csrf) opts.headers['X-CSRF-Token'] = csrf;
  }

  let res = await fetch('/api' + pathName, opts);
  if (res.status === 401 && !options._retry && pathName !== '/auth/refresh') {
    const refreshed = await refreshSession();
    if (refreshed) return api(pathName, { ...options, _retry: true });
  }
  return res;
}

async function refreshSession() {
  try {
    const csrf = getCookie('csrf_token');
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: csrf ? { 'X-CSRF-Token': csrf } : {},
      credentials: 'same-origin'
    });
    if (!res.ok) return false;
    const data = await res.json();
    applySession(data);
    return true;
  } catch (err) {
    return false;
  }
}

function applySession(data) {
  state.accessToken = data.accessToken;
  state.csrfToken = data.csrfToken;
  state.user = data.user;
  scheduleRefresh(data.expiresIn);
}

function scheduleRefresh(expiresIn) {
  if (state.refreshTimer) clearTimeout(state.refreshTimer);
  const ms = Math.max((expiresIn - 60) * 1000, 15000);
  state.refreshTimer = setTimeout(refreshSession, ms);
}

function showAuthError(msg) {
  const el = $('authError');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function setupAuthUI() {
  $('showRegister').addEventListener('click', (e) => {
    e.preventDefault();
    $('loginForm').classList.add('hidden');
    $('registerForm').classList.remove('hidden');
    $('authSub').textContent = 'Create an account to get started.';
    $('authError').classList.add('hidden');
  });
  $('showLogin').addEventListener('click', (e) => {
    e.preventDefault();
    $('registerForm').classList.add('hidden');
    $('loginForm').classList.remove('hidden');
    $('authSub').textContent = "Welcome back! We're glad to see you.";
    $('authError').classList.add('hidden');
  });

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('authError').classList.add('hidden');
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ identifier: $('loginId').value, password: $('loginPassword').value })
    });
    const data = await res.json();
    if (!res.ok) return showAuthError(data.error || 'Login failed.');
    applySession(data);
    enterApp();
  });

  $('registerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('authError').classList.add('hidden');
    const res = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        email: $('regEmail').value,
        username: $('regUsername').value,
        displayName: $('regDisplay').value,
        password: $('regPassword').value
      })
    });
    const data = await res.json();
    if (!res.ok) return showAuthError(data.error || 'Registration failed.');
    applySession(data);
    enterApp();
  });
}

function renderSelf() {
  $('selfName').textContent = state.user.displayName;
  $('selfTag').textContent = '@' + state.user.username;
  const av = $('selfAvatar');
  av.innerHTML = avatarContent(state.user);
  av.style.background = state.user.avatarColor || '#5865f2';
  av.onclick = () => openProfile(state.user.id);
  av.setAttribute('role', 'button');
  av.setAttribute('title', 'Open your profile');
  $('adminBtn').classList.toggle('hidden', !state.user.isAdmin);
}

async function enterApp() {
  $('auth').classList.add('hidden');
  $('app').classList.remove('hidden');
  renderSelf();
  connectWs();
  await Promise.all([loadGuilds(), loadSocial()]);
  openSocialHome();
}

async function loadGuilds() {
  const res = await api('/guilds');
  if (!res.ok) return;
  const data = await res.json();
  state.guilds = data.guilds;
  renderGuilds();
}

function renderGuilds() {
  const list = $('guildList');
  list.innerHTML = '';
  for (const g of state.guilds) {
    const el = document.createElement('div');
    el.className = 'guild-icon' + (g.id === state.currentGuildId ? ' active' : '');
    el.textContent = initials(g.name);
    el.style.background = g.id === state.currentGuildId ? 'var(--brand)' : (g.iconColor || 'var(--bg-sidebar)');
    el.title = g.name;
    el.addEventListener('click', () => selectGuild(g.id));
    list.appendChild(el);
  }
}

async function selectGuild(guildId) {
  state.socialMode = false;
  state.currentConversationId = null;
  state.currentGuildId = guildId;
  const guild = state.guilds.find((g) => g.id === guildId);
  $('guildName').innerHTML = `<span>${escapeHtml(guild ? guild.name : 'Server')}</span>${guild && (guild.role === 'owner' || guild.role === 'admin') ? '<button class="server-settings-trigger" title="Server settings">⚙</button>' : ''}`;
  const settingsTrigger = $('guildName').querySelector('.server-settings-trigger');
  if (settingsTrigger) settingsTrigger.addEventListener('click', openServerSettings);
  renderGuilds();
  await loadChannels(guildId);
  await loadMembers(guildId);
}

async function loadChannels(guildId) {
  const res = await api(`/guilds/${guildId}/channels`);
  if (!res.ok) return;
  const data = await res.json();
  state.channels = data.channels;
  renderChannels();
  subscribeChannels();
  const firstText = state.channels.find((c) => c.type === 'text');
  if (firstText) selectChannel(firstText.id);
}

function renderChannels() {
  const list = $('channelList');
  list.innerHTML = '';
  const guild = state.guilds.find((g) => g.id === state.currentGuildId);
  const canManage = guild && (guild.role === 'owner' || guild.role === 'admin');

  const textLabel = document.createElement('div');
  textLabel.className = 'category-label';
  textLabel.innerHTML = '<span>Text Channels</span>' + (canManage ? '<span class="add-ch" data-type="text">+</span>' : '');
  list.appendChild(textLabel);

  for (const c of state.channels.filter((x) => x.type === 'text')) list.appendChild(channelRow(c));

  const voiceLabel = document.createElement('div');
  voiceLabel.className = 'category-label';
  voiceLabel.innerHTML = '<span>Voice Channels</span>' + (canManage ? '<span class="add-ch" data-type="voice">+</span>' : '');
  list.appendChild(voiceLabel);

  for (const c of state.channels.filter((x) => x.type === 'voice')) list.appendChild(channelRow(c));

  list.querySelectorAll('.add-ch').forEach((btn) => {
    btn.addEventListener('click', () => openCreateChannel(btn.dataset.type));
  });
}

function channelRow(c) {
  const el = document.createElement('div');
  el.className = 'channel-item' + (c.id === state.currentChannelId ? ' active' : '');
  const icon = c.type === 'voice' ? '🔊' : '#';
  const unread = state.unreadChannels.get(c.id) || 0;
  el.innerHTML = `<span class="ch-icon">${icon}</span><span class="ch-name">${escapeHtml(c.name)}</span>${unread ? `<span class="channel-unread">${unread > 99 ? '99+' : unread}</span>` : ''}`;
  el.addEventListener('click', () => {
    if (c.type === 'voice') joinVoice(c);
    else selectChannel(c.id);
  });
  return el;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function selectChannel(channelId) {
  const channel = state.channels.find((c) => c.id === channelId);
  if (!channel || channel.type !== 'text') return;
  state.currentChannelId = channelId;
  state.unreadChannels.delete(channelId);
  $('channelTitle').textContent = channel.name;
  $('channelSubtitle').textContent = 'Live conversation · messages update instantly';
  renderChannels();
  $('messageInput').disabled = false;
  $('sendBtn').disabled = false;
  $('composerShell').classList.remove('hidden');
  await loadMessages(channelId);
}

async function loadMessages(channelId) {
  const res = await api(`/channels/${channelId}/messages?limit=50`);
  const box = $('messages');
  box.innerHTML = '';
  if (!res.ok) return;
  const data = await res.json();
  for (const m of data.messages) appendMessage(m);
  box.scrollTop = box.scrollHeight;
}

function appendMessage(m) {
  if (m.channelId !== state.currentChannelId) return;
  const box = $('messages');
  const el = document.createElement('div');
  el.className = 'message';
  el.dataset.id = m.id;
  const canDelete = m.author.id === state.user.id || state.user.isAdmin;
  el.innerHTML = `
    <div class="avatar" style="background:${m.author.avatarColor}">${avatarContent(m.author)}</div>
    <div class="body">
      <div class="meta">
        <span class="author">${escapeHtml(m.author.displayName)}</span>
        <span class="time">${formatTime(m.createdAt)}</span>
        ${m.editedAt ? '<span class="edited">(edited)</span>' : ''}
        <span class="msg-actions">
          ${m.author.id === state.user.id ? '<button data-act="edit">Edit</button>' : ''}
          ${canDelete ? '<button data-act="delete">Delete</button>' : ''}
        </span>
      </div>
      <div class="content">${escapeHtml(m.content)}</div>
    </div>`;
  el.querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.act === 'delete') deleteMessage(m.id);
      if (btn.dataset.act === 'edit') editMessage(m.id, m.content);
    });
  });
  el.querySelector('.avatar').addEventListener('click', () => openProfile(m.author.id));
  el.querySelector('.author').addEventListener('click', () => openProfile(m.author.id));
  box.appendChild(el);
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 150;
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

async function deleteMessage(id) {
  await api(`/channels/${state.currentChannelId}/messages/${id}`, { method: 'DELETE' });
}

async function editMessage(id, current) {
  const next = prompt('Edit message', current);
  if (next === null || next.trim() === '' || next === current) return;
  await api(`/channels/${state.currentChannelId}/messages/${id}`, { method: 'PATCH', body: { content: next } });
}

async function sendMessage() {
  const input = $('messageInput');
  const content = input.value.trim();
  if (!content || (!state.currentChannelId && !state.currentConversationId)) return;
  input.value = '';
  if (state.socialMode && state.currentConversationId) {
    await api(`/social/conversations/${state.currentConversationId}/messages`, { method: 'POST', body: { content } });
    return;
  }
  await api(`/channels/${state.currentChannelId}/messages`, { method: 'POST', body: { content } });
}

async function loadMembers(guildId) {
  const res = await api(`/guilds/${guildId}/members`);
  if (!res.ok) return;
  const data = await res.json();
  state.members = data.members;
  renderMembers();
}

function renderMembers() {
  const list = $('memberList');
  list.innerHTML = '';
  const online = state.members.filter((m) => state.onlineUsers.has(m.id));
  const offline = state.members.filter((m) => !state.onlineUsers.has(m.id));
  $('memberOnlineCount').textContent = online.length;

  const section = (label, arr) => {
    if (!arr.length) return;
    const head = document.createElement('div');
    head.className = 'member-subhead';
    head.textContent = `${label} — ${arr.length}`;
    list.appendChild(head);
    for (const m of arr) {
      const isOnline = state.onlineUsers.has(m.id);
      const el = document.createElement('div');
      el.className = 'member-item' + (isOnline ? '' : ' is-offline');
      el.innerHTML = `
        <div class="avatar-wrap">
          <div class="avatar" style="background:${m.avatarColor}">${avatarContent(m)}</div>
          <span class="presence-dot ${isOnline ? 'online' : 'offline'}"></span>
        </div>
        <span class="m-name">${escapeHtml(m.displayName)}</span>
        ${m.role !== 'member' ? `<span class="m-role">${escapeHtml(m.role)}</span>` : ''}`;
      el.addEventListener('click', () => openProfile(m.id));
      list.appendChild(el);
    }
  };
  section('Online', online);
  section('Offline', offline);
}

function handlePresence(msg) {
  if (msg.event === 'online_list') {
    state.onlineUsers = new Set(msg.userIds);
    renderMembers();
  } else if (msg.event === 'online') {
    state.onlineUsers.add(msg.userId);
    renderMembers();
  } else if (msg.event === 'offline') {
    state.onlineUsers.delete(msg.userId);
    renderMembers();
  } else if (msg.event === 'member_joined') {
    if (msg.guildId === state.currentGuildId) loadMembers(state.currentGuildId);
  }
  if (state.socialMode) {
    renderSocialSidebar();
    if (!state.currentConversationId) renderSocialHome();
  }
}

function connectWs() {
  if (!state.accessToken) return;
  const url = state.config.websocketUrl + '?token=' + encodeURIComponent(state.accessToken);
  const ws = new WebSocket(url);
  state.ws = ws;

  updateRealtimeStatus('connecting');
  const started = performance.now();
  ws.onopen = () => {
    state.wsConnectedAt = Date.now();
    state.latency = Math.max(1, Math.round(performance.now() - started));
    updateRealtimeStatus('online');
    subscribeChannels();
    startLatencyProbe();
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (err) { return; }
    handleWsMessage(msg);
  };
  ws.onclose = () => {
    updateRealtimeStatus('offline');
    if (state.latencyTimer) clearInterval(state.latencyTimer);
    if (state.wsReconnect) clearTimeout(state.wsReconnect);
    state.wsReconnect = setTimeout(() => { if (state.accessToken) connectWs(); }, 2000);
  };
  ws.onerror = () => ws.close();
}

function subscribeChannels() {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const ids = state.channels.map((c) => c.id);
  const conversationIds = state.conversations.map((conversation) => conversation.id);
  if (ids.length || conversationIds.length) state.ws.send(JSON.stringify({ type: 'subscribe', channelIds: ids, conversationIds }));
}

function wsSend(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(obj));
}

function handleWsMessage(msg) {
  switch (msg.type) {
    case 'ready':
      state.socketId = msg.socketId;
      subscribeChannels();
      if (state.user && state.user.isAdmin) { wsSend({ type: 'support_agent_subscribe' }); state.agent.subscribed = true; }
      break;
    case 'client_pong':
      state.latency = Math.max(1, Date.now() - Number(msg.sentAt || Date.now()));
      updateRealtimeStatus('online');
      break;
    case 'support_agent_ready':
      break;
    case 'support_session_new':
    case 'support_message':
    case 'support_typing':
    case 'support_closed':
      handleAgentSupportEvent(msg);
      break;
    case 'direct_message':
      handleDirectMessage(msg);
      break;
    case 'conversation_typing':
      if (msg.conversationId === state.currentConversationId && msg.userId !== state.user.id) showConversationTyping(msg.displayName);
      break;
    case 'conversation_created':
    case 'conversation_members_changed':
      loadSocial().then(() => { if (state.socialMode) renderSocialSidebar(); });
      break;
    case 'friend_request':
    case 'friend_accepted':
    case 'friend_removed':
      loadFriends().then(() => { if (state.socialMode && !state.currentConversationId) renderSocialHome(); });
      showToast('Friends', msg.type === 'friend_request' ? `${msg.from.displayName} sent you a friend request` : 'Your friend list changed', 'success');
      break;
    case 'profile_updated':
      refreshProfileInState(msg.profile);
      break;
    case 'message':
      if (msg.channelId === state.currentChannelId) {
        appendMessage(msg.message);
        if (msg.message.author.id !== state.user.id) showToast(msg.message.author.displayName, msg.message.content, 'message');
      } else if (msg.message.author.id !== state.user.id) {
        state.unreadChannels.set(msg.channelId, (state.unreadChannels.get(msg.channelId) || 0) + 1);
        if (!state.socialMode) renderChannels();
        const channel = state.channels.find((c) => c.id === msg.channelId);
        showToast(channel ? `#${channel.name}` : 'New message', `${msg.message.author.displayName}: ${msg.message.content}`, 'message');
      }
      break;
    case 'message_edit':
      updateMessageInPlace(msg.message);
      break;
    case 'message_delete':
      removeMessageEl(msg.messageId);
      break;
    case 'channel_created':
      if (msg.guildId === state.currentGuildId) loadChannels(state.currentGuildId);
      showToast('Space created', `#${msg.channel ? msg.channel.name : 'New channel'} is ready`, 'success');
      break;
    case 'guild_updated': {
      const index = state.guilds.findIndex((guild) => guild.id === msg.guildId);
      if (index !== -1) state.guilds[index] = { ...state.guilds[index], ...msg.guild };
      renderGuilds();
      if (msg.guildId === state.currentGuildId) {
        const current = state.guilds[index];
        $('guildName').querySelector('span').textContent = current ? current.name : 'Server';
      }
      break;
    }
    case 'roles_updated':
      if (msg.guildId === state.currentGuildId) loadMembers(state.currentGuildId);
      break;
    case 'moderation_warning':
      showToast('Server warning', msg.warning.reason, 'warning');
      break;
    case 'typing':
      if (msg.channelId === state.currentChannelId && msg.userId !== state.user.id) showTyping(msg.displayName);
      break;
    case 'presence':
      handlePresence(msg);
      break;
    case 'voice_peers':
      onVoicePeers(msg);
      break;
    case 'voice_peer_joined':
      onVoicePeerJoined(msg);
      break;
    case 'voice_peer_left':
      onVoicePeerLeft(msg);
      break;
    case 'voice_offer':
    case 'voice_answer':
      onVoiceDescription(msg);
      break;
    case 'voice_ice':
      onVoiceIce(msg);
      break;
    default:
      break;
  }
}

function updateMessageInPlace(m) {
  const el = document.querySelector(`.message[data-id="${m.id}"] .content`);
  if (el) {
    el.textContent = m.content;
    const meta = el.parentElement.querySelector('.meta');
    if (meta && !meta.querySelector('.edited')) {
      const span = document.createElement('span');
      span.className = 'edited';
      span.textContent = '(edited)';
      meta.insertBefore(span, meta.querySelector('.msg-actions'));
    }
  }
}

function removeMessageEl(id) {
  const el = document.querySelector(`.message[data-id="${id}"]`);
  if (el) el.remove();
}

function showTyping(name) {
  state.typingUsers.set(name, Date.now() + 3200);
  renderTypingUsers();
  clearTimeout(state.typingTimers[name]);
  state.typingTimers[name] = setTimeout(() => {
    state.typingUsers.delete(name);
    renderTypingUsers();
  }, 3200);
}

function renderTypingUsers() {
  const names = Array.from(state.typingUsers.keys());
  const el = $('typingIndicator');
  if (!names.length) { el.innerHTML = ''; return; }
  const label = names.length === 1 ? `<strong>${escapeHtml(names[0])}</strong> is typing` : names.length === 2 ? `<strong>${escapeHtml(names[0])}</strong> and <strong>${escapeHtml(names[1])}</strong> are typing` : `<strong>${names.length} people</strong> are typing`;
  el.innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span>${label}`;
}

function updateRealtimeStatus(mode) {
  const el = $('realtimeStatus');
  if (!el) return;
  el.className = `realtime-status ${mode}`;
  el.querySelector('strong').textContent = mode === 'online' ? 'Live' : mode === 'connecting' ? 'Connecting' : 'Reconnecting';
  $('latencyText').textContent = mode === 'online' && state.latency !== null ? `${state.latency} ms` : '—';
}

function startLatencyProbe() {
  if (state.latencyTimer) clearInterval(state.latencyTimer);
  state.latencyTimer = setInterval(() => wsSend({ type: 'client_ping', sentAt: Date.now() }), 10000);
}

function showToast(title, body, kind = 'info') {
  const stack = $('toastStack');
  if (!stack) return;
  const toast = document.createElement('button');
  toast.className = `live-toast ${kind}`;
  toast.innerHTML = `<span class="toast-icon">${kind === 'success' ? '✓' : kind === 'message' ? '↗' : '•'}</span><span><strong>${escapeHtml(title)}</strong><small>${escapeHtml(String(body || '').slice(0, 120))}</small></span>`;
  stack.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  const remove = () => { toast.classList.remove('show'); setTimeout(() => toast.remove(), 220); };
  toast.addEventListener('click', remove);
  setTimeout(remove, 4200);
}

const RTC_CONFIG = { iceServers: [] };

function selectedDeviceConstraint(id) {
  return id ? { deviceId: { exact: id } } : true;
}

async function loadMediaDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
  state.voice.devices = await navigator.mediaDevices.enumerateDevices();
  return state.voice.devices;
}

async function setAudioOutput(video) {
  if (!video || !state.voice.audioOutputId || typeof video.setSinkId !== 'function') return;
  try { await video.setSinkId(state.voice.audioOutputId); } catch (err) { showToast('Speaker unavailable', 'The selected output device could not be used.'); }
}

async function replacePeerTrack(kind, track) {
  for (const [, pc] of state.voice.peers) {
    const sender = pc.getSenders().find((item) => item.track && item.track.kind === kind) || pc.getSenders().find((item) => !item.track && item._mediaKind === kind);
    if (sender) {
      sender._mediaKind = kind;
      await sender.replaceTrack(track);
    } else if (track) {
      const added = pc.addTrack(track, state.voice.localStream);
      added._mediaKind = kind;
    }
  }
}

async function switchAudioInput(deviceId) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: selectedDeviceConstraint(deviceId), video: false });
  const next = stream.getAudioTracks()[0];
  const old = state.voice.localStream && state.voice.localStream.getAudioTracks()[0];
  if (state.voice.localStream) {
    if (old) state.voice.localStream.removeTrack(old);
    state.voice.localStream.addTrack(next);
    await replacePeerTrack('audio', next);
    next.enabled = !state.voice.muted;
  }
  if (old) old.stop();
  state.voice.audioInputId = deviceId;
  localStorage.setItem('media_audio_input', deviceId);
}

async function switchVideoInput(deviceId) {
  state.voice.videoInputId = deviceId;
  localStorage.setItem('media_video_input', deviceId);
  if (!state.voice.video || !state.voice.localStream) return;
  const stream = await navigator.mediaDevices.getUserMedia({ video: selectedDeviceConstraint(deviceId), audio: false });
  const next = stream.getVideoTracks()[0];
  const old = state.voice.localStream.getVideoTracks()[0];
  if (old) state.voice.localStream.removeTrack(old);
  state.voice.localStream.addTrack(next);
  await replacePeerTrack('video', next);
  if (old) old.stop();
  const selfVideo = document.querySelector('#tile-self video');
  if (selfVideo) selfVideo.srcObject = state.voice.localStream;
}

async function joinVoice(channel) {
  if (state.voice.channelId === channel.id) return;
  if (state.voice.channelId) leaveVoice();
  try {
    state.voice.localStream = await navigator.mediaDevices.getUserMedia({ audio: selectedDeviceConstraint(state.voice.audioInputId), video: false });
    await loadMediaDevices();
  } catch (err) {
    alert('Microphone access is required for voice channels.');
    return;
  }
  state.voice.channelId = channel.id;
  state.voice.muted = false;
  state.voice.video = false;
  $('voicePanel').classList.remove('hidden');
  $('voiceStatus').textContent = 'Voice: ' + channel.name;
  $('videoGrid').classList.remove('hidden');
  renderVoiceTiles();
  wsSend({ type: 'voice_join', channelId: channel.id });
}

function leaveVoice() {
  wsSend({ type: 'voice_leave' });
  for (const [, pc] of state.voice.peers) pc.close();
  state.voice.peers.clear();
  state.voice.peerInfo.clear();
  if (state.voice.localStream) {
    state.voice.localStream.getTracks().forEach((t) => t.stop());
    state.voice.localStream = null;
  }
  state.voice.channelId = null;
  $('voicePanel').classList.add('hidden');
  $('videoGrid').classList.add('hidden');
  $('videoGrid').innerHTML = '';
}

function createPeer(peerId, info) {
  if (state.voice.peers.has(peerId)) return state.voice.peers.get(peerId);
  const pc = new RTCPeerConnection(RTC_CONFIG);
  pc._polite = state.socketId > peerId;
  pc._makingOffer = false;
  pc._ignoreOffer = false;
  if (info) state.voice.peerInfo.set(peerId, info);

  for (const track of state.voice.localStream.getTracks()) {
    const sender = pc.addTrack(track, state.voice.localStream);
    sender._mediaKind = track.kind;
  }

  pc.ontrack = (ev) => {
    let tile = document.getElementById('tile-' + peerId);
    const stream = ev.streams[0] || new MediaStream([ev.track]);
    pc._remoteStream = stream;
    if (tile) {
      const video = tile.querySelector('video');
      if (video) video.srcObject = stream;
    }
    renderVoiceTiles();
    setTimeout(() => {
      const v = document.querySelector(`#tile-${peerId} video`);
      if (v) { v.srcObject = stream; setAudioOutput(v); }
    }, 0);
  };

  pc.onicecandidate = (ev) => {
    if (ev.candidate) wsSend({ type: 'voice_ice', targetId: peerId, payload: ev.candidate });
  };

  pc.onnegotiationneeded = async () => {
    try {
      pc._makingOffer = true;
      await pc.setLocalDescription();
      wsSend({ type: pc.localDescription.type === 'offer' ? 'voice_offer' : 'voice_answer', targetId: peerId, payload: pc.localDescription });
    } catch (err) {
      /* ignore */
    } finally {
      pc._makingOffer = false;
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      onVoicePeerLeft({ peerId });
    }
  };

  state.voice.peers.set(peerId, pc);
  return pc;
}

function onVoicePeers(msg) {
  state.socketId = msg.selfId;
  for (const peer of msg.peers) {
    state.voice.peerInfo.set(peer.peerId, peer);
    createPeer(peer.peerId, peer);
  }
  renderVoiceTiles();
}

function onVoicePeerJoined(msg) {
  state.voice.peerInfo.set(msg.peerId, msg);
  createPeer(msg.peerId, msg);
  renderVoiceTiles();
}

function onVoicePeerLeft(msg) {
  const pc = state.voice.peers.get(msg.peerId);
  if (pc) pc.close();
  state.voice.peers.delete(msg.peerId);
  state.voice.peerInfo.delete(msg.peerId);
  const tile = document.getElementById('tile-' + msg.peerId);
  if (tile) tile.remove();
  renderVoiceTiles();
}

async function onVoiceDescription(msg) {
  const info = state.voice.peerInfo.get(msg.fromId) || { peerId: msg.fromId };
  const pc = createPeer(msg.fromId, info);
  const desc = msg.payload;
  const offerCollision = desc.type === 'offer' && (pc._makingOffer || pc.signalingState !== 'stable');
  pc._ignoreOffer = !pc._polite && offerCollision;
  if (pc._ignoreOffer) return;
  await pc.setRemoteDescription(desc);
  if (desc.type === 'offer') {
    await pc.setLocalDescription();
    wsSend({ type: 'voice_answer', targetId: msg.fromId, payload: pc.localDescription });
  }
}

async function onVoiceIce(msg) {
  const pc = state.voice.peers.get(msg.fromId);
  if (!pc) return;
  try { await pc.addIceCandidate(msg.payload); } catch (err) { if (!pc._ignoreOffer) { /* ignore */ } }
}

function renderVoiceTiles() {
  const grid = $('videoGrid');
  const wanted = new Set(['self', ...state.voice.peers.keys()]);
  grid.querySelectorAll('.video-tile').forEach((t) => {
    const key = t.dataset.key;
    if (!wanted.has(key)) t.remove();
  });

  if (!document.getElementById('tile-self')) {
    grid.appendChild(voiceTile('self', state.user.displayName, state.user.avatarColor, state.voice.localStream, true));
  }
  for (const [peerId] of state.voice.peers) {
    if (!document.getElementById('tile-' + peerId)) {
      const info = state.voice.peerInfo.get(peerId) || {};
      const pc = state.voice.peers.get(peerId);
      grid.appendChild(voiceTile(peerId, info.displayName || 'User', info.avatarColor || '#5865f2', pc && pc._remoteStream, false));
    }
  }
}

function voiceTile(key, name, color, stream, isSelf) {
  const tile = document.createElement('div');
  tile.className = 'video-tile';
  tile.id = 'tile-' + key;
  tile.dataset.key = key;
  tile.innerHTML = `
    <div class="tile-avatar"><div style="background:${color}">${initials(name)}</div></div>
    <video autoplay playsinline ${isSelf ? 'muted' : ''}></video>
    <span class="tile-name">${escapeHtml(name)}${isSelf ? ' (you)' : ''}</span>`;
  const video = tile.querySelector('video');
  if (stream) video.srcObject = stream;
  if (!isSelf) setAudioOutput(video);
  return tile;
}

function toggleMute() {
  if (!state.voice.localStream) return;
  state.voice.muted = !state.voice.muted;
  state.voice.localStream.getAudioTracks().forEach((t) => { t.enabled = !state.voice.muted; });
  const btn = $('muteBtn');
  btn.textContent = state.voice.muted ? 'Unmute' : 'Mute';
  btn.classList.toggle('active', state.voice.muted);
}

async function toggleVideo() {
  if (!state.voice.channelId) return;
  const enable = !state.voice.video;
  const btn = $('videoBtn');
  if (enable) {
    try {
      const cam = await navigator.mediaDevices.getUserMedia({ video: selectedDeviceConstraint(state.voice.videoInputId), audio: false });
      const track = cam.getVideoTracks()[0];
      state.voice.localStream.getVideoTracks().forEach((old) => { state.voice.localStream.removeTrack(old); old.stop(); });
      state.voice.localStream.addTrack(track);
      await replacePeerTrack('video', track);
      state.voice.video = true;
      btn.classList.add('active');
      const selfVideo = document.querySelector('#tile-self video');
      if (selfVideo) selfVideo.srcObject = state.voice.localStream;
    } catch (err) {
      state.voice.video = false;
      btn.classList.remove('active');
      alert('Camera access denied.');
    }
  } else {
    state.voice.video = false;
    btn.classList.remove('active');
    const tracks = state.voice.localStream.getVideoTracks();
    tracks.forEach((t) => { t.stop(); state.voice.localStream.removeTrack(t); });
    await replacePeerTrack('video', null);
    const selfVideo = document.querySelector('#tile-self video');
    if (selfVideo) selfVideo.srcObject = state.voice.localStream;
  }
}

function openModal(html) {
  const root = $('modalRoot');
  root.innerHTML = `<div class="modal-backdrop">${html}</div>`;
  root.querySelector('.modal-backdrop').addEventListener('click', (e) => {
    if (e.target.classList.contains('modal-backdrop')) closeModal();
  });
  return root.querySelector('.modal');
}
function closeModal() {
  if (state.voice.previewStream) {
    state.voice.previewStream.getTracks().forEach((track) => track.stop());
    state.voice.previewStream = null;
  }
  $('modalRoot').innerHTML = '';
}

function openAddGuild() {
  const modal = openModal(`
    <div class="modal">
      <div class="tabs">
        <button class="active" data-tab="create">Create</button>
        <button data-tab="join">Join</button>
      </div>
      <div id="tab-create">
        <h2>Create a Server</h2>
        <label>Server Name</label>
        <input id="newGuildName" placeholder="My Server" maxlength="64" />
        <div class="modal-error hidden" id="guildErr"></div>
        <div class="modal-actions">
          <button class="btn-ghost" data-close>Cancel</button>
          <button class="btn-primary" id="createGuildBtn">Create</button>
        </div>
      </div>
      <div id="tab-join" class="hidden">
        <h2>Join a Server</h2>
        <label>Invite Code</label>
        <input id="inviteCode" placeholder="Enter invite code" />
        <div class="modal-error hidden" id="joinErr"></div>
        <div class="modal-actions">
          <button class="btn-ghost" data-close>Cancel</button>
          <button class="btn-primary" id="joinGuildBtn">Join</button>
        </div>
      </div>
    </div>`);
  modal.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeModal));
  modal.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
    modal.querySelectorAll('.tabs button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    modal.querySelector('#tab-create').classList.toggle('hidden', b.dataset.tab !== 'create');
    modal.querySelector('#tab-join').classList.toggle('hidden', b.dataset.tab !== 'join');
  }));
  modal.querySelector('#createGuildBtn').addEventListener('click', async () => {
    const name = modal.querySelector('#newGuildName').value.trim();
    const res = await api('/guilds', { method: 'POST', body: { name } });
    const data = await res.json();
    if (!res.ok) { const e = modal.querySelector('#guildErr'); e.textContent = data.error; e.classList.remove('hidden'); return; }
    closeModal();
    await loadGuilds();
    selectGuild(data.guild.id);
  });
  modal.querySelector('#joinGuildBtn').addEventListener('click', async () => {
    const inviteCode = modal.querySelector('#inviteCode').value.trim();
    const res = await api('/guilds/join', { method: 'POST', body: { inviteCode } });
    const data = await res.json();
    if (!res.ok) { const e = modal.querySelector('#joinErr'); e.textContent = data.error; e.classList.remove('hidden'); return; }
    closeModal();
    await loadGuilds();
    selectGuild(data.guild.id);
  });
}

function openCreateChannel(type) {
  const modal = openModal(`
    <div class="modal">
      <h2>Create ${type === 'voice' ? 'Voice' : 'Text'} Channel</h2>
      <label>Channel Name</label>
      <input id="chName" placeholder="new-channel" />
      <div class="modal-error hidden" id="chErr"></div>
      <div class="modal-actions">
        <button class="btn-ghost" data-close>Cancel</button>
        <button class="btn-primary" id="createChBtn">Create</button>
      </div>
    </div>`);
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  modal.querySelector('#createChBtn').addEventListener('click', async () => {
    const name = modal.querySelector('#chName').value.trim();
    const res = await api(`/guilds/${state.currentGuildId}/channels`, { method: 'POST', body: { name, type } });
    const data = await res.json();
    if (!res.ok) { const e = modal.querySelector('#chErr'); e.textContent = data.error; e.classList.remove('hidden'); return; }
    closeModal();
    await loadChannels(state.currentGuildId);
  });
}

function svgBars(data, from, to) {
  const W = 340, H = 150, pad = 22;
  const max = Math.max(1, ...data.map((d) => d.value));
  const bw = (W - pad * 2) / data.length;
  const bars = data.map((d, i) => {
    const h = (d.value / max) * (H - pad * 2);
    const x = pad + i * bw;
    const y = H - pad - h;
    return `<rect x="${x + 2}" y="${y}" width="${bw - 4}" height="${h}" rx="3" fill="url(#g1)"><title>${d.label}: ${d.value}</title></rect>`;
  }).join('');
  const labels = data.map((d, i) => (i % 2 === 0 ? `<text x="${pad + i * bw + bw / 2}" y="${H - 6}" font-size="8" fill="#6b7089" text-anchor="middle">${d.label}</text>` : '')).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}"><defs><linearGradient id="g1" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs>${bars}${labels}</svg>`;
}

function svgGrouped(data) {
  const W = 340, H = 150, pad = 22;
  const max = Math.max(1, ...data.map((d) => Math.max(d.success, d.failed)));
  const gw = (W - pad * 2) / data.length;
  const bar = (x, v, cls) => {
    const h = (v / max) * (H - pad * 2);
    return `<rect x="${x}" y="${H - pad - h}" width="${gw / 2 - 2}" height="${h}" rx="2" fill="${cls}"/>`;
  };
  const bars = data.map((d, i) => {
    const x = pad + i * gw;
    return bar(x + 1, d.success, '#34d399') + bar(x + gw / 2, d.failed, '#f43f5e');
  }).join('');
  const labels = data.map((d, i) => (i % 2 === 0 ? `<text x="${pad + i * gw + gw / 2}" y="${H - 6}" font-size="8" fill="#6b7089" text-anchor="middle">${d.label}</text>` : '')).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}">${bars}${labels}</svg>`;
}

async function adminSecretAction(pathName, body) {
  const secret = document.getElementById('adminSecret') ? document.getElementById('adminSecret').value.trim() : '';
  if (!secret) { alert('Enter the admin secret key first.'); return null; }
  const res = await fetch('/api' + pathName, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + state.accessToken,
      'X-CSRF-Token': getCookie('csrf_token') || '',
      'X-Admin-Secret': secret
    },
    credentials: 'same-origin',
    body: JSON.stringify(body)
  });
  if (!res.ok) { const d = await res.json().catch(() => ({})); alert(d.error || 'Action failed.'); return null; }
  return res.json();
}

async function openAdmin() {
  const statsRes = await api('/admin/stats');
  if (!statsRes.ok) return alert('Admin access required.');

  const [analytics, security, realtime] = await Promise.all([
    api('/admin/analytics').then((r) => r.json()),
    api('/admin/security').then((r) => r.json()),
    api('/admin/realtime').then((r) => r.json())
  ]);
  const t = analytics.totals;
  const rt = realtime.realtime || {};
  const m = security.metrics;

  const modal = openModal(`
    <div class="modal dash">
      <div class="dash-head">
        <div class="badge">🛡</div>
        <div>
          <h2>Admin Control Center</h2>
          <div class="sub">Security, analytics & live support</div>
        </div>
        <div class="dash-secret">
          <input id="adminSecret" type="password" placeholder="Admin secret key" />
          <button class="btn-ghost" data-close style="padding:11px 16px">Close</button>
        </div>
      </div>
      <div class="tabs">
        <button class="active" data-tab="overview">Overview</button>
        <button data-tab="security">Security</button>
        <button data-tab="users">Users</button>
        <button data-tab="support">Support <span id="supTabBadge"></span></button>
        <button data-tab="audit">Audit</button>
      </div>
      <div id="pane-overview" class="dash-pane">
        <div class="stat-grid">
          <div class="stat-box good"><div class="num">${rt.online || 0}</div><div class="lbl">Online now</div></div>
          <div class="stat-box"><div class="num">${t.users}</div><div class="lbl">Users</div></div>
          <div class="stat-box"><div class="num">${t.messages}</div><div class="lbl">Messages</div></div>
          <div class="stat-box"><div class="num">${t.guilds}</div><div class="lbl">Servers</div></div>
          <div class="stat-box"><div class="num">${t.newUsers7d}</div><div class="lbl">New / 7d</div></div>
          <div class="stat-box ${t.supportOpen ? 'alert' : ''}"><div class="num">${t.supportOpen}</div><div class="lbl">Open tickets</div></div>
        </div>
        <div class="dash-grid">
          <div class="card"><h3><span class="dot"></span>New Users (14 days)</h3>${svgBars(analytics.usersByDay, '#8b5cf6', '#6366f1')}</div>
          <div class="card"><h3><span class="dot"></span>Messages (14 days)</h3>${svgBars(analytics.messagesByDay, '#22d3ee', '#6366f1')}</div>
          <div class="card full"><h3><span class="dot"></span>Most Active Servers</h3>
            <table class="admin-table"><tbody>${(analytics.topGuilds.length ? analytics.topGuilds : [{ name: 'No data', messages: 0 }]).map((g) => `<tr><td>${escapeHtml(g.name)}</td><td style="text-align:right;color:var(--text-muted)">${g.messages} messages</td></tr>`).join('')}</tbody></table>
          </div>
        </div>
      </div>
      <div id="pane-security" class="dash-pane hidden">
        <div class="stat-grid">
          <div class="stat-box ${m.failedLogins24h ? 'alert' : 'good'}"><div class="num">${m.failedLogins24h}</div><div class="lbl">Failed logins / 24h</div></div>
          <div class="stat-box good"><div class="num">${m.successfulLogins24h}</div><div class="lbl">Logins / 24h</div></div>
          <div class="stat-box ${m.lockedAccounts ? 'alert' : ''}"><div class="num">${m.lockedAccounts}</div><div class="lbl">Locked</div></div>
          <div class="stat-box"><div class="num">${m.activeSessions}</div><div class="lbl">Active sessions</div></div>
          <div class="stat-box ${m.reuseDetections ? 'alert' : ''}"><div class="num">${m.reuseDetections}</div><div class="lbl">Token reuse blocks</div></div>
          <div class="stat-box"><div class="num">${m.nonceRecords}</div><div class="lbl">Nonces tracked</div></div>
        </div>
        <div class="dash-grid">
          <div class="card full"><h3><span class="dot"></span>Login Activity (14 days)</h3>${svgGrouped(security.loginsByDay)}
            <div class="legend"><span><i style="background:#34d399"></i>Successful</span><span><i style="background:#f43f5e"></i>Failed</span></div>
          </div>
          <div class="card"><h3><span class="dot"></span>Suspicious IPs (7d)</h3>
            <table class="admin-table"><tbody>${(security.suspiciousIps.length ? security.suspiciousIps : [{ ip: 'None', attempts: 0 }]).map((s) => `<tr><td style="font-family:monospace">${escapeHtml(s.ip)}</td><td style="text-align:right"><span class="pill ${s.attempts > 3 ? 'off' : 'warn'}">${s.attempts} fails</span></td></tr>`).join('')}</tbody></table>
          </div>
          <div class="card"><h3><span class="dot"></span>Security Events</h3>
            <div class="event-feed">${(security.securityEvents.length ? security.securityEvents : []).map((e) => `<div class="event-row"><span class="ev-tag pill ${/fail|reuse/.test(e.action) ? 'off' : 'warn'}">${escapeHtml(e.action)}</span><span>${escapeHtml(e.username || '—')}</span><span class="ev-time">${formatTime(e.created_at)}</span></div>`).join('') || '<div class="support-empty">No security events</div>'}</div>
          </div>
        </div>
        <div class="maint-row">
          <div><div class="maint-title">Maintenance Mode</div><div class="maint-sub" id="maintState">Checking…</div></div>
          <button id="maintToggle" class="btn-toggle">Toggle</button>
        </div>
      </div>
      <div id="pane-users" class="dash-pane hidden"></div>
      <div id="pane-support" class="dash-pane hidden"></div>
      <div id="pane-audit" class="dash-pane hidden"></div>
    </div>`);

  modal.querySelector('[data-close]').addEventListener('click', closeModal);

  const maintState = modal.querySelector('#maintState');
  const maintToggle = modal.querySelector('#maintToggle');
  async function refreshMaint() {
    const r = await api('/admin/maintenance');
    const mm = (await r.json()).maintenance;
    maintState.textContent = mm ? 'ON — visitors see the maintenance page' : 'OFF — app is live';
    maintState.classList.toggle('on', mm);
    maintToggle.textContent = mm ? 'Turn Off' : 'Turn On';
    maintToggle.dataset.next = mm ? '0' : '1';
  }
  refreshMaint();
  maintToggle.addEventListener('click', async () => {
    const r = await adminSecretAction('/admin/maintenance', { enabled: maintToggle.dataset.next === '1' });
    if (r) refreshMaint();
  });

  const usersRes = await api('/admin/users');
  const users = (await usersRes.json()).users;
  modal.querySelector('#pane-users').innerHTML = `<div class="card full"><h3><span class="dot"></span>User Management (${users.length})</h3>
    <table class="admin-table"><thead><tr><th>User</th><th>Role</th><th>Status</th><th>Joined</th><th></th></tr></thead><tbody>${
    users.map((u) => `<tr>
      <td><strong>${escapeHtml(u.displayName)}</strong><br><span style="color:var(--text-muted);font-size:11px">@${escapeHtml(u.username)}</span></td>
      <td>${u.isAdmin ? '<span class="pill on">Admin</span>' : '<span class="pill warn">Member</span>'}</td>
      <td>${u.disabled ? '<span class="pill off">Disabled</span>' : (u.locked ? '<span class="pill warn">Locked</span>' : '<span class="pill on">Active</span>')}</td>
      <td style="color:var(--text-muted);font-size:12px">${formatTime(u.createdAt)}</td>
      <td>
        <button data-uid="${u.id}" data-action="promote" data-val="${u.isAdmin ? 0 : 1}">${u.isAdmin ? 'Demote' : 'Promote'}</button>
        <button data-uid="${u.id}" data-action="disable" data-val="${u.disabled ? 0 : 1}">${u.disabled ? 'Enable' : 'Disable'}</button>
      </td></tr>`).join('')
  }</tbody></table></div>`;
  modal.querySelectorAll('#pane-users button[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const body = btn.dataset.action === 'promote' ? { isAdmin: !!Number(btn.dataset.val) } : { disabled: !!Number(btn.dataset.val) };
      const r = await adminSecretAction(`/admin/users/${btn.dataset.uid}/${btn.dataset.action}`, body);
      if (r) { closeModal(); openAdmin(); }
    });
  });

  const auditRes = await api('/admin/audit?limit=150');
  const auditRows = (await auditRes.json()).audit;
  modal.querySelector('#pane-audit').innerHTML = `<div class="card full"><h3><span class="dot"></span>Audit Log</h3>
    <div class="event-feed" style="max-height:440px"><table class="admin-table"><thead><tr><th>Time</th><th>User</th><th>Action</th><th>IP</th></tr></thead><tbody>${
    auditRows.map((a) => `<tr><td style="white-space:nowrap;font-size:12px">${formatTime(a.created_at)}</td><td>${escapeHtml(a.username || '—')}</td><td><span class="pill warn">${escapeHtml(a.action)}</span></td><td style="font-family:monospace;font-size:11px;color:var(--text-muted)">${escapeHtml(a.ip || '')}</td></tr>`).join('')
  }</tbody></table></div></div>`;

  renderAgentInbox();

  modal.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
    modal.querySelectorAll('.tabs button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    ['overview', 'security', 'users', 'support', 'audit'].forEach((p) => {
      modal.querySelector('#pane-' + p).classList.toggle('hidden', p !== b.dataset.tab);
    });
    if (b.dataset.tab === 'support') { state.agent.unread = 0; loadAgentSessions(); }
  }));
}

async function loadSocial() {
  await Promise.all([loadFriends(), loadConversations()]);
  subscribeChannels();
}

async function loadFriends() {
  const res = await api('/social/friends');
  if (!res.ok) return;
  const data = await res.json();
  state.friends = data.friends;
  state.friendRequests = { incoming: data.incoming, outgoing: data.outgoing };
}

async function loadConversations() {
  const res = await api('/social/conversations');
  if (!res.ok) return;
  const data = await res.json();
  state.conversations = data.conversations;
}

function openSocialHome() {
  state.socialMode = true;
  state.currentGuildId = null;
  state.currentChannelId = null;
  state.currentConversationId = null;
  $('guildName').textContent = 'Your circle';
  $('channelTitle').textContent = 'Home';
  $('channelSubtitle').textContent = 'Friends, requests, and private conversations';
  $('messageInput').disabled = true;
  $('sendBtn').disabled = true;
  $('composerShell').classList.add('hidden');
  renderGuilds();
  renderSocialSidebar();
  renderSocialHome();
}

function renderSocialSidebar() {
  const list = $('channelList');
  list.innerHTML = `
    <div class="social-actions">
      <button id="friendsHome" class="social-nav active"><span>◎</span><span>Friends</span>${state.friendRequests.incoming.length ? `<b>${state.friendRequests.incoming.length}</b>` : ''}</button>
      <button id="addFriendBtn" class="social-nav"><span>＋</span><span>Add friend</span></button>
      <button id="newGroupBtn" class="social-nav"><span>◇</span><span>New group</span></button>
    </div>
    <div class="category-label"><span>Messages</span><span>${state.conversations.length}</span></div>
    <div id="conversationList"></div>`;
  list.querySelector('#friendsHome').addEventListener('click', openSocialHome);
  list.querySelector('#addFriendBtn').addEventListener('click', openAddFriend);
  list.querySelector('#newGroupBtn').addEventListener('click', openCreateGroup);
  const conversations = list.querySelector('#conversationList');
  for (const conversation of state.conversations) {
    const row = document.createElement('button');
    row.className = 'conversation-row' + (conversation.id === state.currentConversationId ? ' active' : '');
    const online = conversation.type === 'dm' && conversation.members.some((member) => member.id !== state.user.id && state.onlineUsers.has(member.id));
    row.innerHTML = `<span class="conversation-avatar" style="background:${conversation.members[0] ? conversation.members[0].avatarColor : '#6366f1'}">${conversation.iconUrl ? `<img src="${conversation.iconUrl}" alt="" />` : escapeHtml(initials(conversation.name))}${online ? '<i></i>' : ''}</span><span class="conversation-copy"><strong>${escapeHtml(conversation.name || 'Conversation')}</strong><small>${conversation.lastMessage ? escapeHtml(conversation.lastMessage.content) : conversation.type === 'group' ? `${conversation.members.length} members` : 'Start chatting'}</small></span>${conversation.unread ? `<b class="channel-unread">${conversation.unread}</b>` : ''}`;
    row.addEventListener('click', () => selectConversation(conversation.id));
    conversations.appendChild(row);
  }
}

function renderSocialHome() {
  const box = $('messages');
  const online = state.friends.filter((friend) => state.onlineUsers.has(friend.id));
  box.innerHTML = `<div class="social-home">
    <section class="social-hero"><div><span class="eyebrow">PRIVATE & SELF-HOSTED</span><h2>Your people, one place.</h2><p>Message friends, build group chats, and control your profile without ads or paid feature gates.</p></div><button id="heroAddFriend">Add a friend</button></section>
    <div class="social-stats"><div><strong>${state.friends.length}</strong><span>Friends</span></div><div><strong>${online.length}</strong><span>Online now</span></div><div><strong>${state.conversations.length}</strong><span>Conversations</span></div><div><strong>${state.friendRequests.incoming.length}</strong><span>Requests</span></div></div>
    ${state.friendRequests.incoming.length ? `<section class="friend-section"><div class="section-title"><h3>Friend requests</h3><span>${state.friendRequests.incoming.length} waiting</span></div><div class="friend-grid" id="requestGrid"></div></section>` : ''}
    <section class="friend-section"><div class="section-title"><h3>Friends</h3><span>${online.length} online</span></div><div class="friend-grid" id="friendGrid"></div></section>
  </div>`;
  box.querySelector('#heroAddFriend').addEventListener('click', openAddFriend);
  const friendGrid = box.querySelector('#friendGrid');
  if (!state.friends.length) friendGrid.innerHTML = '<div class="social-empty">Your friend list is ready. Search by username to add someone.</div>';
  for (const friend of state.friends) friendGrid.appendChild(friendCard(friend, false));
  const requestGrid = box.querySelector('#requestGrid');
  if (requestGrid) for (const request of state.friendRequests.incoming) requestGrid.appendChild(friendCard(request, true));
}

function friendCard(user, request) {
  const card = document.createElement('article');
  card.className = 'friend-card';
  const online = state.onlineUsers.has(user.id);
  card.innerHTML = `<button class="profile-avatar" style="background:${user.avatarColor}">${avatarContent(user)}<i class="${online ? 'online' : ''}"></i></button><div class="friend-copy"><strong>${escapeHtml(user.displayName)}</strong><span>@${escapeHtml(user.username)}</span><small>${escapeHtml(user.statusText || (online ? 'Online now' : 'Offline'))}</small></div><div class="friend-actions">${request ? '<button data-action="accept">Accept</button>' : '<button data-action="message">Message</button>'}<button data-action="profile">Profile</button></div>`;
  card.querySelector('[data-action="profile"]').addEventListener('click', () => openProfile(user.id));
  const primary = card.querySelector(request ? '[data-action="accept"]' : '[data-action="message"]');
  primary.addEventListener('click', async () => {
    if (request) {
      const res = await api(`/social/friends/${user.id}/accept`, { method: 'POST' });
      if (res.ok) { await loadSocial(); renderSocialSidebar(); renderSocialHome(); }
    } else startDirectConversation(user.id);
  });
  return card;
}

async function startDirectConversation(userId) {
  const res = await api(`/social/conversations/direct/${userId}`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok) return showToast('Could not start message', data.error || 'Try again');
  await loadConversations();
  subscribeChannels();
  selectConversation(data.conversation.id);
}

async function selectConversation(id) {
  state.socialMode = true;
  state.currentChannelId = null;
  state.currentConversationId = id;
  const conversation = state.conversations.find((item) => item.id === id);
  if (!conversation) return;
  conversation.unread = 0;
  $('channelTitle').textContent = conversation.name || 'Conversation';
  $('channelSubtitle').textContent = conversation.type === 'group' ? `${conversation.members.length} members · private group` : 'Private direct message';
  $('messageInput').disabled = false;
  $('messageInput').placeholder = `Message ${conversation.name || 'conversation'}…`;
  $('sendBtn').disabled = false;
  $('composerShell').classList.remove('hidden');
  renderSocialSidebar();
  const res = await api(`/social/conversations/${id}/messages`);
  const data = res.ok ? await res.json() : { messages: [] };
  const box = $('messages');
  box.innerHTML = '';
  const intro = document.createElement('div');
  intro.className = 'conversation-intro';
  intro.innerHTML = `<span class="conversation-avatar large">${conversation.iconUrl ? `<img src="${conversation.iconUrl}" alt="" />` : escapeHtml(initials(conversation.name))}</span><h2>${escapeHtml(conversation.name || 'Conversation')}</h2><p>${conversation.type === 'group' ? `This is the beginning of your private group with ${conversation.members.length} members.` : 'This is the beginning of your private conversation.'}</p>${conversation.type === 'group' ? '<button id="groupInfoBtn">View members</button>' : `<button id="dmProfileBtn">View profile</button>`}`;
  box.appendChild(intro);
  if (conversation.type === 'group') intro.querySelector('#groupInfoBtn').addEventListener('click', () => openGroupInfo(conversation));
  else intro.querySelector('#dmProfileBtn').addEventListener('click', () => openProfile(conversation.members.find((member) => member.id !== state.user.id).id));
  for (const message of data.messages) appendDirectMessage(message);
  box.scrollTop = box.scrollHeight;
  api(`/social/conversations/${id}/read`, { method: 'POST' });
}

function appendDirectMessage(message) {
  if (message.conversationId !== state.currentConversationId) return;
  const box = $('messages');
  const el = document.createElement('div');
  el.className = 'message direct-message';
  el.dataset.id = `dm-${message.id}`;
  el.innerHTML = `<button class="avatar" style="background:${message.author.avatarColor}">${avatarContent(message.author)}</button><div class="body"><div class="meta"><button class="author">${escapeHtml(message.author.displayName)}</button><span class="time">${formatTime(message.createdAt)}</span></div><div class="content">${escapeHtml(message.content)}</div></div>`;
  el.querySelector('.avatar').addEventListener('click', () => openProfile(message.author.id));
  el.querySelector('.author').addEventListener('click', () => openProfile(message.author.id));
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
}

function handleDirectMessage(msg) {
  const conversation = state.conversations.find((item) => item.id === msg.conversationId);
  if (conversation) {
    conversation.lastMessage = msg.message;
    conversation.updatedAt = msg.message.createdAt;
    state.conversations = [conversation, ...state.conversations.filter((item) => item.id !== conversation.id)];
  }
  if (state.currentConversationId === msg.conversationId) {
    appendDirectMessage(msg.message);
    api(`/social/conversations/${msg.conversationId}/read`, { method: 'POST' });
  } else if (msg.message.author.id !== state.user.id) {
    if (conversation) conversation.unread = (conversation.unread || 0) + 1;
    showToast(conversation ? conversation.name : 'New private message', `${msg.message.author.displayName}: ${msg.message.content}`, 'message');
  }
  if (state.socialMode) renderSocialSidebar();
}

function showConversationTyping(name) {
  const key = `dm:${name}`;
  state.conversationTyping.set(key, Date.now());
  $('typingIndicator').innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span><strong>${escapeHtml(name)}</strong> is typing`;
  clearTimeout(state.typingTimers[key]);
  state.typingTimers[key] = setTimeout(() => { state.conversationTyping.delete(key); $('typingIndicator').innerHTML = ''; }, 3000);
}

function refreshProfileInState(profile) {
  if (state.user && state.user.id === profile.id) { state.user = { ...state.user, ...profile }; renderSelf(); }
  state.friends = state.friends.map((friend) => friend.id === profile.id ? { ...friend, ...profile } : friend);
  state.members = state.members.map((member) => member.id === profile.id ? { ...member, ...profile } : member);
  for (const conversation of state.conversations) conversation.members = conversation.members.map((member) => member.id === profile.id ? { ...member, ...profile } : member);
  if (state.socialMode) { renderSocialSidebar(); if (!state.currentConversationId) renderSocialHome(); }
  else renderMembers();
}

function openAddFriend() {
  const modal = openModal(`<div class="modal social-modal"><h2>Add a friend</h2><p class="modal-lead">Search by exact username or display name. Friend requests and messaging are free.</p><div class="social-search"><input id="friendSearch" placeholder="Search people…" autocomplete="off" /><button id="friendSearchBtn">Search</button></div><div id="friendSearchResults" class="search-results"></div><div class="modal-actions"><button class="btn-ghost" data-close>Close</button></div></div>`);
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  const run = async () => {
    const query = modal.querySelector('#friendSearch').value.trim();
    if (query.length < 2) return;
    const res = await api(`/social/users/search?q=${encodeURIComponent(query)}`);
    const data = await res.json();
    const results = modal.querySelector('#friendSearchResults');
    results.innerHTML = data.users.length ? '' : '<div class="social-empty">No people found.</div>';
    for (const user of data.users) {
      const row = document.createElement('div');
      row.className = 'search-person';
      row.innerHTML = `<span class="conversation-avatar" style="background:${user.avatarColor}">${avatarContent(user)}</span><span><strong>${escapeHtml(user.displayName)}</strong><small>@${escapeHtml(user.username)}</small></span><button>${user.relation === 'accepted' ? 'Friends' : user.relation === 'pending' ? 'Pending' : 'Add friend'}</button>`;
      const button = row.querySelector('button');
      button.disabled = user.relation !== 'none';
      button.addEventListener('click', async () => {
        const request = await api('/social/friends/request', { method: 'POST', body: { username: user.username } });
        const result = await request.json();
        if (request.ok) { button.textContent = 'Sent'; button.disabled = true; await loadFriends(); renderSocialSidebar(); }
        else showToast('Friend request', result.error || 'Could not send request');
      });
      results.appendChild(row);
    }
  };
  modal.querySelector('#friendSearchBtn').addEventListener('click', run);
  modal.querySelector('#friendSearch').addEventListener('keydown', (event) => { if (event.key === 'Enter') run(); });
  setTimeout(() => modal.querySelector('#friendSearch').focus(), 30);
}

function openCreateGroup() {
  const modal = openModal(`<div class="modal social-modal"><h2>Create a group chat</h2><p class="modal-lead">Bring up to 19 friends together in a private realtime conversation.</p><label>Group name</label><input id="groupName" maxlength="64" placeholder="Weekend crew" /><label>Choose friends</label><div class="group-picker" id="groupPicker"></div><div class="modal-error hidden" id="groupError"></div><div class="modal-actions"><button class="btn-ghost" data-close>Cancel</button><button class="btn-primary" id="createGroup">Create group</button></div></div>`);
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  const picker = modal.querySelector('#groupPicker');
  if (!state.friends.length) picker.innerHTML = '<div class="social-empty">Add a friend before creating a group.</div>';
  for (const friend of state.friends) {
    const label = document.createElement('label');
    label.className = 'group-choice';
    label.innerHTML = `<input type="checkbox" value="${friend.id}" /><span class="conversation-avatar" style="background:${friend.avatarColor}">${avatarContent(friend)}</span><span><strong>${escapeHtml(friend.displayName)}</strong><small>@${escapeHtml(friend.username)}</small></span>`;
    picker.appendChild(label);
  }
  modal.querySelector('#createGroup').addEventListener('click', async () => {
    const memberIds = Array.from(picker.querySelectorAll('input:checked')).map((input) => Number(input.value));
    const res = await api('/social/conversations/group', { method: 'POST', body: { name: modal.querySelector('#groupName').value, memberIds } });
    const data = await res.json();
    if (!res.ok) { const error = modal.querySelector('#groupError'); error.textContent = data.error; error.classList.remove('hidden'); return; }
    closeModal(); await loadConversations(); subscribeChannels(); selectConversation(data.conversation.id);
  });
}

async function openProfile(userId) {
  const res = await api(`/social/profiles/${userId}`);
  if (!res.ok) return;
  const { profile, relation } = await res.json();
  const online = state.onlineUsers.has(profile.id);
  const modal = openModal(`<div class="modal profile-modal"><div class="profile-cover"></div><div class="profile-main"><div class="profile-avatar xl" style="background:${profile.avatarColor}">${avatarContent(profile)}<i class="${online ? 'online' : ''}"></i></div><h2>${escapeHtml(profile.displayName)}</h2><span>@${escapeHtml(profile.username)}</span><div class="profile-status">${escapeHtml(profile.statusText || (online ? 'Online' : 'Offline'))}</div><div class="profile-bio"><strong>About me</strong><p>${escapeHtml(profile.bio || 'No bio yet.')}</p></div><div class="profile-member-since"><strong>Member since</strong><span>${new Date(profile.createdAt).toLocaleDateString()}</span></div><div class="profile-actions">${relation === 'accepted' ? '<button id="profileMessage">Message</button>' : relation === 'none' && profile.id !== state.user.id ? '<button id="profileAdd">Add friend</button>' : ''}<button class="btn-ghost" data-close>Close</button></div></div></div>`);
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  const message = modal.querySelector('#profileMessage');
  if (message) message.addEventListener('click', () => { closeModal(); startDirectConversation(profile.id); });
  const add = modal.querySelector('#profileAdd');
  if (add) add.addEventListener('click', async () => { await api('/social/friends/request', { method: 'POST', body: { username: profile.username } }); add.textContent = 'Request sent'; add.disabled = true; loadFriends(); });
}

function openGroupInfo(conversation) {
  const modal = openModal(`<div class="modal social-modal"><h2>${escapeHtml(conversation.name)}</h2><p class="modal-lead">${conversation.members.length} members</p><div class="group-members" id="groupMembers"></div><div class="modal-actions"><button class="btn-ghost" data-close>Close</button></div></div>`);
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  const list = modal.querySelector('#groupMembers');
  for (const member of conversation.members) {
    const row = document.createElement('button');
    row.className = 'search-person';
    row.innerHTML = `<span class="conversation-avatar" style="background:${member.avatarColor}">${avatarContent(member)}</span><span><strong>${escapeHtml(member.displayName)}</strong><small>@${escapeHtml(member.username)} · ${escapeHtml(member.role)}</small></span>`;
    row.addEventListener('click', () => openProfile(member.id));
    list.appendChild(row);
  }
}

async function openServerSettings() {
  const guildId = state.currentGuildId;
  if (!guildId) return;
  const [settingsRes, membersRes] = await Promise.all([api(`/guilds/${guildId}/settings`), api(`/guilds/${guildId}/members`)]);
  if (!settingsRes.ok || !membersRes.ok) return showToast('Server settings unavailable', 'You do not have access to these settings.');
  const settings = await settingsRes.json();
  const members = (await membersRes.json()).members;
  const { guild, roles, permissionMap } = settings;
  const permissionRows = Object.entries(permissionMap).map(([name, value]) => `<label class="permission-choice"><input type="checkbox" value="${value}" /><span>${escapeHtml(name.toLowerCase().replaceAll('_', ' '))}</span></label>`).join('');
  const modal = openModal(`<div class="modal server-settings-modal"><div class="settings-title"><div><span class="eyebrow">SERVER CONTROL</span><h2>${escapeHtml(guild.name)}</h2></div><button class="btn-ghost" data-close>Close</button></div><div class="settings-tabs"><button class="active" data-pane="overview">Overview</button><button data-pane="roles">Roles</button><button data-pane="members">Members</button><button data-pane="warnings">Warnings</button></div>
    <section class="settings-pane active" id="pane-overview"><label>Server name</label><input id="serverName" maxlength="64" value="${escapeHtml(guild.name)}" /><label>Description</label><textarea id="serverDescription" maxlength="300" rows="4">${escapeHtml(guild.description || '')}</textarea><div class="settings-two"><div><label>Icon color</label><input id="serverColor" type="color" value="${escapeHtml(guild.iconColor || '#6366f1')}" /></div><div><label>System channel</label><select id="systemChannel"><option value="">None</option>${state.channels.filter((channel) => channel.type === 'text').map((channel) => `<option value="${channel.id}" ${channel.id === guild.systemChannelId ? 'selected' : ''}># ${escapeHtml(channel.name)}</option>`).join('')}</select></div></div><div class="modal-actions"><button id="saveServer" class="btn-primary">Save changes</button></div></section>
    <section class="settings-pane" id="pane-roles"><div class="settings-split"><div><h3>Create a role</h3><label>Name</label><input id="roleName" maxlength="48" placeholder="Moderator" /><label>Color</label><input id="roleColor" type="color" value="#6366f1" /><div class="permission-grid">${permissionRows}</div><button id="createRole" class="btn-primary">Create role</button></div><div><h3>Existing roles</h3><div id="roleList" class="role-list"></div></div></div></section>
    <section class="settings-pane" id="pane-members"><div id="memberRoleList" class="member-role-list"></div></section>
    <section class="settings-pane" id="pane-warnings"><div class="settings-two"><div><label>Member</label><select id="warningMember">${members.map((member) => `<option value="${member.id}">${escapeHtml(member.displayName)} (@${escapeHtml(member.username)})</option>`).join('')}</select></div><div><label>Severity</label><select id="warningSeverity"><option value="1">Notice</option><option value="2">Serious</option><option value="3">Critical</option></select></div></div><label>Reason</label><textarea id="warningReason" maxlength="500" rows="3" placeholder="Explain the rule violation clearly"></textarea><button id="issueWarning" class="btn-primary">Issue warning</button><h3>Moderation history</h3><div id="serverWarnings" class="warning-list"></div></section></div>`);
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  modal.querySelectorAll('[data-pane]').forEach((button) => button.addEventListener('click', () => {
    modal.querySelectorAll('[data-pane],.settings-pane').forEach((item) => item.classList.remove('active'));
    button.classList.add('active');
    modal.querySelector('#pane-' + button.dataset.pane).classList.add('active');
  }));
  const renderRoles = () => {
    const list = modal.querySelector('#roleList');
    list.innerHTML = roles.length ? '' : '<span class="settings-muted">No custom roles yet.</span>';
    roles.forEach((role) => {
      const row = document.createElement('div');
      row.className = 'role-row';
      row.innerHTML = `<i style="background:${role.color}"></i><span><strong>${escapeHtml(role.name)}</strong><small>${Object.entries(permissionMap).filter(([, value]) => role.permissions & value).map(([name]) => name.replaceAll('_', ' ').toLowerCase()).join(', ') || 'No permissions'}</small></span><button>Delete</button>`;
      row.querySelector('button').addEventListener('click', async () => { if ((await api(`/guilds/${guildId}/roles/${role.id}`, { method: 'DELETE' })).ok) { roles.splice(roles.indexOf(role), 1); renderRoles(); renderMemberRoles(); } });
      list.appendChild(row);
    });
  };
  const renderMemberRoles = () => {
    const list = modal.querySelector('#memberRoleList');
    list.innerHTML = '';
    members.forEach((member) => {
      const row = document.createElement('div');
      row.className = 'member-role-row';
      row.innerHTML = `<div class="profile-avatar" style="background:${member.avatarColor}">${avatarContent(member)}</div><span><strong>${escapeHtml(member.displayName)}</strong><small>@${escapeHtml(member.username)} · ${escapeHtml(member.role)}</small></span><select><option value="">Add role…</option>${roles.filter((role) => !member.roles.some((owned) => owned.id === role.id)).map((role) => `<option value="${role.id}">${escapeHtml(role.name)}</option>`).join('')}</select><div class="role-pills">${member.roles.map((role) => `<button data-role="${role.id}" style="--role:${role.color}">${escapeHtml(role.name)} ×</button>`).join('')}</div>`;
      row.querySelector('.profile-avatar').addEventListener('click', () => openProfile(member.id));
      row.querySelector('select').addEventListener('change', async (event) => { if (!event.target.value) return; await api(`/guilds/${guildId}/members/${member.id}/roles/${event.target.value}`, { method: 'POST' }); openServerSettings(); });
      row.querySelectorAll('[data-role]').forEach((button) => button.addEventListener('click', async () => { await api(`/guilds/${guildId}/members/${member.id}/roles/${button.dataset.role}`, { method: 'DELETE' }); openServerSettings(); }));
      list.appendChild(row);
    });
  };
  const loadWarnings = async () => {
    const response = await api(`/guilds/${guildId}/warnings`);
    const list = modal.querySelector('#serverWarnings');
    if (!response.ok) { list.innerHTML = '<span class="settings-muted">Warning history is restricted.</span>'; return; }
    const data = await response.json();
    list.innerHTML = data.warnings.length ? data.warnings.map((warning) => `<div class="warning-row severity-${warning.severity}"><div><strong>${escapeHtml(warning.displayName)} · ${escapeHtml(warning.reason)}</strong><span>By @${escapeHtml(warning.moderatorUsername)} · ${formatTime(warning.createdAt)}</span></div><b>${warning.acknowledgedAt ? 'Acknowledged' : 'Pending'}</b></div>`).join('') : '<span class="settings-muted">No warnings have been issued.</span>';
  };
  modal.querySelector('#saveServer').addEventListener('click', async () => {
    const response = await api(`/guilds/${guildId}/settings`, { method: 'PATCH', body: { name: modal.querySelector('#serverName').value, description: modal.querySelector('#serverDescription').value, iconColor: modal.querySelector('#serverColor').value, systemChannelId: modal.querySelector('#systemChannel').value || null } });
    const data = await response.json();
    showToast(response.ok ? 'Server updated' : 'Update failed', response.ok ? 'Changes are live for everyone.' : data.error, response.ok ? 'success' : 'warning');
  });
  modal.querySelector('#createRole').addEventListener('click', async () => {
    const permissions = [...modal.querySelectorAll('.permission-choice input:checked')].reduce((sum, input) => sum | Number(input.value), 0);
    const response = await api(`/guilds/${guildId}/roles`, { method: 'POST', body: { name: modal.querySelector('#roleName').value, color: modal.querySelector('#roleColor').value, permissions } });
    const data = await response.json();
    if (!response.ok) return showToast('Role not created', data.error);
    roles.push(data.role); modal.querySelector('#roleName').value = ''; renderRoles(); renderMemberRoles();
  });
  modal.querySelector('#issueWarning').addEventListener('click', async () => {
    const response = await api(`/guilds/${guildId}/warnings`, { method: 'POST', body: { userId: modal.querySelector('#warningMember').value, severity: modal.querySelector('#warningSeverity').value, reason: modal.querySelector('#warningReason').value } });
    const data = await response.json();
    if (!response.ok) return showToast('Warning not issued', data.error);
    modal.querySelector('#warningReason').value = ''; showToast('Warning issued', 'The member was notified instantly.', 'success'); loadWarnings();
  });
  renderRoles(); renderMemberRoles(); loadWarnings();
}

function openSettings() {
  const guild = state.guilds.find((g) => g.id === state.currentGuildId);
  const invite = guild ? guild.inviteCode : '';
  const modal = openModal(`
    <div class="modal settings-modal">
      <h2>Your profile</h2>
      <div class="settings-profile-head"><div class="profile-avatar xl" id="settingsAvatar" style="background:${state.user.avatarColor}">${avatarContent(state.user)}</div><div><strong>${escapeHtml(state.user.displayName)}</strong><span>@${escapeHtml(state.user.username)}</span><label class="avatar-upload">Choose picture or GIF<input type="file" id="avatarFile" accept="image/png,image/jpeg,image/gif,image/webp" /></label><small>Animated GIF, PNG, JPEG, or WebP · max 2 MB</small></div></div>
      <label>Display name</label><input id="profileDisplayName" maxlength="48" value="${escapeHtml(state.user.displayName)}" />
      <label>Status</label><input id="profileStatus" maxlength="80" placeholder="What are you up to?" value="${escapeHtml(state.user.statusText || '')}" />
      <label>About me</label><textarea id="profileBio" maxlength="300" rows="4" placeholder="Tell people about yourself">${escapeHtml(state.user.bio || '')}</textarea>
      <label>Presence</label><select id="profilePresence"><option value="online">Online</option><option value="idle">Idle</option><option value="busy">Do not disturb</option><option value="invisible">Invisible</option></select>
      <div class="modal-actions"><button class="btn-primary" id="saveProfile">Save profile</button></div>
      <div class="settings-section"><h3>Voice & video</h3><p class="modal-lead">Choose the devices used by calls. Changes are applied to an active call immediately.</p>
      <label>Microphone</label><select id="audioInput"><option value="">Default microphone</option></select>
      <label>Camera</label><select id="videoInput"><option value="">Default camera</option></select>
      <label>Speaker</label><select id="audioOutput"><option value="">Default speaker</option></select>
      <div class="device-preview"><video id="devicePreview" autoplay muted playsinline></video><div><span>Microphone level</span><div class="meter-track"><div id="micMeter" class="meter-fill"></div></div></div></div>
      <div class="modal-actions" style="justify-content:flex-start"><button class="btn-primary" id="testDevices">Test devices</button><button class="btn-ghost" id="refreshDevices">Refresh</button></div></div>
      <div class="settings-section"><h3>Server warnings</h3><div id="myWarnings" class="warning-list"><span class="settings-muted">Select a server to view your moderation history.</span></div></div>
      ${guild ? `<label>Invite Code for "${escapeHtml(guild.name)}"</label>
      <div class="invite-box"><span id="inviteVal">${escapeHtml(invite)}</span><button class="btn-primary" id="copyInvite">Copy</button></div>` : ''}
      <label>Session</label>
      <div class="modal-actions" style="justify-content:flex-start">
        <button class="btn-ghost" id="logoutAllBtn">Log out of all devices</button>
      </div>
      <div class="modal-actions"><button class="btn-ghost" data-close>Close</button></div>
    </div>`);
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  modal.querySelector('#profilePresence').value = state.user.presenceMode || 'online';
  setupDeviceSettings(modal);
  if (guild) loadMyWarnings(modal, guild.id);
  modal.querySelector('#avatarFile').addEventListener('change', async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) return showToast('Avatar too large', 'Choose an image under 2 MB');
    const reader = new FileReader();
    reader.onload = async () => {
      const res = await api('/social/profile/avatar', { method: 'POST', body: { dataUrl: reader.result } });
      const data = await res.json();
      if (!res.ok) return showToast('Avatar upload failed', data.error || 'Try another image');
      state.user = { ...state.user, ...data.profile };
      renderSelf();
      modal.querySelector('#settingsAvatar').innerHTML = avatarContent(state.user);
      showToast('Profile picture updated', file.type === 'image/gif' ? 'Your animated GIF is live' : 'Your new picture is live', 'success');
    };
    reader.readAsDataURL(file);
  });
  modal.querySelector('#saveProfile').addEventListener('click', async () => {
    const res = await api('/social/profile', { method: 'PATCH', body: {
      displayName: modal.querySelector('#profileDisplayName').value,
      statusText: modal.querySelector('#profileStatus').value,
      bio: modal.querySelector('#profileBio').value,
      presenceMode: modal.querySelector('#profilePresence').value
    } });
    const data = await res.json();
    if (!res.ok) return showToast('Profile update failed', data.error || 'Check your profile fields');
    state.user = { ...state.user, ...data.profile };
    renderSelf();
    showToast('Profile saved', 'Everyone sees your changes instantly', 'success');
  });
  const copyBtn = modal.querySelector('#copyInvite');
  if (copyBtn) copyBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(invite);
    copyBtn.textContent = 'Copied!';
  });
  modal.querySelector('#logoutAllBtn').addEventListener('click', async () => {
    await api('/auth/logout-all', { method: 'POST' });
    doLogout();
  });
}

async function setupDeviceSettings(modal) {
  const fill = async () => {
    const devices = await loadMediaDevices();
    const configs = [
      ['audioInput', 'audioinput', state.voice.audioInputId, 'Microphone'],
      ['videoInput', 'videoinput', state.voice.videoInputId, 'Camera'],
      ['audioOutput', 'audiooutput', state.voice.audioOutputId, 'Speaker']
    ];
    for (const [id, kind, selected, fallback] of configs) {
      const select = modal.querySelector('#' + id);
      if (!select) continue;
      select.innerHTML = `<option value="">Default ${fallback.toLowerCase()}</option>`;
      devices.filter((device) => device.kind === kind).forEach((device, index) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label || `${fallback} ${index + 1}`;
        select.appendChild(option);
      });
      select.value = selected;
    }
  };
  await fill();
  modal.querySelector('#refreshDevices').addEventListener('click', fill);
  modal.querySelector('#audioInput').addEventListener('change', async (event) => {
    try {
      if (state.voice.localStream) await switchAudioInput(event.target.value);
      else { state.voice.audioInputId = event.target.value; localStorage.setItem('media_audio_input', event.target.value); }
    } catch (err) { showToast('Microphone failed', 'That microphone could not be opened.'); }
  });
  modal.querySelector('#videoInput').addEventListener('change', async (event) => {
    try { await switchVideoInput(event.target.value); } catch (err) { showToast('Camera failed', 'That camera could not be opened.'); }
  });
  modal.querySelector('#audioOutput').addEventListener('change', (event) => {
    state.voice.audioOutputId = event.target.value;
    localStorage.setItem('media_audio_output', event.target.value);
    document.querySelectorAll('.video-tile video').forEach(setAudioOutput);
  });
  modal.querySelector('#testDevices').addEventListener('click', async () => {
    try {
      if (state.voice.previewStream) state.voice.previewStream.getTracks().forEach((track) => track.stop());
      state.voice.previewStream = await navigator.mediaDevices.getUserMedia({ audio: selectedDeviceConstraint(state.voice.audioInputId), video: selectedDeviceConstraint(state.voice.videoInputId) });
      modal.querySelector('#devicePreview').srcObject = state.voice.previewStream;
      await fill();
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(state.voice.previewStream).connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const meter = modal.querySelector('#micMeter');
      const draw = () => {
        if (!state.voice.previewStream || !document.body.contains(meter)) return context.close();
        analyser.getByteFrequencyData(data);
        meter.style.width = `${Math.min(100, data.reduce((a, b) => a + b, 0) / data.length * 1.8)}%`;
        requestAnimationFrame(draw);
      };
      draw();
    } catch (err) { showToast('Device test failed', 'Allow microphone and camera access, then try again.'); }
  });
}

async function loadMyWarnings(modal, guildId) {
  const res = await api(`/guilds/${guildId}/warnings`);
  if (!res.ok || !document.body.contains(modal)) return;
  const { warnings } = await res.json();
  const list = modal.querySelector('#myWarnings');
  list.innerHTML = warnings.length ? '' : '<span class="settings-muted">No warnings on this server.</span>';
  warnings.forEach((warning) => {
    const row = document.createElement('div');
    row.className = `warning-row severity-${warning.severity}`;
    row.innerHTML = `<div><strong>${escapeHtml(warning.reason)}</strong><span>By @${escapeHtml(warning.moderatorUsername)} · ${formatTime(warning.createdAt)}</span></div>${warning.acknowledgedAt ? '<b>Acknowledged</b>' : '<button>Acknowledge</button>'}`;
    const button = row.querySelector('button');
    if (button) button.addEventListener('click', async () => { await api(`/guilds/${guildId}/warnings/${warning.id}/acknowledge`, { method: 'POST' }); loadMyWarnings(modal, guildId); });
    list.appendChild(row);
  });
}

async function doLogout() {
  if (state.voice.channelId) leaveVoice();
  await fetch('/api/auth/logout', {
    method: 'POST',
    headers: { 'X-CSRF-Token': getCookie('csrf_token') || '' },
    credentials: 'same-origin'
  });
  state.accessToken = null;
  state.user = null;
  if (state.ws) state.ws.close();
  if (state.refreshTimer) clearTimeout(state.refreshTimer);
  location.reload();
}

function bubbleClass(senderType, perspective) {
  if (senderType === 'bot') return 'bot';
  if (perspective === 'guest') return senderType === 'guest' ? 'guest' : 'agent';
  return senderType === 'agent' ? 'guest' : 'agent';
}

function appendSupportBubble(container, m, perspective) {
  const el = document.createElement('div');
  el.className = 'sbubble ' + bubbleClass(m.senderType, perspective);
  el.innerHTML = `<span class="who">${escapeHtml(m.senderName)}</span>${escapeHtml(m.content)}`;
  container.appendChild(el);
}

function initSupportWidget() {
  const saved = localStorage.getItem('support_session');
  if (saved) {
    try { const o = JSON.parse(saved); state.support.sessionId = o.sessionId; state.support.token = o.token; } catch (e) { /* ignore */ }
  }
}

function bindSupport() {
  $('supportFab').addEventListener('click', toggleSupport);
  $('supportClose').addEventListener('click', closeSupport);
  $('supportStart').addEventListener('click', startSupport);
  $('supportSend').addEventListener('click', sendSupport);
  $('supportName').addEventListener('keydown', (e) => { if (e.key === 'Enter') startSupport(); });
  $('supportInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendSupport(); } else supportTyping();
  });
}

function toggleSupport() {
  state.support.open = !state.support.open;
  $('supportBox').classList.toggle('hidden', !state.support.open);
  if (state.support.open) {
    const badge = $('supportFab').querySelector('.badge');
    if (badge) badge.remove();
    if (state.support.token) resumeSupport();
  }
}
function closeSupport() { state.support.open = false; $('supportBox').classList.add('hidden'); }

function showSupportIntro() {
  $('supportIntro').classList.remove('hidden');
  $('supportThread').classList.add('hidden');
  $('supportCompose').classList.add('hidden');
  $('supportTyping').classList.add('hidden');
}
function showSupportThread(messages) {
  $('supportIntro').classList.add('hidden');
  const thread = $('supportThread');
  thread.classList.remove('hidden');
  $('supportCompose').classList.remove('hidden');
  thread.innerHTML = '';
  for (const m of messages) appendSupportBubble(thread, m, 'guest');
  thread.scrollTop = thread.scrollHeight;
}

async function startSupport() {
  const name = $('supportName').value.trim();
  const res = await fetch('/api/support/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not start chat.');
  state.support.sessionId = data.sessionId;
  state.support.token = data.token;
  localStorage.setItem('support_session', JSON.stringify({ sessionId: data.sessionId, token: data.token }));
  showSupportThread(data.messages);
  connectSupportWs();
}

async function resumeSupport() {
  const res = await fetch('/api/support/messages', { headers: { Authorization: 'Bearer ' + state.support.token } });
  if (!res.ok) {
    localStorage.removeItem('support_session');
    state.support.token = null; state.support.sessionId = null;
    showSupportIntro();
    return;
  }
  const data = await res.json();
  showSupportThread(data.messages);
  connectSupportWs();
}

function connectSupportWs() {
  if (state.support.ws && (state.support.ws.readyState === WebSocket.OPEN || state.support.ws.readyState === WebSocket.CONNECTING)) return;
  const ws = new WebSocket(state.config.websocketUrl + '?support=' + encodeURIComponent(state.support.token));
  state.support.ws = ws;
  ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch (e) { return; } handleGuestSupport(m); };
  ws.onclose = () => {
    if (state.support.reconnect) clearTimeout(state.support.reconnect);
    if (state.support.token) state.support.reconnect = setTimeout(connectSupportWs, 2000);
  };
  ws.onerror = () => ws.close();
}

function handleGuestSupport(m) {
  if (m.type === 'support_message') {
    if (!$('supportThread').classList.contains('hidden')) {
      appendSupportBubble($('supportThread'), m.message, 'guest');
      $('supportThread').scrollTop = $('supportThread').scrollHeight;
    }
    hideSupportTyping();
    if (!state.support.open && m.message.senderType !== 'guest') bumpSupportFab();
  } else if (m.type === 'support_typing' && m.from === 'agent') {
    showSupportTyping((m.name || 'Support') + ' is typing…');
  } else if (m.type === 'support_closed') {
    const el = document.createElement('div');
    el.className = 'sbubble bot';
    el.textContent = 'This conversation was closed by our team. Send a message to reopen it anytime.';
    $('supportThread').appendChild(el);
  }
}

function supportTyping() {
  if (state.support.ws && state.support.ws.readyState === WebSocket.OPEN) {
    state.support.ws.send(JSON.stringify({ type: 'support_typing', sessionId: state.support.sessionId }));
  }
}
function showSupportTyping(txt) {
  const el = $('supportTyping'); el.classList.remove('hidden'); el.textContent = txt;
  clearTimeout(el._t); el._t = setTimeout(() => el.classList.add('hidden'), 3000);
}
function hideSupportTyping() { $('supportTyping').classList.add('hidden'); }

async function sendSupport() {
  const input = $('supportInput');
  const c = input.value.trim();
  if (!c || !state.support.token) return;
  input.value = '';
  const res = await fetch('/api/support/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + state.support.token },
    body: JSON.stringify({ content: c })
  });
  if (!res.ok) { const d = await res.json().catch(() => ({})); alert(d.error || 'Could not send message.'); }
}

function bumpSupportFab() {
  const fab = $('supportFab');
  let b = fab.querySelector('.badge');
  if (!b) { b = document.createElement('span'); b.className = 'badge'; fab.appendChild(b); }
  b.textContent = (parseInt(b.textContent || '0', 10) || 0) + 1;
}

function updateAdminSupportBadge() {
  const badge = document.getElementById('supTabBadge');
  if (badge) { const u = state.agent.sessions.reduce((n, s) => n + (s.unreadAgent || 0), 0); badge.textContent = u ? ` (${u})` : ''; }
  const btn = document.getElementById('adminBtn');
  if (btn) btn.style.color = state.agent.unread > 0 ? 'var(--red)' : '';
}

async function loadAgentSessions() {
  const res = await api('/support/sessions');
  if (!res.ok) return;
  const data = await res.json();
  state.agent.sessions = data.sessions;
  renderAgentInbox();
}

function renderAgentInbox() {
  const pane = document.getElementById('pane-support');
  if (!pane) return;
  if (!pane.querySelector('.support-layout')) {
    pane.innerHTML = '<div class="support-layout"><div class="support-list" id="supList"></div><div class="support-conv" id="supConv"><div class="support-empty">Select a conversation to reply</div></div></div>';
  }
  renderAgentList();
  if (state.agent.activeSession && !document.getElementById('supMsgs')) renderAgentConversation();
}

function renderAgentList() {
  const list = document.getElementById('supList');
  if (!list) return;
  updateAdminSupportBadge();
  if (!state.agent.sessions.length) {
    list.innerHTML = '<div class="support-empty" style="height:auto;padding:24px 12px">No support chats yet</div>';
    return;
  }
  list.innerHTML = '';
  for (const s of state.agent.sessions) {
    const el = document.createElement('div');
    el.className = 'support-sess' + (state.agent.activeSession === s.id ? ' active' : '');
    const right = s.unreadAgent ? `<span class="ss-badge">${s.unreadAgent}</span>` : (s.status === 'closed' ? '<span class="pill off">closed</span>' : '');
    el.innerHTML = `<div class="ss-top"><span class="ss-name">${escapeHtml(s.guestName)}</span>${right}</div><div class="ss-last">${escapeHtml(s.lastMessage ? s.lastMessage.content : 'New conversation')}</div>`;
    el.addEventListener('click', () => openAgentConversation(s.id));
    list.appendChild(el);
  }
}

async function openAgentConversation(id) {
  state.agent.activeSession = id;
  const res = await api(`/support/sessions/${id}/messages`);
  if (!res.ok) return;
  const data = await res.json();
  state.agent.messages = data.messages;
  const s = state.agent.sessions.find((x) => x.id === id);
  if (s) s.unreadAgent = 0;
  renderAgentList();
  renderAgentConversation();
}

function renderAgentConversation() {
  const conv = document.getElementById('supConv');
  if (!conv) return;
  const s = state.agent.sessions.find((x) => x.id === state.agent.activeSession);
  conv.innerHTML = `<div class="support-conv-head">💬 ${escapeHtml(s ? s.guestName : 'Guest')} <button id="supClose">Close</button></div>
    <div class="support-msgs" id="supMsgs"></div>
    <div class="support-typing hidden" id="supAgentTyping"></div>
    <div class="support-compose"><input id="supReply" placeholder="Type a reply…" maxlength="4000" /><button id="supReplyBtn">Send</button></div>`;
  const msgs = conv.querySelector('#supMsgs');
  for (const mm of state.agent.messages) appendSupportBubble(msgs, mm, 'agent');
  msgs.scrollTop = msgs.scrollHeight;
  conv.querySelector('#supClose').addEventListener('click', async () => {
    await api(`/support/sessions/${state.agent.activeSession}/close`, { method: 'POST' });
    loadAgentSessions();
  });
  const input = conv.querySelector('#supReply');
  const send = async () => {
    const c = input.value.trim(); if (!c) return; input.value = '';
    await api(`/support/sessions/${state.agent.activeSession}/messages`, { method: 'POST', body: { content: c } });
  };
  conv.querySelector('#supReplyBtn').addEventListener('click', send);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); send(); }
    else wsSend({ type: 'support_typing', sessionId: state.agent.activeSession });
  });
}

function handleAgentSupportEvent(msg) {
  if (msg.type === 'support_session_new') {
    if (!state.agent.sessions.find((s) => s.id === msg.session.id)) state.agent.sessions.unshift(msg.session);
    state.agent.unread += 1;
    renderAgentList();
  } else if (msg.type === 'support_message') {
    let s = state.agent.sessions.find((x) => x.id === msg.sessionId);
    if (!s) { if (document.getElementById('pane-support')) loadAgentSessions(); return; }
    s.lastMessage = { senderType: msg.message.senderType, content: msg.message.content, createdAt: msg.message.createdAt };
    state.agent.sessions = [s, ...state.agent.sessions.filter((x) => x.id !== s.id)];
    if (msg.message.senderType === 'guest' && state.agent.activeSession !== msg.sessionId) {
      s.unreadAgent = (s.unreadAgent || 0) + 1;
      state.agent.unread += 1;
    }
    if (state.agent.activeSession === msg.sessionId) {
      state.agent.messages.push(msg.message);
      const msgs = document.getElementById('supMsgs');
      if (msgs) { appendSupportBubble(msgs, msg.message, 'agent'); msgs.scrollTop = msgs.scrollHeight; }
    }
    renderAgentList();
  } else if (msg.type === 'support_typing' && msg.from === 'guest') {
    if (state.agent.activeSession === msg.sessionId) {
      const el = document.getElementById('supAgentTyping');
      if (el) { el.classList.remove('hidden'); el.textContent = `${msg.name || 'Guest'} is typing…`; clearTimeout(el._t); el._t = setTimeout(() => el.classList.add('hidden'), 3000); }
    }
  } else if (msg.type === 'support_closed') {
    const s = state.agent.sessions.find((x) => x.id === msg.sessionId);
    if (s) s.status = 'closed';
    renderAgentList();
  }
  updateAdminSupportBadge();
}

function bindAppEvents() {
  $('sendBtn').addEventListener('click', sendMessage);
  $('messageInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
    else if (state.socialMode && state.currentConversationId) wsSend({ type: 'conversation_typing', conversationId: state.currentConversationId });
    else wsSend({ type: 'typing', channelId: state.currentChannelId });
  });
  $('addGuildBtn').addEventListener('click', openAddGuild);
  $('logoutBtn').addEventListener('click', doLogout);
  $('settingsBtn').addEventListener('click', openSettings);
  $('adminBtn').addEventListener('click', openAdmin);
  $('muteBtn').addEventListener('click', toggleMute);
  $('videoBtn').addEventListener('click', toggleVideo);
  $('leaveVoiceBtn').addEventListener('click', leaveVoice);
  $('toggleMembers').addEventListener('click', () => $('memberSidebar').classList.toggle('hidden'));
  $('homeBtn').addEventListener('click', openSocialHome);
  $('quickSearch').addEventListener('click', openCommandPalette);
  $('mobileNavBtn').addEventListener('click', () => $('app').classList.toggle('nav-open'));
  $('emojiBtn').addEventListener('click', () => {
    const input = $('messageInput');
    if (input.disabled) return;
    input.value += ['✨', '👍', '❤️', '🎉', '😂'][Math.floor(Math.random() * 5)];
    input.focus();
  });
  $('commandPalette').addEventListener('click', (e) => { if (e.target === $('commandPalette')) closeCommandPalette(); });
  $('commandInput').addEventListener('input', renderCommandResults);
  $('commandInput').addEventListener('keydown', handleCommandKeys);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCommandPalette(); }
    if (e.key === 'Escape') closeCommandPalette();
  });
}

function commandItems() {
  const channels = state.channels.map((c) => ({
    icon: c.type === 'voice' ? '◉' : '#',
    title: c.name,
    meta: c.type === 'voice' ? 'Join voice room' : 'Open live conversation',
    run: () => c.type === 'voice' ? joinVoice(c) : selectChannel(c.id)
  }));
  const knownPeople = Array.from(new Map([...state.friends, ...state.members].map((person) => [person.id, person])).values());
  const people = knownPeople.map((m) => ({ icon: initials(m.displayName), title: m.displayName, meta: state.onlineUsers.has(m.id) ? 'Online now' : 'View profile', run: () => openProfile(m.id) }));
  const privateChats = state.conversations.map((conversation) => ({ icon: conversation.type === 'group' ? '◇' : '↗', title: conversation.name, meta: conversation.type === 'group' ? `${conversation.members.length} member group` : 'Private message', run: () => selectConversation(conversation.id) }));
  const actions = [
    { icon: '+', title: 'Create a server', meta: 'Start a new community', run: openAddGuild },
    { icon: '◌', title: 'Open live support', meta: 'Chat with the support team', run: toggleSupport },
    { icon: '⚙', title: 'Account settings', meta: 'Manage your profile and session', run: openSettings }
  ];
  return [...privateChats, ...channels, ...people, ...actions];
}

function openCommandPalette() {
  if (!state.user) return;
  $('commandPalette').classList.remove('hidden');
  $('commandInput').value = '';
  renderCommandResults();
  setTimeout(() => $('commandInput').focus(), 30);
}

function closeCommandPalette() { $('commandPalette').classList.add('hidden'); }

function renderCommandResults() {
  const query = $('commandInput').value.trim().toLowerCase();
  const items = commandItems().filter((item) => `${item.title} ${item.meta}`.toLowerCase().includes(query)).slice(0, 10);
  const box = $('commandResults');
  box.innerHTML = items.length ? items.map((item, index) => `<button class="command-result${index === 0 ? ' active' : ''}" data-index="${index}"><span class="command-result-icon">${escapeHtml(item.icon)}</span><span><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.meta)}</small></span><b>↵</b></button>`).join('') : '<div class="command-empty">No matching spaces, people, or actions</div>';
  box.querySelectorAll('.command-result').forEach((button) => button.addEventListener('click', () => runCommand(items[Number(button.dataset.index)])));
  box._items = items;
}

function runCommand(item) {
  if (!item) return;
  closeCommandPalette();
  item.run();
}

function handleCommandKeys(e) {
  const buttons = Array.from($('commandResults').querySelectorAll('.command-result'));
  if (!buttons.length) return;
  let index = Math.max(0, buttons.findIndex((b) => b.classList.contains('active')));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    buttons[index].classList.remove('active');
    index = (index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[index].classList.add('active');
    buttons[index].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    runCommand($('commandResults')._items[index]);
  }
}

async function bootstrap() {
  try {
    const cfg = await (await fetch('/api/config')).json();
    state.config = cfg;
    $('authAppName').textContent = cfg.appName;
    document.title = cfg.appName;
  } catch (err) { /* use defaults */ }

  setupAuthUI();
  bindAppEvents();
  initSupportWidget();
  bindSupport();

  const restored = await refreshSession();
  if (restored) enterApp();
}

bootstrap();
