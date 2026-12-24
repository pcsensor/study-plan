#!/usr/bin/env node
'use strict';

/*
 * BSP 九周冲刺计划 —— 私有部署服务端（零依赖，Node.js >= 18）
 *
 * 功能：
 *   - 登录 / 退出（单账号，scrypt 密码哈希 + HMAC 签名会话 Cookie）
 *   - 学习进度云端保存（data/state.json，原子写入 + 上一版备份）
 *   - 多设备同步：乐观锁（rev）+ SSE 实时推送 + 轮询兜底
 *
 * 启动前请先运行 `npm run setup` 生成 .env（账号、密码哈希、会话密钥）。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;

/* ---------- 读取 .env（不覆盖已有的环境变量） ---------- */
function loadEnvFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'"))) {
      v = v.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnvFile(path.join(ROOT, '.env'));

/* ---------- 配置 ---------- */
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const BACKUP_FILE = STATE_FILE + '.bak';
const PLAN_FILE = path.join(ROOT, 'bsp-linux-plan.html');
const LOGIN_FILE = path.join(ROOT, 'public', 'login.html');
const AUTH_USERNAME = process.env.AUTH_USERNAME || 'admin';
const AUTH_PASSWORD_HASH = process.env.AUTH_PASSWORD_HASH || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const SESSION_TTL_MS = Math.max(1, Number(process.env.SESSION_TTL_DAYS) || 30) * 86400000;
const COOKIE_NAME = 'bsp_session';
const COOKIE_SECURE_MODE = String(process.env.COOKIE_SECURE || 'auto').toLowerCase(); // auto | true | false
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true';
const MAX_BODY = 1024 * 1024;        // 进度数据上限 1 MB
const MAX_LOGIN_BODY = 8 * 1024;     // 登录请求上限 8 KB

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;

/* ---------- 启动前检查配置 ---------- */
function configError(msg) {
  console.error('\n[启动失败] ' + msg + '\n');
  console.error('请先在项目目录运行：  npm run setup   （或 node scripts/setup.mjs）');
  console.error('它会引导你设置登录用户名、密码，并生成 .env 配置文件。\n');
  process.exit(1);
}

if (!AUTH_PASSWORD_HASH) configError('缺少 AUTH_PASSWORD_HASH。');
if (!/^scrypt:\d+:\d+:\d+:[0-9a-f]+:[0-9a-f]+$/.test(AUTH_PASSWORD_HASH)) {
  configError('AUTH_PASSWORD_HASH 格式不正确（应为 scrypt:N:r:p:salt:hash）。');
}
if (!SESSION_SECRET || SESSION_SECRET.length < 32) configError('缺少 SESSION_SECRET 或长度不足 32 个字符。');
if (!fs.existsSync(PLAN_FILE)) configError('找不到 bsp-linux-plan.html。');
if (!fs.existsSync(LOGIN_FILE)) configError('找不到 public/login.html。');

