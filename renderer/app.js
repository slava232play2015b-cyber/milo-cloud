'use strict';

/* =========================================================
   Milo — клиент: профили, чаты, звонки, уведомления
   ========================================================= */

const $ = (sel) => document.querySelector(sel);

const DEFAULT_BASE = location.origin;

function normalizeBase(value) {
  let raw = String(value || '').trim();
  if (!raw) return '';
  if (/^wss:\/\//i.test(raw)) raw = 'https://' + raw.slice(6);
  else if (/^ws:\/\//i.test(raw)) raw = 'http://' + raw.slice(5);
  if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch (e) {
    return null;
  }
}

const state = {
  me: null,
  token: localStorage.getItem('milo_token') || '',
  base: localStorage.getItem('milo_base') || DEFAULT_BASE,
  chats: new Map(),
  online: new Set(),
  current: null,
  ws: null,
  typingTimer: null,
  reconnectTimer: null,
  authMode: 'login',
  profile: null,
  profileIsSelf: false,
  call: null,
};

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];

/* ---------------- УТИЛИТЫ ---------------- */

function initials(name) {
  const clean = String(name || '?').trim();
  return clean ? clean[0].toUpperCase() : '?';
}

function isPhone(login) {
  return /^\d{11}$/.test(String(login || ''));
}

function formatPhone(login) {
  if (!isPhone(login)) return '@' + login;
  const d = String(login).slice(1);
  return `+7 ${d.slice(0, 3)} ${d.slice(3, 6)}-${d.slice(6, 8)}-${d.slice(8)}`;
}

function displayLogin(login) {
  return isPhone(login) ? formatPhone(login) : '@' + login;
}

function timeOf(ts) {
  return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  const k = dayKey(ts);
  if (k === dayKey(now.getTime())) return 'Сегодня';
  if (k === dayKey(now.getTime() - 86400000)) return 'Вчера';
  return d.toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  });
}

