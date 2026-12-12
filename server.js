/* 玻璃工坊 · 配片板 —— 零依赖 HTTP 服务。
 * 路由：静态页（ETag 缓存）、柜快照（版本 ETag，再开同柜不重传）、
 * 推荐 / 配片册 / 开单 / 改片 / 许可 / 对账。 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Store = require('./src/state');

const ROOT = __dirname;

const STATICS = [
  ['/', 'public/index.html', 'text/html; charset=utf-8'],
  ['/index.html', 'public/index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'public/app.js', 'text/javascript; charset=utf-8'],
  ['/board.js', 'public/board.js', 'text/javascript; charset=utf-8'],
  ['/boardio.js', 'public/boardio.js', 'text/javascript; charset=utf-8'],
  ['/matcher.js', 'src/matcher.js', 'text/javascript; charset=utf-8'],
  ['/style.css', 'public/style.css', 'text/css; charset=utf-8'],
];

function loadStatics() {
  const map = new Map();
  for (const [route, rel, type] of STATICS) {
    const content = fs.readFileSync(path.join(ROOT, rel));
    map.set(route, {
      content,
      type,
      etag: '"st-' + crypto.createHash('sha1').update(content).digest('hex').slice(0, 16) + '"',
    });
  }
  return map;
}

function createServer() {
  const store = Store.createStore();
  const statics = loadStatics();

  const send = (res, code, body, headers) => {
    res.writeHead(code, headers || {});
    res.end(body);
  };
  const json = (res, code, obj, headers) =>
    send(res, code, JSON.stringify(obj), Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > 1 << 20) { reject(new Error('body too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  async function bodyJson(req) {
    const s = await readBody(req);
    return s ? JSON.parse(s) : {};
  }

  async function handle(req, res) {
    const u = new URL(req.url, 'http://internal');
    const p = u.pathname;
    const m = req.method;

    if (m === 'GET' && statics.has(p)) {
      const s = statics.get(p);
      if (req.headers['if-none-match'] === s.etag) return send(res, 304, '', { ETag: s.etag });
      return send(res, 200, s.content, { 'Content-Type': s.type, ETag: s.etag, 'Cache-Control': 'no-cache' });
    }

    if (p === '/api/cabinet' && m === 'GET') {
      const etag = '"cab-' + store.version() + '"';
      if (req.headers['if-none-match'] === etag) return send(res, 304, '', { ETag: etag });
      return json(res, 200, store.cabinet(), { ETag: etag, 'Cache-Control': 'no-cache' });
    }

    if (p === '/api/recommend' && m === 'GET') {
      const w = Number(u.searchParams.get('w'));
      if (!Number.isInteger(w) || w <= 0) return json(res, 400, { error: 'bad width' });
      const mo = u.searchParams.get('mode');
      if (mo && !['catalog', 'ondemand'].includes(mo)) return json(res, 400, { error: 'bad mode' });
      return json(res, 200, store.recommend(w, mo || undefined));
    }

    if (p === '/api/catalog' && m === 'GET') return json(res, 200, store.catalog());

    if (p === '/api/mode') {
      if (m === 'GET') return json(res, 200, { mode: store.mode() });
      if (m === 'POST') {
        const r = store.setMode((await bodyJson(req)).mode);
        return json(res, r.code, r.payload);
      }
    }

    if (p === '/api/permission') {
      if (m === 'GET') {
        const t = u.searchParams.get('table');
        return json(res, 200, t ? store.getPermission(t) : store.allPermissions());
      }
      if (m === 'POST') {
        const b = await bodyJson(req);
        const r = store.setPermission(b.table, b.allowed);
        return json(res, r.code, r.payload);
      }
    }

    if (p === '/api/order' && m === 'POST') {
      const r = store.order(await bodyJson(req));
      return json(res, r.code, r.payload);
    }

    if (p === '/api/piece' && m === 'POST') {
      const r = store.updatePiece(await bodyJson(req));
      return json(res, r.code, r.payload);
    }

    if (p === '/api/orders' && m === 'GET') return json(res, 200, { orders: store.orders() });
    if (p === '/api/state' && m === 'GET') return json(res, 200, store.snapshot());

    return json(res, 404, { error: 'not found' });
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      const code = e instanceof SyntaxError ? 400 : e.message === 'body too large' ? 413 : 500;
      try { json(res, code, { error: String(e.message || e) }); } catch (_) { /* 连接已断 */ }
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8080);
  createServer().listen(port, () => {
    console.log(`配片板已开柜：http://localhost:${port}/?table=甲 与 http://localhost:${port}/?table=乙`);
  });
}

module.exports = { createServer };