/* ---------- 小工具 ---------- */
function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function safeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function verifyPassword(password, stored) {
  const parts = String(stored).split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (N < 1024 || N > 1048576 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (!salt.length || !expected.length) return false;
  const maxmem = Math.max(64 * 1024 * 1024, 256 * N * r + 1024 * 1024);
  let actual;
  try {
    actual = crypto.scryptSync(String(password), salt, expected.length, { N, r, p, maxmem });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function parseCookies(header) {
  const out = Object.create(null);
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    if (k) out[k] = part.slice(i + 1).trim();
  });
  return out;
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string') {
      // 只信任最近一层反向代理追加的地址（最后一项），避免客户端伪造 X-Forwarded-For 绕过登录限流
      const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1].slice(0, 64);
    }
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function isSecureRequest(req) {
  if (COOKIE_SECURE_MODE === 'true' || COOKIE_SECURE_MODE === '1') return true;
  if (COOKIE_SECURE_MODE === 'false' || COOKIE_SECURE_MODE === '0') return false;
  if (req.socket && req.socket.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function safeNext(next) {
  if (typeof next !== 'string') return '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  if (next === '/login' || next.startsWith('/login?') || next.startsWith('/login/')) return '/';
  if (/[\r\n]/.test(next)) return '/';
  return next;
}

/* ---------- 状态数据（服务器端校验 + 清洗） ---------- */
function emptyState() {
  return { checks: {}, logs: {}, theme: 'auto' };
}

function sanitizeState(raw) {
  const out = emptyState();
  if (!raw || typeof raw !== 'object') return out;

  if (raw.checks && typeof raw.checks === 'object' && !Array.isArray(raw.checks)) {
    let n = 0;
    for (const k of Object.keys(raw.checks)) {
      if (n >= 5000) break;
      if (typeof k !== 'string' || k.length < 1 || k.length > 40) continue;
      if (raw.checks[k]) { out.checks[k] = 1; n++; }
    }
  }

  if (raw.logs && typeof raw.logs === 'object' && !Array.isArray(raw.logs)) {
    let n = 0;
    for (const id of Object.keys(raw.logs)) {
      if (n >= 2000) break;
      const l = raw.logs[id];
      if (typeof id !== 'string' || id.length < 1 || id.length > 40 || !l || typeof l !== 'object') continue;
      let h = Number(l.h);
      if (!Number.isFinite(h) || h < 0 || h > 24) h = 0;
      let c = Number(l.c);
      if (!Number.isFinite(c) || c < 0 || c > 5) c = 0;
      const note = typeof l.note === 'string' ? l.note.slice(0, 2000) : '';
      h = Math.round(h * 10) / 10;
      c = Math.round(c);
      if (h === 0 && c === 0 && note === '') continue;
      const ts = Number(l.ts);
      out.logs[id] = { h, c, note, ts: Number.isFinite(ts) ? ts : 0 };
      n++;
    }
  }

  if (raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'auto') out.theme = raw.theme;
  return out;
}

function sameChecks(a, b) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i] || !!a[ka[i]] !== !!b[kb[i]]) return false;
  }
  return true;
}

function sameLogs(a, b) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return false;
    const x = a[ka[i]];
    const y = b[kb[i]];
    if (x.h !== y.h || x.c !== y.c || x.note !== y.note || x.ts !== y.ts) return false;
  }
  return true;
}

function sameState(a, b) {
  return a.theme === b.theme && sameChecks(a.checks, b.checks) && sameLogs(a.logs, b.logs);
}

/* ---------- 进度文件读写 ---------- */
let store = { rev: 0, updatedAt: null, state: emptyState() };

function parseStore(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const rev = Number.isInteger(obj.rev) && obj.rev >= 0 ? obj.rev : 0;
  const updatedAt = typeof obj.updatedAt === 'string' ? obj.updatedAt : null;
  return { rev, updatedAt, state: sanitizeState(obj.state !== undefined ? obj.state : obj) };
}

function writeStoreFile(data) {
  const json = JSON.stringify(data, null, 2);
  const tmp = STATE_FILE + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.copyFileSync(STATE_FILE, BACKUP_FILE);
  } catch (e) {
    if (e.code !== 'ENOENT') { try { fs.unlinkSync(tmp); } catch {} throw e; }
  }
  fs.renameSync(tmp, STATE_FILE);
}

function loadStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  let text = null;
  try {
    text = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (text === null) {
    store = { rev: 0, updatedAt: null, state: emptyState() };
    writeStoreFile(store);
    return;
  }
  try {
    const raw = JSON.parse(text);
    store = parseStore(raw);
    return;
  } catch (e) {
    console.error('[警告] data/state.json 解析失败：' + e.message);
  }
  try {
    const bak = parseStore(JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf8')));
    store = bak;
    console.error('[警告] 已从 data/state.json.bak 恢复数据。');
  } catch {
    const badFile = STATE_FILE + '.corrupt-' + Date.now();
    try { fs.copyFileSync(STATE_FILE, badFile); } catch {}
    console.error('[警告] 备份也不可用，已把损坏文件另存为 ' + badFile + '，以空状态启动。');
    store = { rev: 0, updatedAt: null, state: emptyState() };
  }
  writeStoreFile(store);
}

/* ---------- 会话 ---------- */
const revokedSids = new Map(); // sid -> exp（内存级注销名单，重启后清空）

function signSession(payloadB64) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
}