function duration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(total / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function api(path, body) {
  return fetch(state.base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
    .catch(() => {
      throw new Error('Сервер недоступен: ' + state.base);
    })
    .then(async (r) => {
      let data = {};
      try { data = await r.json(); } catch (e) { /* noop */ }
      if (!r.ok) {
        const err = new Error(data.error || 'Ошибка запроса');
        err.status = r.status;
        err.data = data;
        throw err;
      }
      return data;
    });
}

function setConn(text, cls) {
  $('#conn-text').textContent = text;
  $('#conn-dot').className = 'dot' + (cls ? ' ' + cls : '');
}

function showAuthError(message) {
  const el = $('#auth-error');
  if (!message) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

function renderServerLine() {
  const el = $('#auth-server');
  if (!el) return;
  el.textContent = state.base === DEFAULT_BASE ? 'этот компьютер' : state.base;
}

function saveServer(value) {
  const raw = String(value || '').trim();
  const base = normalizeBase(raw);
  if (raw && !base) {
    alert('Адрес должен быть вида http://192.168.0.10:3311');
    return false;
  }
  if (!base || base === DEFAULT_BASE) localStorage.removeItem('milo_base');
  else localStorage.setItem('milo_base', base);
  return true;
}

$('#auth-server-change').addEventListener('click', (e) => {
  e.preventDefault();
  const current = state.base === DEFAULT_BASE ? '' : state.base;
  const value = prompt('Адрес сервера (пусто — этот компьютер):', current);
  if (value === null) return;
  if (saveServer(value)) location.reload();
});

/* ---------------- УВЕДОМЛЕНИЯ ---------------- */

function notificationsEnabled() {
  return localStorage.getItem('milo_notify') !== '0';
}

function notify(title, body) {
  if (!notificationsEnabled()) return;
  const text = String(body || '').slice(0, 180);
  if (window.miloBridge) {
    window.miloBridge.notify(title, text);
    window.miloBridge.flash();
    return;
  }
  if (!('Notification' in window)) return;
  if (Notification.permission === 'granted') {
    try { new Notification(title, { body: text, icon: 'icon.png' }); } catch (e) { /* noop */ }
  } else if (Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
}

function setNotifyPreference(on) {
  localStorage.setItem('milo_notify', on ? '1' : '0');
}

/* ---------------- АВТОРИЗАЦИЯ ---------------- */

function setAuthMode(mode) {
  state.authMode = mode;
  const isReg = mode === 'register';
  $('#tab-login').classList.toggle('active', !isReg);
  $('#tab-register').classList.toggle('active', isReg);
  $('#f-name').classList.toggle('hidden', !isReg);
  $('#auth-submit').textContent = isReg ? 'Создать аккаунт' : 'Войти';
  $('#f-pass').setAttribute('autocomplete', isReg ? 'new-password' : 'current-password');
  showAuthError('');
}

$('#tab-login').addEventListener('click', () => setAuthMode('login'));
$('#tab-register').addEventListener('click', () => setAuthMode('register'));

$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  showAuthError('');
  const account = $('#f-account').value.trim();
  const password = $('#f-pass').value;
  const name = $('#f-name').value.trim();
  if (!account || !password) {
    showAuthError('Заполните номер/логин и пароль');
    return;
  }
  const btn = $('#auth-submit');
  btn.disabled = true;
  try {
    const payload = state.authMode === 'register'
      ? { username: account, password, name }
      : { username: account, password };
    const res = await api(state.authMode === 'register' ? '/api/register' : '/api/login', payload);
    state.token = res.token;
    state.me = res.me;
    localStorage.setItem('milo_token', res.token);
    enterApp();
  } catch (err) {
    showAuthError(err.message);
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- ВХОД В ПРИЛОЖЕНИЕ ---------------- */

function enterApp() {
  $('#auth-screen').classList.add('hidden');
  $('#app-screen').classList.remove('hidden');
  renderMe();
  connect();
}

function renderMe() {
  $('#me-name').textContent = state.me.name || displayLogin(state.me.username);
  $('#me-login').textContent = displayLogin(state.me.username);
  $('#me-avatar').textContent = initials(state.me.name || state.me.username);
  $('#set-avatar').textContent = initials(state.me.name || state.me.username);
  $('#set-name').textContent = state.me.name || displayLogin(state.me.username);
  $('#set-login').textContent = displayLogin(state.me.username);
}

function leaveApp() {
  endCall(false);
  if (state.ws) {
    try { state.ws.close(); } catch (e) { /* noop */ }
    state.ws = null;
  }
  state.chats.clear();
  state.online.clear();
  state.current = null;
  state.token = '';
  state.me = null;
  localStorage.removeItem('milo_token');
  $('#app-screen').classList.add('hidden');
  $('#auth-screen').classList.remove('hidden');
  $('#chat-list').innerHTML = '<li class="empty" id="chat-empty">Чатов пока нет. Нажмите ＋</li>';
  renderServerLine();
  setAuthMode('login');
}

/* ---------------- WEBSOCKET ---------------- */

function wsUrl() {
  const u = new URL(state.base);
  return (u.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + u.host;
}

function connect() {
  if (!state.token) return;
  setConn('Подключение…', '');
  let ws;
  try {
    ws = new WebSocket(wsUrl());
  } catch (e) {
    setConn('Нет связи', 'bad');
    scheduleReconnect();
    return;
  }
  state.ws = ws;

  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ t: 'auth', token: state.token }));
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    handleWs(msg);
  });

  ws.addEventListener('close', () => {
    if (state.ws !== ws) return;
    state.ws = null;
    setConn('Нет связи — переподключение', 'bad');
    if (state.call) endCall(false, 'Связь прервана');
    scheduleReconnect();
  });

  ws.addEventListener('error', () => setConn('Ошибка соединения', 'bad'));
}

function scheduleReconnect() {
  if (state.reconnectTimer) return;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.token && !state.ws) connect();
  }, 2500);
}

