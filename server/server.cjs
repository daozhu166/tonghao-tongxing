'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const pilot = require('../core/pilot.cjs');

const SESSION_LIFETIME = 14 * 86_400_000;
const MAX_BODY = 16_384;
const CONTENT_TYPE = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png' };

function fingerprint(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function matches(first, second) {
  return typeof first === 'string' && typeof second === 'string' &&
    crypto.timingSafeEqual(Buffer.from(fingerprint(first), 'hex'), Buffer.from(fingerprint(second), 'hex'));
}

class Store {
  constructor(filename, demo, now) {
    if (filename !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
    this.database = new DatabaseSync(filename);
    this.database.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;" +
      "CREATE TABLE IF NOT EXISTS pilot_state (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, value TEXT NOT NULL)");
    const mode = demo ? 'demo' : 'pilot';
    this.database.prepare('INSERT OR IGNORE INTO pilot_state VALUES (1,?,?)')
      .run(mode, JSON.stringify(pilot.createState({ demo, now })));
    const rowMode = this.database.prepare('SELECT mode FROM pilot_state WHERE id = 1').get().mode;
    if (rowMode !== mode) throw new Error('Use a separate database for each mode.');
    this.read = this.database.prepare('SELECT value FROM pilot_state WHERE id = 1');
    this.write = this.database.prepare('UPDATE pilot_state SET value=? WHERE id = 1');
  }

  run(operation, mutate = false) {
    if (!mutate) return operation(JSON.parse(this.read.get().value));
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const state = JSON.parse(this.read.get().value);
      const result = operation(state);
      this.write.run(JSON.stringify(state));
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}

function json(response, code, value) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new pilot.PilotError('提交内容过长', 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new pilot.PilotError('无法读取提交内容');
  }
}

function tokenFrom(request) {
  const match = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.authorization ?? '');
  return match?.[1];
}

function authenticate(state, request, now, staffCredential) {
  const token = tokenFrom(request);
  const session = token && state.sessions.find((entry) => entry.fingerprint === fingerprint(token) && entry.expires > now);
  if (!session || (session.role === 'staff' && session.staffCredential !== staffCredential)) {
    throw new pilot.PilotError('登录已失效，请重新进入', 401);
  }
  return { id: session.user, role: session.role };
}

async function wechatId(code, settings) {
  if (typeof code !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(code)) throw new pilot.PilotError('微信登录凭证无效');
  const query = new URLSearchParams({ appid: settings.appId, secret: settings.appSecret, js_code: code, grant_type: 'authorization_code' });
  let result;
  try {
    const response = await fetch('https://api.weixin.qq.com/sns/jscode2session?' + query, { signal: AbortSignal.timeout(8000) });
    result = await response.json();
  } catch {
    throw new pilot.PilotError('微信登录暂时不可用，请重试', 502);
  }
  if (typeof result.openid !== 'string') throw new pilot.PilotError('微信登录校验失败，请重新进入', 401);
  return 'wx-' + fingerprint(settings.appId + ':' + result.openid).slice(0, 32);
}

function startSession(state, actor, now) {
  const token = crypto.randomBytes(32).toString('hex');
  state.sessions = state.sessions.filter((entry) => entry.expires > now);
  state.sessions.push({ user: actor.id, role: actor.role, fingerprint: fingerprint(token), expires: now + SESSION_LIFETIME, staffCredential: actor.staffCredential });
  return { token };
}

