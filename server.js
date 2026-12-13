'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');

/* =========================================================
   Milo — встроенный сервер мессенджера
   Хранит аккаунты, сессии и историю сообщений локально.
   ========================================================= */

class MiloServer {
  constructor({ dataDir, port, host = '0.0.0.0' }) {
    this.port = port;
    this.host = host;
    this.dataFile = path.join(dataDir, 'milo-data.json');
    this.data = { users: {}, sessions: {}, conversations: {} };
    this.sockets = new Map(); // username -> Set<ws>
    this.pendingCodes = new Map(); // phone -> { code, expires, sentAt, attempts }
    this.lastSent = new Map(); // phone -> timestamp последней отправки
    this.pendingCalls = new Map(); // username -> { msg, timer }
    this.smsruApiId = process.env.MILO_SMSRU_API_ID || '';
    this.publicUrl = process.env.MILO_PUBLIC_URL || '';
    this.databaseUrl = process.env.DATABASE_URL || '';
    this.db = null;
    this.saveTimer = null;
    if (!this.databaseUrl) this.load();
    this.httpServer = http.createServer((req, res) => this.onHttp(req, res));
    this.wss = new WebSocketServer({ server: this.httpServer });
    this.wss.on('connection', (ws, req) => this.onWs(ws, req));
  }

  async init() {
    if (!this.databaseUrl) return;
    try {
      const { Pool } = require('pg');
      const local = /localhost|127\.0\.0\.1/.test(this.databaseUrl);
      this.db = new Pool({
        connectionString: this.databaseUrl,
        ssl: local ? false : { rejectUnauthorized: false },
        connectionTimeoutMillis: 8000,
      });
      await this.db.query(
        'CREATE TABLE IF NOT EXISTS milo_state (id integer PRIMARY KEY, data jsonb NOT NULL)'
      );
      const res = await this.db.query('SELECT data FROM milo_state WHERE id = 1');
      if (res.rows.length) {
        this.data = Object.assign(this.data, res.rows[0].data);
      } else {
        await this.db.query('INSERT INTO milo_state (id, data) VALUES (1, $1::jsonb)', [JSON.stringify(this.data)]);
      }
    } catch (e) {
      console.error('Не удалось подключить базу:', e.message);
      if (this.db) {
        try { await this.db.end(); } catch (err) { /* noop */ }
      }
      this.db = null;
      this.databaseUrl = '';
      this.load();
      throw e;
    }
  }

  load() {
    try {
      if (fs.existsSync(this.dataFile)) {
        const raw = JSON.parse(fs.readFileSync(this.dataFile, 'utf8'));
        this.data = Object.assign(this.data, raw);
      }
    } catch (e) {
      console.error('Не удалось прочитать данные:', e.message);
    }
  }