function handleWs(msg) {
  if (msg.t === 'auth_error') {
    leaveApp();
    showAuthError('Сессия истекла, войдите заново');
    return;
  }
  if (msg.t === 'hello') {
    setConn('Подключено', 'ok');
    state.online = new Set(msg.online || []);
    state.chats.clear();
    for (const c of msg.chats || []) {
      state.chats.set(c.with, {
        peer: c.peer || { username: c.with, name: displayLogin(c.with) },
        lastMessage: c.lastMessage,
        unread: 0,
      });
    }
    renderChatList();
    if (state.current) {
      const chat = state.chats.get(state.current);
      if (chat) updateChatHeader(chat.peer);
      loadHistory(state.current);
    }
    return;
  }
  if (msg.t === 'message') { onIncoming(msg); return; }
  if (msg.t === 'status') {
    if (msg.online) state.online.add(msg.user); else state.online.delete(msg.user);
    const chat = state.chats.get(msg.user);
    if (chat) {
      renderChatList();
      if (state.current === msg.user) updateChatHeader(chat.peer);
    }
    return;
  }
  if (msg.t === 'profile') {
    if (msg.user && msg.user.username === state.me.username) {
      state.me = Object.assign(state.me, msg.user);
      renderMe();
    }
    for (const [username, chat] of state.chats) {
      if (msg.user && username === msg.user.username) chat.peer = Object.assign(chat.peer, msg.user);
    }
    renderChatList();
    if (state.profile && msg.user && state.profile.username === msg.user.username && !state.profileIsSelf) {
      renderProfile(msg.user);
    }
    return;
  }
  if (msg.t === 'read') {
    if (state.current === msg.by) markOwnRead();
    return;
  }
  if (msg.t === 'typing') {
    if (state.current === msg.from) {
      const el = $('#peer-status');
      if (msg.is) {
        el.textContent = 'печатает…';
        el.classList.add('online');
      } else {
        const chat = state.chats.get(msg.from);
        updateChatHeader(chat ? chat.peer : { username: msg.from, name: displayLogin(msg.from) });
      }
    }
    return;
  }
  if (msg.t === 'call') { onCallSignal(msg); return; }
  if (msg.t === 'call_unavailable') {
    endCall(false, 'Абонент не в сети');
    return;
  }
  if (msg.t === 'error') console.warn(msg.error);
}

/* ---------------- ЧАТЫ ---------------- */

function peerOf(username) {
  const chat = state.chats.get(username);
  if (chat) return chat.peer;
  return { username, name: displayLogin(username) };
}

function upsertChat(username, peer, lastMessage) {
  let chat = state.chats.get(username);
  if (!chat) {
    chat = { peer: peer || { username, name: displayLogin(username) }, lastMessage: null, unread: 0 };
    state.chats.set(username, chat);
  }
  if (peer && peer.name) chat.peer = Object.assign(chat.peer, peer);
  if (lastMessage) chat.lastMessage = lastMessage;
  return chat;
}

function renderChatList() {
  const list = $('#chat-list');
  const filter = ($('#search').value || '').trim().toLowerCase();
  const items = Array.from(state.chats.entries())
    .map(([username, chat]) => ({ username, chat }))
    .filter(({ username, chat }) => {
      if (!filter) return true;
      const name = (chat.peer.name || '').toLowerCase();
      return name.includes(filter) || username.includes(filter) ||
        formatPhone(username).toLowerCase().includes(filter);
    })
    .sort((a, b) => {
      const ta = a.chat.lastMessage ? a.chat.lastMessage.ts : 0;
      const tb = b.chat.lastMessage ? b.chat.lastMessage.ts : 0;
      if (ta !== tb) return tb - ta;
      return (a.chat.peer.name || '').localeCompare(b.chat.peer.name || '', 'ru');
    });

  list.innerHTML = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = filter ? 'Ничего не найдено' : 'Чатов пока нет. Нажмите ＋';
    list.appendChild(li);
    updateTitle();
    return;
  }

  for (const { username, chat } of items) {
    const li = document.createElement('li');
    li.className = 'chat-item' + (state.current === username ? ' active' : '');
    li.dataset.user = username;

    const av = document.createElement('div');
    av.className = 'avatar' + (state.online.has(username) ? ' online' : '');
    av.textContent = initials(chat.peer.name || username);

    const info = document.createElement('div');
    info.className = 'info';
    const nameEl = document.createElement('div');
    nameEl.className = 'name';
    nameEl.textContent = chat.peer.name || displayLogin(username);
    const lastEl = document.createElement('div');
    lastEl.className = 'last';
    lastEl.textContent = chat.lastMessage
      ? (chat.lastMessage.from === state.me.username ? 'Вы: ' : '') + chat.lastMessage.text
      : 'Нет сообщений';
    info.append(nameEl, lastEl);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const tEl = document.createElement('span');
    tEl.className = 'time';
    tEl.textContent = chat.lastMessage ? timeOf(chat.lastMessage.ts) : '';
    meta.appendChild(tEl);
    if (chat.unread > 0) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = chat.unread > 99 ? '99+' : String(chat.unread);
      meta.appendChild(badge);
    }

    li.append(av, info, meta);
    li.addEventListener('click', () => openChat(username));
    list.appendChild(li);
  }
  updateTitle();
}