function createSession() {
  const now = Date.now();
  const payload = {
    u: AUTH_USERNAME,
    sid: crypto.randomBytes(18).toString('base64url'),
    iat: now,
    exp: now + SESSION_TTL_MS,
  };
  const p = b64url(JSON.stringify(payload));
  return { token: p + '.' + signSession(p), payload };
}

function readSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[COOKIE_NAME];
  if (!token || token.length > 2048) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const p = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const a = Buffer.from(sig);
  const b = Buffer.from(signSession(p));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || payload.u !== AUTH_USERNAME) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= Date.now()) return null;
  if (payload.sid && revokedSids.has(payload.sid)) return null;
  return payload;
}

function sessionCookie(req, value, maxAgeSec) {
  const parts = [COOKIE_NAME + '=' + value, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' + Math.max(0, Math.floor(maxAgeSec))];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

/* ---------- 登录限流（按 IP，内存记录） ---------- */
const loginAttempts = new Map(); // ip -> { fails: number[], last: number }

function pruneAttempts(now) {
  for (const [ip, rec] of loginAttempts) {
    rec.fails = rec.fails.filter((t) => now - t < LOGIN_WINDOW_MS);
    if (!rec.fails.length && now - rec.last > LOGIN_WINDOW_MS) loginAttempts.delete(ip);
  }
  if (loginAttempts.size > 5000) {
    const oldest = [...loginAttempts.entries()].sort((x, y) => x[1].last - y[1].last).slice(0, 1000);
    for (const [ip] of oldest) loginAttempts.delete(ip);
  }
}

function loginBlockedFor(ip, now) {
  const rec = loginAttempts.get(ip);
  if (!rec) return 0;
  rec.fails = rec.fails.filter((t) => now - t < LOGIN_WINDOW_MS);
  if (rec.fails.length < LOGIN_MAX_FAILS) return 0;
  return Math.max(1, Math.ceil((rec.fails[0] + LOGIN_WINDOW_MS - now) / 1000));
}

function recordLoginFail(ip, now) {
  let rec = loginAttempts.get(ip);
  if (!rec) { rec = { fails: [], last: now }; loginAttempts.set(ip, rec); }
  rec.fails.push(now);
  rec.last = now;
}

/* ---------- HTTP 工具 ---------- */
const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const PLAN_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const LOGIN_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

function send(res, status, body, headers, headOnly) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, Object.assign({}, BASE_HEADERS, headers));
  if (headOnly) res.end();
  else res.end(body);
}

function sendJson(res, status, obj, extraHeaders) {
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }, extraHeaders || {});
  send(res, status, JSON.stringify(obj), headers);
}

function sendHtml(res, status, html, headers, headOnly) {
  const h = Object.assign({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  }, headers || {});
  send(res, status, html, h, headOnly);
}

function sendText(res, status, text, headers) {
  const h = Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  }, headers || {});
  send(res, status, text, h);
}

function redirect(res, location, extraHeaders) {
  const headers = Object.assign({ Location: location, 'Cache-Control': 'no-store' }, extraHeaders || {});
  send(res, 302, '', headers);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        const err = new Error('payload too large');
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function parseLoginBody(buf, contentType) {
  const text = buf.toString('utf8');
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('application/json')) {
    try { return JSON.parse(text) || {}; } catch { return null; }
  }
  if (ct.includes('application/x-www-form-urlencoded')) {
    const p = new URLSearchParams(text);
    return { username: p.get('username') || '', password: p.get('password') || '' };
  }
  return null;
}

/* ---------- SSE 实时推送 ---------- */
const sseClients = new Set();