function makeServer(settings) {
  const { demo, clock = Date.now, resolveWechat = wechatId, staffKey } = settings;
  if (!demo && (!settings.appId || !settings.appSecret || !staffKey || staffKey.length < 24)) {
    throw new Error('Pilot requires WECHAT_APP_ID, WECHAT_APP_SECRET and PILOT_STAFF_KEY (24+ characters).');
  }
  const staffCredential = demo ? 'demo' : fingerprint(staffKey);
  const store = new Store(settings.filename, demo, clock());
  const webRoot = path.resolve(settings.webRoot ?? path.join(__dirname, '../dist'));
  const attemptWindows = new Map();
  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(request.url, 'http://pilot.local');
      const now = clock();
      const rateLimit = (key, maximum) => {
        if (attemptWindows.size > 8_000) {
          for (const [entryKey, entry] of attemptWindows) if (entry.until <= now) attemptWindows.delete(entryKey);
        }
        const entry = attemptWindows.get(key) ?? { until: 0 };
        if (entry.until <= now) Object.assign(entry, { count: 0, until: now + 60_000 });
        if (attemptWindows.size < 10_000 || attemptWindows.has(key)) attemptWindows.set(key, entry);
        if (++entry.count > maximum) throw new pilot.PilotError('操作频繁，请稍后再试', 429);
      };
      if (request.method === 'GET' && url.pathname === '/api/health') {
        return json(response, 200, { ok: true, mode: demo ? 'demo' : 'pilot' });
      }
      if (request.method === 'GET' && url.pathname === '/api/invitation') {
        rateLimit('invite:' + request.socket.remoteAddress, 60);
        const result = store.run((state) => pilot.invitation(state, url.searchParams.get('code'), now));
        return json(response, 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/api/session') {
        rateLimit('login:' + request.socket.remoteAddress, demo ? 80 : 20);
        const input = await readBody(request);
        let actor;
        if (input.method === 'wechat' && !demo) {
          actor = { id: await resolveWechat(input.code, settings), role: 'member' };
        } else if (input.method === 'staff' && !demo && matches(input.key, staffKey)) {
          actor = { id: 'community-staff', role: 'staff', staffCredential };
        } else if (input.method === 'demo' && demo) {
          const demoIds = { lin: 'demo-lin', zhao: 'demo-zhao', staff: 'demo-staff' };
          const account = Object.hasOwn(demoIds, input.account) ? demoIds[input.account] :
            /^new-[a-z0-9-]{1,40}$/.test(input.account ?? '') ? input.account : null;
          if (account) actor = { id: account, role: input.account === 'staff' ? 'staff' : 'member', staffCredential: input.account === 'staff' ? staffCredential : undefined };
        }
        if (!actor) throw new pilot.PilotError('登录未通过，请核对登录方式和凭证', 401);
        return json(response, 200, store.run((state) => startSession(state, actor, now), true));
      }
      if (request.method === 'GET' && url.pathname === '/api/state') {
        const result = store.run((state) => pilot.snapshot(state, authenticate(state, request, now, staffCredential), now, demo));
        return json(response, 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/api/action') {
        const input = await readBody(request);
        const result = store.run((state) => {
          const actor = authenticate(state, request, now, staffCredential);
          rateLimit('action:' + actor.id, 90);
          return pilot.change(state, input.action, input.data ?? {}, actor, {
            now, demo, id: () => crypto.randomBytes(8).toString('hex')
          });
        }, true);
        return json(response, 200, { result });
      }
      if (request.method === 'POST' && url.pathname === '/api/logout') {
        store.run((state) => {
          authenticate(state, request, now, staffCredential);
          state.sessions = state.sessions.filter((entry) => entry.fingerprint !== fingerprint(tokenFrom(request)));
        }, true);
        return json(response, 200, { ok: true });
      }
      if (request.method === 'GET' && !url.pathname.startsWith('/api/')) {
        const relative = url.pathname === '/' ? '/index.html' : url.pathname;
        if (relative === '/runtime.js') {
          response.writeHead(200, { 'Content-Type': CONTENT_TYPE['.js'], 'Cache-Control': 'no-store' });
          return response.end('window.TH_MODE = ' + JSON.stringify(demo ? 'server-demo' : 'server-pilot') + ';');
        }
        const filename = path.resolve(webRoot, '.' + decodeURIComponent(relative));
        const contentType = CONTENT_TYPE[path.extname(filename)];
        if (filename.startsWith(webRoot + path.sep) && contentType && fs.existsSync(filename) && fs.statSync(filename).isFile()) {
          response.writeHead(200, { 'Content-Type': contentType });
          return fs.createReadStream(filename).pipe(response);
        }
      }
      return json(response, 404, { error: '找不到当前页面或操作' });
    } catch (error) {
      if (error instanceof pilot.PilotError) return json(response, error.status, { error: error.message });
      console.error('Pilot request failed:', error instanceof Error ? error.name : 'Unknown error');
      if (!response.headersSent) return json(response, 500, { error: '暂无法处理，请稍后重试' });
      response.end();
    }
  });
  server.once('close', () => store.database.close());
  return server;
}

if (require.main === module) {
  const demo = process.env.PILOT_MODE === 'demo';
  if (!demo && process.env.PILOT_MODE !== 'pilot') throw new Error('Choose PILOT_MODE=demo or PILOT_MODE=pilot.');
  const server = makeServer({
    demo, filename: process.env.PILOT_DB || (demo ? 'local/demo.sqlite' : 'local/pilot.sqlite'),
    appId: process.env.WECHAT_APP_ID, appSecret: process.env.WECHAT_APP_SECRET, staffKey: process.env.PILOT_STAFF_KEY
  });
  const port = Number(process.env.PORT || 8787);
  const host = process.env.PILOT_HOST || '127.0.0.1';
  server.listen(port, host, () => console.log('同好同行 ' + (demo ? '演示' : '社区试点') + ' http://' + host + ':' + port));
}

module.exports = { makeServer };