function updateTitle() {
  const total = Array.from(state.chats.values()).reduce((s, c) => s + (c.unread || 0), 0);
  document.title = 'Milo' + (total ? ` (${total})` : '');
}

function updateChatHeader(peer) {
  $('#peer-name').textContent = peer.name || displayLogin(peer.username);
  $('#peer-avatar').textContent = initials(peer.name || peer.username);
  const status = $('#peer-status');
  if (state.online.has(peer.username)) {
    status.textContent = 'в сети';
    status.classList.add('online');
    $('#peer-avatar').classList.add('online');
  } else {
    status.textContent = 'не в сети';
    status.classList.remove('online');
    $('#peer-avatar').classList.remove('online');
  }
  $('#composer').classList.remove('hidden');
  $('#btn-call').disabled = false;
}

async function openChat(username) {
  if (!username) return;
  upsertChat(username);
  state.current = username;
  const chat = state.chats.get(username);
  chat.unread = 0;
  renderChatList();
  updateChatHeader(chat.peer);
  $('#app-screen').classList.add('show-chat');
  await loadHistory(username);
  if (chat.lastMessage && chat.lastMessage.from !== state.me.username) sendRead(username);
  $('#msg-input').focus();
}

function renderMessages(messages) {
  const box = $('#messages');
  box.innerHTML = '';
  if (!messages || !messages.length) {
    const div = document.createElement('div');
    div.className = 'muted center';
    div.textContent = 'Сообщений пока нет — напишите первым';
    box.appendChild(div);
    return;
  }
  let lastDay = '';
  for (const m of messages) {
    const day = dayKey(m.ts);
    if (day !== lastDay) {
      lastDay = day;
      const sep = document.createElement('div');
      sep.className = 'date-sep';
      sep.dataset.day = day;
      sep.textContent = dayLabel(m.ts);
      box.appendChild(sep);
    }
    box.appendChild(makeBubble(m));
  }
  box.scrollTop = box.scrollHeight;
}

function makeBubble(m) {
  const bubble = document.createElement('div');
  bubble.className = 'bubble ' + (m.from === state.me.username ? 'me' : 'peer');
  const text = document.createElement('span');
  text.textContent = String(m.text == null ? '' : m.text);
  bubble.appendChild(text);
  if (m.from === state.me.username) {
    const tick = document.createElement('span');
    tick.className = 'ticks';
    tick.textContent = '✓';
    bubble.appendChild(tick);
  }
  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = timeOf(m.ts);
  bubble.appendChild(ts);
  return bubble;
}

function markOwnRead() {
  document.querySelectorAll('#messages .bubble.me .ticks').forEach((t) => {
    t.textContent = '✓✓';
    t.classList.add('read');
  });
}

async function loadHistory(username) {
  try {
    const res = await api(`/api/history?token=${encodeURIComponent(state.token)}&with=${encodeURIComponent(username)}`);
    if (state.current !== username) return;
    renderMessages(res.messages || []);
  } catch (e) {
    if (e.status === 401) leaveApp();
  }
}

async function onIncoming(msg) {
  const mine = msg.from === state.me.username;
  const other = mine ? msg.to : msg.from;

  let peer = peerOf(other);
  if (!mine && (!peer.name || peer.name === other)) {
    try {
      const res = await api(`/api/users?token=${encodeURIComponent(state.token)}&q=${encodeURIComponent(other)}`);
      const found = (res.users || []).find((u) => u.username === other);
      if (found) peer = found;
    } catch (e) { /* noop */ }
  }

  const chat = upsertChat(other, peer, { from: msg.from, text: msg.text, ts: msg.ts });
  if (!mine && state.current !== other) chat.unread = (chat.unread || 0) + 1;

  if (!mine && (document.hidden || !document.hasFocus() || state.current !== other)) {
    notify(peer.name || displayLogin(other), msg.text);
  }

  if (state.current === other) {
    appendBubble(msg);
    if (!mine) {
      sendTyping(false);
      sendRead(other);
    }
  }
  renderChatList();
}