function broadcast(rev) {
  const msg = 'event: state\ndata: ' + JSON.stringify({ rev }) + '\n\n';
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

function sseCountFor(ip) {
  let n = 0;
  for (const c of sseClients) if (c._ip === ip) n++;
  return n;
}

/* ---------- 路由处理 ---------- */
async function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  let method = req.method || 'GET';
  let headOnly = false;
  if (method === 'HEAD') { headOnly = true; method = 'GET'; }
  const pathname = url.pathname;

  /* 健康检查（供反向代理 / 容器探活） */
  if (method === 'GET' && pathname === '/healthz') {
    return sendJson(res, 200, { ok: true });
  }

  /* 浏览器自动请求的 favicon，直接返回空内容 */
  if (method === 'GET' && pathname === '/favicon.ico') {
    return send(res, 204, '', { 'Cache-Control': 'public, max-age=86400' }, headOnly);
  }

  /* 登录页 */
  if (method === 'GET' && (pathname === '/login' || pathname === '/login/')) {
    const session = readSession(req);
    if (session) return redirect(res, safeNext(url.searchParams.get('next')));
    let html;
    try { html = fs.readFileSync(LOGIN_FILE, 'utf8'); } catch { return sendText(res, 500, '登录页文件缺失'); }
    return sendHtml(res, 200, html, { 'Content-Security-Policy': LOGIN_CSP }, headOnly);
  }

  /* 登录接口 */
  if (method === 'POST' && pathname === '/api/login') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json') && !ct.includes('application/x-www-form-urlencoded')) {
      return sendJson(res, 415, { error: '不支持的请求格式' });
    }
    let buf;
    try { buf = await readBody(req, MAX_LOGIN_BODY); }
    catch (e) { return sendJson(res, e.status || 400, { error: '请求无效' }); }

    const body = parseLoginBody(buf, ct);
    if (!body) return sendJson(res, 400, { error: '请求无效' });
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !password || username.length > 128 || password.length > 256) {
      return sendJson(res, 400, { error: '请输入用户名和密码' });
    }

    const ip = clientIp(req);
    const now = Date.now();
    const blockedFor = loginBlockedFor(ip, now);
    if (blockedFor > 0) {
      const mins = Math.ceil(blockedFor / 60);
      return sendJson(res, 429, { error: '尝试次数过多，请 ' + mins + ' 分钟后再试', retryAfter: blockedFor }, { 'Retry-After': String(blockedFor) });
    }

    // 无论用户名对错都执行一次 scrypt，避免通过响应时间探测用户名
    const userOk = safeEqualStr(username, AUTH_USERNAME);
    const passOk = verifyPassword(password, AUTH_PASSWORD_HASH);
    if (!(userOk && passOk)) {
      recordLoginFail(ip, now);
      pruneAttempts(now);
      return sendJson(res, 401, { error: '用户名或密码不正确' });
    }

    loginAttempts.delete(ip);
    const { token, payload } = createSession();
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    return sendJson(res, 200, { ok: true, next: safeNext(url.searchParams.get('next')) }, {
      'Set-Cookie': sessionCookie(req, token, maxAge),
      'X-Session-Expires': String(payload.exp),
    });
  }

  /* 退出登录 */
  if (method === 'POST' && pathname === '/api/logout') {
    const session = readSession(req);
    if (session && session.sid) {
      revokedSids.set(session.sid, session.exp);
      // 同时断开该会话的 SSE 长连接
      for (const client of sseClients) {
        if (client._sid === session.sid) {
          sseClients.delete(client);
          try { client.end(); } catch {}
        }
      }
    }
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  /* 以下接口都需要登录 */
  const isApi = pathname.startsWith('/api/');
  const session = readSession(req);
  if (isApi && !session) {
    return sendJson(res, 401, { error: 'unauthorized' });
  }

  /* 读取进度 */
  if (method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, { rev: store.rev, updatedAt: store.updatedAt, state: store.state });
  }

  /* 保存进度（乐观锁：baseRev 必须等于服务器当前 rev，否则返回 409 + 最新状态） */
  if (method === 'PUT' && pathname === '/api/state') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) return sendJson(res, 415, { error: 'Content-Type 必须是 application/json' });

    let buf;
    try { buf = await readBody(req, MAX_BODY); }
    catch (e) { return sendJson(res, e.status || 400, { error: e.status === 413 ? '数据过大' : '请求无效' }); }

    let body;
    try { body = JSON.parse(buf.toString('utf8')); } catch { return sendJson(res, 400, { error: 'JSON 格式错误' }); }
    if (!body || typeof body !== 'object' || !Number.isInteger(body.baseRev) || !body.state || typeof body.state !== 'object') {
      return sendJson(res, 400, { error: '缺少 baseRev 或 state' });
    }

    // 从这里到响应全部是同步操作，天然串行，不会出现并发写竞争
    if (body.baseRev !== store.rev) {
      return sendJson(res, 409, { error: 'conflict', rev: store.rev, updatedAt: store.updatedAt, state: store.state });
    }

    const nextState = sanitizeState(body.state);
    if (sameState(nextState, store.state)) {
      return sendJson(res, 200, { rev: store.rev, updatedAt: store.updatedAt });
    }

    const next = { rev: store.rev + 1, updatedAt: new Date().toISOString(), state: nextState };
    try {
      writeStoreFile(next);
    } catch (e) {
      console.error('[错误] 写入进度文件失败：' + e.message);
      return sendJson(res, 500, { error: '服务器保存失败，请稍后重试' });
    }
    store = next;
    broadcast(store.rev);
    return sendJson(res, 200, { rev: store.rev, updatedAt: store.updatedAt });
  }

  /* SSE：收到 state 事件后客户端会拉取最新进度 */
  if (method === 'GET' && pathname === '/api/events') {
    const ip = clientIp(req);
    if (sseCountFor(ip) >= 20) return sendJson(res, 429, { error: '连接过多' });
    res.writeHead(200, Object.assign({}, BASE_HEADERS, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    }));
    res._ip = ip;
    res._sid = session.sid;
    res._exp = session.exp;
    res.write('retry: 3000\n\n');
    res.write('event: state\ndata: ' + JSON.stringify({ rev: store.rev }) + '\n\n');
    sseClients.add(res);
    const cleanup = () => { sseClients.delete(res); };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('error', cleanup);
    return;
  }

  /* 学习计划主页（未登录一律跳登录页，不泄露页面内容） */
  if (method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/index.htm')) {
    if (!session) {
      const target = pathname === '/' ? '/' : pathname + url.search;
      return redirect(res, '/login?next=' + encodeURIComponent(target));
    }
    let html;
    try { html = fs.readFileSync(PLAN_FILE, 'utf8'); } catch { return sendText(res, 500, '页面文件缺失'); }
    return sendHtml(res, 200, html, { 'Content-Security-Policy': PLAN_CSP }, headOnly);
  }

  return sendJson(res, 404, { error: 'not found' });
}