  save() {
    if (this.db) {
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => {
        this.db.query(
          'INSERT INTO milo_state (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET data = $1::jsonb',
          [JSON.stringify(this.data)]
        ).catch((e) => console.error('DB save:', e.message));
      }, 200);
      return;
    }
    try {
      const tmp = this.dataFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.dataFile);
    } catch (e) {
      console.error('Не удалось сохранить данные:', e.message);
    }
  }

  deriveKey(password, salt) {
    return crypto.scryptSync(String(password), salt, 64).toString('hex');
  }

  hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    return salt + ':' + this.deriveKey(password, salt);
  }

  verifyPassword(password, stored) {
    if (!stored || !stored.includes(':')) return false;
    const [salt, hash] = stored.split(':');
    return this.deriveKey(password, salt) === hash;
  }

  createSession(username) {
    const token = crypto.randomBytes(24).toString('hex');
    this.data.sessions[token] = {
      username,
      createdAt: Date.now(),
    };
    this.save();
    return token;
  }

  /* ---------------- REST API ---------------- */

  sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  serveStatic(res, urlPath) {
    const base = path.join(__dirname, 'renderer');
    let relPath = urlPath.split('?')[0];
    if (relPath === '/' || relPath === '') relPath = '/index.html';
    const file = path.resolve(base, '.' + relPath);
    if (!file.startsWith(base)) {
      res.writeHead(403); res.end('Forbidden');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.ico': 'image/x-icon',
      '.svg': 'image/svg+xml',
    };
    fs.readFile(file, (err, buf) => {
      if (err) {
        res.writeHead(404); res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': types[ext] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    });
  }

  readBody(req) {
    return new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => { data += c; if (data.length > 2e6) req.destroy(); });
      req.on('end', () => {
        try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); }
      });
      req.on('error', () => resolve({}));
    });
  }

  async onHttp(req, res) {
    const rawUrl = req.url || '/';
    const method = req.method || 'GET';
    const parsed = new URL(rawUrl, 'http://localhost');

    if (method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      res.end();
      return;
    }

    // Статика: загружаем интерфейс из встроенного сервера.
    if (method === 'GET' && !parsed.pathname.startsWith('/api/')) {
      this.serveStatic(res, rawUrl);
      return;
    }

    if (parsed.pathname === '/api/register' && method === 'POST') {
      const b = await this.readBody(req);
      return this.register(res, b);
    }
    if (parsed.pathname === '/api/login' && method === 'POST') {
      const b = await this.readBody(req);
      return this.login(res, b);
    }
    if (parsed.pathname === '/api/me' && method === 'POST') {
      const b = await this.readBody(req);
      return this.me(res, b);
    }
    if (parsed.pathname === '/api/request-code' && method === 'POST') {
      const b = await this.readBody(req);
      return this.requestCode(res, b);
    }
    if (parsed.pathname === '/api/verify-code' && method === 'POST') {
      const b = await this.readBody(req);
      return this.verifyCode(res, b);
    }

    if (parsed.pathname === '/api/profile' && method === 'POST') {
      const b = await this.readBody(req);
      const s = this.data.sessions[String(b.token || '')];
      if (!s || !this.data.users[s.username]) {
        return this.sendJson(res, 401, { error: 'Требуется вход' });
      }
      const me = this.data.users[s.username];
      const name = String(b.name == null ? me.name : b.name).trim().slice(0, 40);
      const bio = String(b.bio == null ? (me.bio || '') : b.bio).trim().slice(0, 140);
      if (!name) return this.sendJson(res, 400, { error: 'Имя не может быть пустым' });
      me.name = name;
      me.bio = bio;
      this.save();
      this.broadcastProfile(s.username);
      return this.sendJson(res, 200, { user: this.publicUser(s.username) });
    }

    const token = parsed.searchParams.get('token') || '';
    const sess = this.data.sessions[token];

    if (parsed.pathname === '/api/server') {
      return this.sendJson(res, 200, {
        name: 'Milo',
        port: this.port,
        addresses: this.lanAddresses(),
        publicUrl: this.publicUrl,
        smsMode: this.smsruApiId ? 'smsru' : 'demo',
      });
    }

    if (!sess || !this.data.users[sess.username]) {
      return this.sendJson(res, 401, { error: 'Требуется вход' });
    }

    if (parsed.pathname === '/api/profile' && method === 'GET') {
      const target = parsed.searchParams.get('user') || sess.username;
      const u = this.data.users[target];
      if (!u) return this.sendJson(res, 404, { error: 'Пользователь не найден' });
      return this.sendJson(res, 200, {
        user: Object.assign(this.publicUser(target), {
          online: this.sockets.has(target),
          isMe: target === sess.username,
        }),
      });
    }

    if (parsed.pathname === '/api/users') {
      const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
      const me = sess.username;
      const list = Object.values(this.data.users)
        .filter((u) => u.username !== me)
        .filter((u) => !q || u.username.includes(q) || u.name.toLowerCase().includes(q))
        .slice(0, 30)
        .map((u) => ({ username: u.username, name: u.name, online: this.sockets.has(u.username) }));
      return this.sendJson(res, 200, { users: list });
    }

    if (parsed.pathname === '/api/history') {
      const me = sess.username;
      const withUser = (parsed.searchParams.get('with') || '').toLowerCase();
      const convId = [me, withUser].sort().join(':');
      const conv = this.data.conversations[convId];
      return this.sendJson(res, 200, {
        messages: conv ? conv.messages.slice(-300) : [],
      });
    }

    this.sendJson(res, 404, { error: 'Не найдено' });
  }

  lanAddresses() {
    const out = [];
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net.family === 'IPv4' && !net.internal) out.push(net.address);
      }
    }
    return out;
  }

  normalizeLogin(value) {
    return String(value || '')
      .trim()
      .replace(/^@/, '')
      .replace(/[^\p{L}\p{N}_.]/gu, '')
      .toLowerCase();
  }

  normalizePhone(value) {
    let digits = String(value || '').replace(/\D/g, '');
    if (digits.length === 10) digits = '7' + digits;
    if (digits.length === 11 && digits[0] === '8') digits = '7' + digits.slice(1);
    return digits;
  }

  normalizeAccount(value) {
    const raw = String(value || '').trim();
    const onlyPhoneChars = raw.replace(/[\d\s()+.-]/g, '').length === 0;
    const digits = raw.replace(/\D/g, '');
    if (onlyPhoneChars && digits.length >= 10) return this.normalizePhone(raw);
    return this.normalizeLogin(raw);
  }

  async requestCode(res, b) {
    const phone = this.normalizePhone(b.phone);
    if (phone.length !== 11 || phone[0] !== '7') {
      return this.sendJson(res, 400, { error: 'Введите номер в формате +7 999 123-45-67' });
    }

    const prev = this.lastSent.get(phone) || 0;
    if (Date.now() - prev < 45000) {
      const wait = Math.ceil((45000 - (Date.now() - prev)) / 1000);
      return this.sendJson(res, 429, { error: `Код уже отправлен. Повторите через ${wait} с` });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    this.lastSent.set(phone, Date.now());
    this.pendingCodes.set(phone, {
      code,
      expires: Date.now() + 5 * 60 * 1000,
      sentAt: Date.now(),
      attempts: 0,
    });

    const isNew = !this.data.users[phone];
    const sms = this.smsruApiId ? await this.sendSms(phone, code) : { ok: true, demo: true };
    if (!sms.ok) {
      return this.sendJson(res, 502, { error: 'Не удалось отправить СМС. Проверьте ключ SMS.ru' });
    }

    // Если номер уже авторизован на каком-то устройстве — код придёт пушем.
    this.deliverTo(phone, { t: 'code', phone, code });

    this.sendJson(res, 200, {
      ok: true,
      mode: isNew ? 'register' : 'login',
      smsMode: this.smsruApiId ? 'smsru' : 'demo',
      demoCode: sms.demo ? code : undefined,
    });
  }

  async sendSms(phone, code) {
    const text = `Milo: код входа ${code}. Никому не сообщайте.`;
    const url = 'https://sms.ru/sms/send?api_id=' + encodeURIComponent(this.smsruApiId) +
      '&to=' + encodeURIComponent(phone) +
      '&msg=' + encodeURIComponent(text) + '&json=1';
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      const r = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      const data = await r.json().catch(() => ({}));
      const status = data && data.status;
      if (status === 'OK' && data.sms && data.sms[phone] && data.sms[phone].status === 'OK') {
        return { ok: true, demo: false };
      }
      console.error('SMS.ru:', JSON.stringify(data));
      return { ok: false };
    } catch (e) {
      console.error('SMS.ru error:', e.message);
      return { ok: false };
    }
  }

  verifyCode(res, b) {
    const phone = this.normalizePhone(b.phone);
    const code = String(b.code || '').replace(/\D/g, '');
    const entry = this.pendingCodes.get(phone);

    if (!entry || entry.expires < Date.now()) {
      this.pendingCodes.delete(phone);
      return this.sendJson(res, 400, { error: 'Код истёк. Запросите новый' });
    }
    if (entry.attempts >= 5) {
      this.pendingCodes.delete(phone);
      return this.sendJson(res, 429, { error: 'Слишком много попыток. Запросите новый код' });
    }
    entry.attempts++;

    if (code !== entry.code) {
      return this.sendJson(res, 401, { error: 'Неверный код' });
    }
    this.pendingCodes.delete(phone);

    let user = this.data.users[phone];
    if (!user) {
      const name = String(b.name || '').trim().slice(0, 40);
      if (!name) {
        return this.sendJson(res, 400, { error: 'Укажите имя', needsName: true });
      }
      user = {
        username: phone,
        phone,
        name,
        passHash: '',
        createdAt: Date.now(),
      };
      this.data.users[phone] = user;
      this.save();
    }

    const token = this.createSession(phone);
    this.sendJson(res, 200, { token, me: this.publicUser(phone) });
  }

  register(res, b) {
    const username = this.normalizeAccount(b.username);
    const name = String(b.name || '').trim().slice(0, 40);
    const password = String(b.password || '');
    const bio = String(b.bio || '').trim().slice(0, 140);

    if (!username || username.length < 3) {
      return this.sendJson(res, 400, { error: 'Аккаунт должен содержать минимум 3 символа' });
    }
    if (!name) return this.sendJson(res, 400, { error: 'Укажите имя' });
    if (password.length < 4) return this.sendJson(res, 400, { error: 'Пароль минимум 4 символа' });
    if (this.data.users[username]) {
      return this.sendJson(res, 409, { error: 'Аккаунт уже существует' });
    }
    this.data.users[username] = {
      username,
      phone: username.length === 11 && username[0] === '7' ? username : '',
      name,
      bio,
      passHash: this.hashPassword(password),
      createdAt: Date.now(),
    };
    this.save();
    const token = this.createSession(username);
    this.sendJson(res, 200, { token, me: this.publicUser(username) });
  }

  login(res, b) {
    const username = this.normalizeAccount(b.username);
    const password = String(b.password || '');
    const user = this.data.users[username];
    if (!user) {
      return this.sendJson(res, 401, { error: 'Неверный аккаунт или пароль' });
    }
    if (!user.passHash) {
      // Аккаунт, созданный по коду, получает пароль при первом входе.
      if (password.length < 4) {
        return this.sendJson(res, 400, { error: 'Придумайте пароль минимум 4 символа' });
      }
      user.passHash = this.hashPassword(password);
      this.save();
    } else if (!this.verifyPassword(password, user.passHash)) {
      return this.sendJson(res, 401, { error: 'Неверный аккаунт или пароль' });
    }
    const token = this.createSession(username);
    this.sendJson(res, 200, { token, me: this.publicUser(username) });
  }

  me(res, b) {
    const token = String(b.token || '');
    const sess = this.data.sessions[token];
    if (!sess || !this.data.users[sess.username]) {
      return this.sendJson(res, 401, { error: 'Сессия недействительна' });
    }
    this.sendJson(res, 200, { me: this.publicUser(sess.username) });
  }

  publicUser(username) {
    const u = this.data.users[username];
    if (!u) return null;
    return {
      username: u.username,
      name: u.name,
      bio: u.bio || '',
      phone: u.phone || '',
    };
  }

  /* ---------------- WebSocket ---------------- */

  onWs(ws, req) {
    ws.isAlive = true;
    ws.username = null;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (buf) => this.onWsMessage(ws, buf.toString()));
    ws.on('close', () => this.onWsClose(ws));
  }

  onWsMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    const t = msg.t;

    if (t === 'auth') {
      const sess = this.data.sessions[String(msg.token || '')];
      if (!sess || !this.data.users[sess.username]) {
        ws.send(JSON.stringify({ t: 'auth_error' }));
        return;
      }
      ws.username = sess.username;
      if (!this.sockets.has(sess.username)) this.sockets.set(sess.username, new Set());
      this.sockets.get(sess.username).add(ws);
      // Статус онлайн
      this.broadcastPresence(sess.username, true);
      // Отдать клиенту начальные данные
      ws.send(JSON.stringify({
        t: 'hello',
        chats: this.chatsFor(sess.username),
        online: this.onlineUsers(),
      }));
      // Если звонили, пока пользователь был не в сети, — звонок придёт сейчас.
      const pending = this.pendingCalls.get(sess.username);
      if (pending) {
        this.pendingCalls.delete(sess.username);
        clearTimeout(pending.timer);
        this.deliverTo(sess.username, pending.msg);
      }
      return;
    }

    if (t === 'send') {
      if (!ws.username) return;
      const text = String(msg.text || '').slice(0, 4000).trim();
      if (!text) return;
      const to = String(msg.to || '').trim().toLowerCase();
      const me = ws.username;
      if (!this.data.users[to]) {
        ws.send(JSON.stringify({ t: 'error', error: 'Пользователь не найден' }));
        return;
      }
      const stamp = Date.now();
      const convId = [me, to].sort().join(':');
      this.data.conversations[convId] = this.data.conversations[convId] || { id: convId, a: me, b: to, messages: [] };
      this.data.conversations[convId].messages.push({ from: me, to, text, ts: stamp });
      this.save();
      const payload = { t: 'message', from: me, text, ts: stamp, to };
      this.deliverTo(to, payload);
      this.deliverTo(me, payload);
      return;
    }

    if (t === 'typing') {
      if (!ws.username) return;
      const to = String(msg.to || '');
      this.deliverTo(to, { t: 'typing', from: ws.username, is: !!msg.is, to });
      return;
    }

    if (t === 'read') {
      if (!ws.username) return;
      const from = String(msg.from || '');
      this.deliverTo(from, { t: 'read', by: ws.username });
      return;
    }

    if (t === 'call') {
      if (!ws.username) return;
      const to = String(msg.to || '').trim().toLowerCase();
      if (!to || to === ws.username) return;
      const kind = String(msg.kind || '');
      if (!['offer', 'answer', 'ice', 'hangup', 'reject'].includes(kind)) return;

      const peers = this.sockets.get(to);
      if (kind === 'offer' && (!peers || peers.size === 0)) {
        const payload = {
          t: 'call',
          kind,
          callId: String(msg.callId || ''),
          from: ws.username,
          sdp: msg.sdp || null,
          candidate: null,
        };
        const prev = this.pendingCalls.get(to);
        if (prev) clearTimeout(prev.timer);
        const timer = setTimeout(() => {
          const cur = this.pendingCalls.get(to);
          if (cur && cur.msg.callId === payload.callId) this.pendingCalls.delete(to);
        }, 60000);
        if (timer.unref) timer.unref();
        this.pendingCalls.set(to, { msg: payload, timer });
        return;
      }
      this.deliverTo(to, {
        t: 'call',
        kind,
        callId: String(msg.callId || ''),
        from: ws.username,
        sdp: msg.sdp || null,
        candidate: msg.candidate || null,
      });
      return;
    }
  }

  onWsClose(ws) {
    if (ws.username) {
      const s = this.sockets.get(ws.username);
      if (s) {
        s.delete(ws);
        if (s.size === 0) {
          this.sockets.delete(ws.username);
          this.broadcastPresence(ws.username, false);
        }
      }
    }
  }

  deliverTo(username, payload) {
    const s = this.sockets.get(username);
    if (!s) return;
    const data = JSON.stringify(payload);
    for (const ws of s) {
      if (ws.readyState === 1) ws.send(data);
    }
  }

  broadcastProfile(username) {
    const data = JSON.stringify({ t: 'profile', user: this.publicUser(username) });
    for (const set of this.sockets.values()) {
      for (const ws of set) if (ws.readyState === 1) ws.send(data);
    }
  }

  broadcastPresence(username, online) {
    this.deliverTo(username, { t: 'self_status', online });
    // Уведомить всех остальных
    const data = JSON.stringify({ t: 'status', user: username, online });
    for (const [u, set] of this.sockets) {
      if (u === username) continue;
      for (const ws of set) if (ws.readyState === 1) ws.send(data);
    }
  }

  onlineUsers() {
    return Array.from(this.sockets.keys());
  }

  chatsFor(username) {
    const chats = [];
    for (const conv of Object.values(this.data.conversations)) {
      if (conv.a !== username && conv.b !== username) continue;
      const other = conv.a === username ? conv.b : conv.a;
      const last = conv.messages[conv.messages.length - 1];
      chats.push({
        id: conv.id,
        with: other,
        peer: this.publicUser(other),
        lastMessage: last ? last : null,
        messageCount: conv.messages.length,
      });
    }
    // Сортировка: последняя активность сверху
    chats.sort((x, y) => {
      const tx = x.lastMessage ? x.lastMessage.ts : 0;
      const ty = y.lastMessage ? y.lastMessage.ts : 0;
      return ty - tx;
    });
    return chats;
  }

  start() {
    this.httpServer.listen(this.port, this.host, () => {
      console.log(`Milo server: http://127.0.0.1:${this.port}`);
    });
    const timer = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch (e) { /* noop */ }
      }
    }, 30000);
    timer.unref();
  }
}

module.exports = MiloServer;