function appendBubble(msg) {
  const box = $('#messages');
  const empty = box.querySelector('.center');
  if (empty) box.innerHTML = '';
  const lastSep = box.querySelector('.date-sep:last-of-type');
  const bubbles = box.querySelectorAll('.bubble');

  if (!bubbles.length || !lastSep || lastSep.dataset.day !== dayKey(msg.ts)) {
    const sep = document.createElement('div');
    sep.className = 'date-sep';
    sep.dataset.day = dayKey(msg.ts);
    sep.textContent = dayLabel(msg.ts);
    box.appendChild(sep);
  }
  box.appendChild(makeBubble(msg));
  box.scrollTop = box.scrollHeight;
}

/* ---------------- ОТПРАВКА ---------------- */

function sendMessage(text) {
  if (!state.current || !state.ws || state.ws.readyState !== 1) return;
  state.ws.send(JSON.stringify({ t: 'send', to: state.current, text }));
}

$('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#msg-input');
  const text = input.value.trim();
  if (!text) return;
  sendMessage(text);
  input.value = '';
  input.focus();
  sendTyping(false);
});

function sendTyping(isTyping) {
  if (!state.current || !state.ws || state.ws.readyState !== 1) return;
  state.ws.send(JSON.stringify({ t: 'typing', to: state.current, is: isTyping }));
}

function sendRead(from) {
  if (!state.ws || state.ws.readyState !== 1) return;
  state.ws.send(JSON.stringify({ t: 'read', from }));
}

$('#msg-input').addEventListener('input', () => {
  sendTyping(true);
  clearTimeout(state.typingTimer);
  state.typingTimer = setTimeout(() => sendTyping(false), 1800);
});

$('#search').addEventListener('input', renderChatList);
$('#back-btn').addEventListener('click', () => {
  $('#app-screen').classList.remove('show-chat');
  state.current = null;
  renderChatList();
});

/* ---------------- МОДАЛКИ ---------------- */

function openModal(id) { $(id).classList.remove('hidden'); }
function closeModal(el) { el.classList.add('hidden'); }

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.closest('.modal')));
});
document.querySelectorAll('.modal').forEach((m) => {
  m.addEventListener('click', (e) => { if (e.target === m) closeModal(m); });
});

/* ---------------- НОВЫЙ ЧАТ ---------------- */

$('#btn-new').addEventListener('click', () => {
  openModal('#modal-new');
  $('#new-search').value = '';
  $('#user-list').innerHTML = '<li class="muted empty">Начните вводить аккаунт, имя или номер</li>';
  setTimeout(() => $('#new-search').focus(), 30);
});

let searchTimer = null;
$('#new-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => searchUsers($('#new-search').value.trim()), 220);
});

async function searchUsers(q) {
  const list = $('#user-list');
  list.innerHTML = '<li class="muted empty">Поиск…</li>';
  try {
    const res = await api(`/api/users?token=${encodeURIComponent(state.token)}&q=${encodeURIComponent(q)}`);
    const users = res.users || [];
    list.innerHTML = '';
    if (!users.length) {
      list.innerHTML = '<li class="muted empty">Пользователи не найдены</li>';
      return;
    }
    for (const u of users) {
      const li = document.createElement('li');
      li.className = 'user-item';
      const av = document.createElement('div');
      av.className = 'avatar' + (u.online ? ' online' : '');
      av.textContent = initials(u.name);
      const info = document.createElement('div');
      info.className = 'info';
      const n = document.createElement('div');
      n.className = 'name';
      n.textContent = u.name;
      const l = document.createElement('div');
      l.className = 'login';
      l.textContent = displayLogin(u.username) + (u.online ? ' · в сети' : '');
      info.append(n, l);
      li.append(av, info);
      li.addEventListener('click', () => {
        closeModal($('#modal-new'));
        if (u.online) state.online.add(u.username);
        upsertChat(u.username, { username: u.username, name: u.name });
        openChat(u.username);
      });
      list.appendChild(li);
    }
  } catch (e) {
    list.innerHTML = '<li class="muted empty">Не удалось загрузить список</li>';
  }
}

/* ---------------- ПРОФИЛЬ ---------------- */