/* ---------- 启动服务器 ---------- */
loadStore();

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('[错误] 处理请求失败：' + (err && err.stack ? err.stack : err));
    if (!res.headersSent) sendJson(res, 500, { error: '服务器内部错误' });
    else { try { res.end(); } catch {} }
  });
});

server.requestTimeout = 30000;
server.headersTimeout = 20000;
server.keepAliveTimeout = 65000;

const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const res of sseClients) {
    if (res._exp && res._exp <= now) {
      sseClients.delete(res);
      try { res.end(); } catch {}
      continue;
    }
    try { res.write(': ping\n\n'); } catch { sseClients.delete(res); }
  }
  pruneAttempts(now);
  const cutoff = Date.now();
  for (const [sid, exp] of revokedSids) if (exp <= cutoff) revokedSids.delete(sid);
}, 25000);
if (heartbeat.unref) heartbeat.unref();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('\n[启动失败] 端口 ' + PORT + ' 已被占用，请在 .env 中修改 PORT 后重试。\n');
  } else {
    console.error('[启动失败] ' + err.message);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('BSP 九周冲刺计划服务已启动');
  console.log('  访问地址：http://' + (HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST) + ':' + PORT);
  console.log('  监听地址：' + HOST + ':' + PORT);
  console.log('  登录账号：' + AUTH_USERNAME);
  console.log('  数据文件：' + STATE_FILE);
  if (HOST === '0.0.0.0' && COOKIE_SECURE_MODE === 'auto') {
    console.log('  提示：公网访问请通过 HTTPS 反向代理（Caddy / Nginx），避免密码明文传输。');
  }
});

function shutdown() {
  try { server.close(); } catch {}
  for (const res of sseClients) { try { res.end(); } catch {} }
  sseClients.clear();
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (err) => {
  console.error('[未处理的异常] ' + (err && err.stack ? err.stack : err));
});