function renderProfile(user) {
  state.profile = user;
  $('#profile-title').textContent = state.profileIsSelf ? 'Мой профиль' : 'Профиль';
  $('#profile-avatar').textContent = initials(user.name || user.username);
  $('#profile-name').textContent = user.name || displayLogin(user.username);
  $('#profile-login').textContent = displayLogin(user.username);
  const status = $('#profile-status');
  if (state.profileIsSelf) {
    status.textContent = 'это вы';
    status.classList.remove('online');
  } else {
    status.textContent = user.online ? 'в сети' : 'не в сети';
    status.classList.toggle('online', !!user.online);
  }
  const bio = $('#profile-bio');
  bio.textContent = user.bio || (state.profileIsSelf ? 'Расскажите о себе в настройках профиля' : 'Без описания');
  $('#profile-view-actions').classList.toggle('hidden', state.profileIsSelf);
  $('#profile-edit').classList.toggle('hidden', !state.profileIsSelf);
  $('#profile-edit-name').value = user.name || '';
  $('#profile-edit-bio').value = user.bio || '';
}

async function openProfile(username) {
  if (!username) return;
  try {
    const res = await api(`/api/profile?token=${encodeURIComponent(state.token)}&user=${encodeURIComponent(username)}`);
    state.profileIsSelf = !!res.user.isMe || username === state.me.username;
    renderProfile(res.user);
    openModal('#modal-profile');
  } catch (e) {
    alert(e.message);
  }
}

$('#me-open').addEventListener('click', () => openProfile(state.me.username));
$('#peer-open').addEventListener('click', () => {
  if (state.current) openProfile(state.current);
});

$('#profile-save').addEventListener('click', async () => {
  const name = $('#profile-edit-name').value.trim();
  const bio = $('#profile-edit-bio').value.trim();
  if (!name) {
    alert('Имя не может быть пустым');
    return;
  }
  try {
    const res = await api('/api/profile', { token: state.token, name, bio });
    state.me = Object.assign(state.me, res.user);
    renderMe();
    if (state.profile) renderProfile(Object.assign(state.profile, res.user, { isMe: true }));
    const chat = state.chats.get(state.me.username);
    if (chat) chat.peer = Object.assign(chat.peer, res.user);
    renderChatList();
  } catch (e) {
    alert(e.message);
  }
});

$('#profile-write').addEventListener('click', () => {
  closeModal($('#modal-profile'));
  if (state.profile) openChat(state.profile.username);
});

$('#profile-call').addEventListener('click', () => {
  closeModal($('#modal-profile'));
  if (state.profile) {
    if (state.current !== state.profile.username) openChat(state.profile.username);
    setTimeout(() => startCall(state.profile.username), 250);
  }
});

/* ---------------- НАСТРОЙКИ ---------------- */

$('#btn-settings').addEventListener('click', async () => {
  $('#set-server').value = state.base === DEFAULT_BASE ? '' : state.base;
  $('#set-notify').checked = notificationsEnabled();
  renderMe();
  if (window.miloBridge) {
    try {
      const on = await window.miloBridge.getAutostart();
      $('#set-autostart').checked = !!on;
    } catch (e) { /* noop */ }
    try {
      $('#about-version').textContent = await window.miloBridge.getVersion();
    } catch (e) { /* noop */ }
  } else {
    $('#set-autostart').disabled = true;
    $('#about-version').textContent = '1.3.0';
  }
  openModal('#modal-settings');
});

$('#set-server-save').addEventListener('click', () => {
  if (saveServer($('#set-server').value)) location.reload();
});

$('#set-edit-profile').addEventListener('click', () => {
  closeModal($('#modal-settings'));
  openProfile(state.me.username);
});

$('#set-notify').addEventListener('change', (e) => {
  setNotifyPreference(e.target.checked);
});

$('#set-autostart').addEventListener('change', async (e) => {
  if (!window.miloBridge) return;
  const on = await window.miloBridge.setAutostart(e.target.checked);
  e.target.checked = !!on;
});

$('#set-test').addEventListener('click', () => {
  notify('Milo', 'Уведомления работают: так приходят сообщения и звонки');
  $('#set-test').textContent = 'Уведомление отправлено';
  setTimeout(() => { $('#set-test').textContent = 'Проверить уведомление'; }, 2000);
});

$('#set-logout').addEventListener('click', () => {
  closeModal($('#modal-settings'));
  leaveApp();
});

/* ---------------- ЗВОНКИ ---------------- */

let ringCtx = null;
let ringTimer = null;

function beep(freq, dur, gain) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    ringCtx = ringCtx || new Ctx();
    const osc = ringCtx.createOscillator();
    const g = ringCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    g.gain.value = gain;
    osc.connect(g);
    g.connect(ringCtx.destination);
    osc.start();
    osc.stop(ringCtx.currentTime + dur);
  } catch (e) { /* noop */ }
}

function startRing() {
  if (ringTimer) return;
  const ring = () => { beep(880, 0.28, 0.07); setTimeout(() => beep(660, 0.28, 0.06), 380); };
  ring();
  ringTimer = setInterval(ring, 1600);
}

function stopRing() {
  if (ringTimer) {
    clearInterval(ringTimer);
    ringTimer = null;
  }
}

function callOverlay(show) {
  $('#call-overlay').classList.toggle('hidden', !show);
}

function setCallStatus(text) {
  $('#call-status').textContent = text;
}

function renderCallUI(mode) {
  const incoming = mode === 'incoming';
  const active = mode === 'active';
  $('#call-accept').classList.toggle('hidden', !incoming);
  $('#call-decline').classList.toggle('hidden', !incoming);
  $('#call-hangup').classList.toggle('hidden', incoming);
  $('#call-mute').classList.toggle('hidden', !active);
}

function openCallWindow(peer, status) {
  $('#call-avatar').textContent = initials(peer.name || peer.username);
  $('#call-name').textContent = peer.name || displayLogin(peer.username);
  setCallStatus(status);
  callOverlay(true);
}

function sendTo(to, payload) {
  if (!state.ws || state.ws.readyState !== 1) return;
  state.ws.send(JSON.stringify(Object.assign({ t: 'call', to }, payload)));
}

function makePc(stream) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  stream.getTracks().forEach((track) => pc.addTrack(track, stream));
  pc.onicecandidate = (e) => {
    if (e.candidate && state.call) {
      sendTo(state.call.peer.username, {
        callId: state.call.id,
        kind: 'ice',
        candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate,
      });
    }
  };
  pc.ontrack = (e) => {
    const audio = $('#remote-audio');
    audio.srcObject = e.streams[0];
    audio.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    if (!state.call) return;
    const st = pc.connectionState;
    if (st === 'connected') {
      state.call.active = true;
      stopRing();
      clearTimeout(state.call.noAnswer);
      renderCallUI('active');
      startCallTimer();
    } else if (st === 'failed') {
      setCallStatus('Связь потеряна');
      setTimeout(() => endCall(true), 800);
    }
  };
  return pc;
}

function startCallTimer() {
  if (!state.call) return;
  state.call.startedAt = state.call.startedAt || Date.now();
  clearInterval(state.call.timer);
  state.call.timer = setInterval(() => {
    if (!state.call) return;
    setCallStatus(duration(Date.now() - state.call.startedAt));
  }, 500);
  setCallStatus('00:00');
}

async function startCall(username) {
  if (!username || !state.ws || state.ws.readyState !== 1) return;
  if (state.call) return;
  const peer = peerOf(username);
  state.call = {
    id: Math.random().toString(36).slice(2),
    peer,
    role: 'caller',
    pc: null,
    stream: null,
    pendingOffer: null,
    queue: [],
    active: false,
    startedAt: 0,
    timer: null,
    noAnswer: null,
  };
  renderCallUI('outgoing');
  openCallWindow(peer, 'Вызов…');
  startRing();

  state.call.noAnswer = setTimeout(() => {
    if (state.call && !state.call.active) endCall(true, 'Нет ответа');
  }, 45000);

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!state.call) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    state.call.stream = stream;
    const pc = makePc(stream);
    state.call.pc = pc;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendTo(peer.username, { callId: state.call.id, kind: 'offer', sdp: pc.localDescription });
  } catch (e) {
    console.warn('call error', e);
    endCall(false, 'Нет доступа к микрофону');
  }
}

function onCallSignal(msg) {
  if (msg.kind === 'offer') {
    if (state.call) {
      sendTo(msg.from, { callId: msg.callId, kind: 'reject' });
      return;
    }
    state.call = {
      id: msg.callId,
      peer: peerOf(msg.from),
      role: 'callee',
      pc: null,
      stream: null,
      pendingOffer: msg.sdp,
      queue: [],
      active: false,
      startedAt: 0,
      timer: null,
      noAnswer: null,
    };
    renderCallUI('incoming');
    openCallWindow(state.call.peer, 'Входящий звонок');
    notify('Входящий звонок', state.call.peer.name || displayLogin(msg.from));
    startRing();
    return;
  }

  if (!state.call) return;
  if (msg.callId && state.call.id && msg.callId !== state.call.id) return;

  if (msg.kind === 'answer') {
    if (state.call.pc) {
      state.call.pc.setRemoteDescription(msg.sdp).then(flushCandidates).catch(() => {});
      setCallStatus('Соединение…');
      stopRing();
    }
    return;
  }
  if (msg.kind === 'ice') {
    if (!msg.candidate) return;
    if (state.call.pc && state.call.pc.remoteDescription) {
      state.call.pc.addIceCandidate(msg.candidate).catch(() => {});
    } else {
      state.call.queue.push(msg.candidate);
    }
    return;
  }
  if (msg.kind === 'hangup') {
    endCall(false, 'Звонок завершён');
    return;
  }
  if (msg.kind === 'reject') {
    endCall(false, 'Звонок отклонён');
  }
}

function flushCandidates() {
  if (!state.call || !state.call.pc) return;
  const queue = state.call.queue.splice(0);
  queue.forEach((c) => state.call.pc.addIceCandidate(c).catch(() => {}));
}

async function acceptCall() {
  const c = state.call;
  if (!c || !c.pendingOffer) return;
  setCallStatus('Соединение…');
  renderCallUI('outgoing');
  stopRing();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    c.stream = stream;
    const pc = makePc(stream);
    c.pc = pc;
    await pc.setRemoteDescription(c.pendingOffer);
    c.pendingOffer = null;
    flushCandidates();
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendTo(c.peer.username, { callId: c.id, kind: 'answer', sdp: pc.localDescription });
  } catch (e) {
    endCall(true, 'Нет доступа к микрофону');
  }
}

function endCall(notifyHangup, statusText) {
  const c = state.call;
  if (!c) return;
  stopRing();
  clearTimeout(c.noAnswer);
  if (notifyHangup) sendTo(c.peer.username, { callId: c.id, kind: 'hangup' });
  if (c.stream) c.stream.getTracks().forEach((t) => t.stop());
  if (c.pc) {
    try { c.pc.close(); } catch (e) { /* noop */ }
  }
  clearInterval(c.timer);
  $('#remote-audio').srcObject = null;
  state.call = null;
  $('#call-mute').classList.remove('off');
  $('#call-mute').textContent = 'Микрофон';

  if (statusText) {
    setCallStatus(statusText);
    setTimeout(() => {
      if (!state.call) callOverlay(false);
    }, 1300);
  } else {
    callOverlay(false);
  }
}

$('#btn-call').addEventListener('click', () => {
  if (!state.current || state.call) return;
  startCall(state.current);
});

$('#call-accept').addEventListener('click', acceptCall);
$('#call-decline').addEventListener('click', () => endCall(true, 'Звонок отклонён'));
$('#call-hangup').addEventListener('click', () => endCall(true, 'Звонок завершён'));

$('#call-mute').addEventListener('click', () => {
  if (!state.call || !state.call.stream) return;
  const track = state.call.stream.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $('#call-mute').classList.toggle('off', !track.enabled);
  $('#call-mute').textContent = track.enabled ? 'Микрофон' : 'Микрофон выкл.';
});

/* ---------------- СТАРТ ---------------- */

async function boot() {
  const qServer = new URLSearchParams(location.search).get('server');
  if (qServer) {
    const base = normalizeBase(qServer);
    if (base) localStorage.setItem('milo_base', base);
  }
  const stored = localStorage.getItem('milo_base') || '';
  const normalized = normalizeBase(stored);
  if (stored && !normalized) localStorage.removeItem('milo_base');
  state.base = normalized || DEFAULT_BASE;
  renderServerLine();

  setAuthMode('login');
  let token = localStorage.getItem('milo_token') || '';
  if (!token) {
    // Переносим сессию предыдущей версии, чтобы вход не потерялся.
    token = localStorage.getItem('milo_token:' + location.origin) || '';
  }
  state.token = token;
  if (!token) return;
  try {
    const res = await api('/api/me', { token });
    state.me = res.me;
    localStorage.setItem('milo_token', token);
    enterApp();
  } catch (e) {
    localStorage.removeItem('milo_token');
    state.token = '';
  }
}

boot();