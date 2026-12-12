/* 验收剧本：从零建柜 → 两桌重叠申请 → 败方替代 → 改宽 → 重放旧单 →
 * 许可停复 → 逐笔对账 → 册/现配对校 → 工时对比 → 二十轮改选离柜测堆。
 * 运行：npm test（或 node test/acceptance.js，缺 --expose-gc 会自重启）。 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

if (!global.gc) {
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, ['--expose-gc', __filename], { stdio: 'inherit' });
  process.exit(r.status === null ? 1 : r.status);
}

const Matcher = require('../src/matcher.js');
const Store = require('../src/state.js');
const Board = require('../public/board.js');
const { createServer } = require('../server.js');

const suites = [];
const test = (name, fn) => suites.push({ name, fn });

let server = null;
let BASE = '';
async function api(method, p, body, headers) {
  const res = await fetch(BASE + p, {
    method,
    headers: Object.assign(body ? { 'Content-Type': 'application/json' } : {}, headers || {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 空响应 */ }
  return { status: res.status, json, text, etag: res.headers.get('etag') };
}

/* ---------- 单元：配片规则 ---------- */

test('单元：接缝恰 1mm，同片不报两次，同宽是不同实物', () => {
  const P = (id, width, extra) => Object.assign({ id, width, cracked: false, taken: false }, extra);
  assert.deepStrictEqual(Matcher.recommend([P(1, 50), P(2, 150)], 201), [1, 2]);
  assert.strictEqual(Matcher.recommend([P(1, 50), P(2, 150)], 200), null); // 少一毫米不行
  assert.deepStrictEqual(Matcher.recommend([P(5, 100), P(9, 100)], 201), [5, 9]); // 同宽两片是不同实物
  assert.strictEqual(Matcher.recommend([P(1, 100)], 201), null); // 同一片不能报两次
});

test('单元：裂片与已出库片不得入选，多解取编号字典序', () => {
  const P = (id, width, extra) => Object.assign({ id, width, cracked: false, taken: false }, extra);
  assert.strictEqual(Matcher.recommend([P(1, 50, { cracked: true }), P(2, 150)], 201), null);
  assert.strictEqual(Matcher.recommend([P(1, 50, { taken: true }), P(2, 150)], 201), null);
  // 净宽151：可配 [2,7] 与 [2,3]，取字典序最小 [2,3]
  assert.deepStrictEqual(Matcher.recommend([P(7, 90), P(2, 60), P(3, 90)], 151), [2, 3]);
  const cat = Matcher.buildCatalog([P(7, 90), P(2, 60), P(3, 90)]);
  assert.deepStrictEqual(cat.get(151), [2, 3]);
  assert.strictEqual(cat.get(150), undefined); // 册上没有即无合格片对
});

test('单元：换片后窗口侧旧推荐随之失效', () => {
  const b = Board.createBoard();
  const mk = (id, width) => ({ id, width, cracked: false, taken: false });
  b.setCabinet({ version: 1, pieces: [mk(1, 10), mk(2, 20)] });
  assert.deepStrictEqual(b.recommend(31), [1, 2]);
  b.setCabinet({ version: 2, pieces: [mk(1, 11), mk(2, 20)] }); // 版本一变缓存即废
  assert.strictEqual(b.recommend(31), null);
  b.leave();
  assert.strictEqual(b.version(), -1);
});

/* ---------- 建柜与约束 ---------- */

test('建柜：九十六片样柜，含裂片标记', async () => {
  const r = await api('GET', '/api/cabinet');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.pieces.length, 96);
  assert(r.json.pieces.some((p) => p.cracked), '样柜应含裂片');
  assert(r.json.pieces.every((p) => Number.isInteger(p.id) && Number.isInteger(p.width)));
});

test('约束：第一次看柜只容四万八千字节脚本', () => {
  const files = ['public/app.js', 'public/board.js', 'public/boardio.js', 'src/matcher.js'];
  let total = 0;
  for (const f of files) total += fs.statSync(path.join(__dirname, '..', f)).size;
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const inline = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)]
    .reduce((n, m) => n + Buffer.byteLength(m[1]), 0);
  total += inline;
  console.log(`    首视脚本合计 ${total} 字节（含内联 ${inline}）`);
  assert(total <= 48000, `脚本 ${total} 字节超限`);
});

test('约束：再开同柜不得重传（版本 ETag 304）', async () => {
  const r1 = await api('GET', '/api/cabinet');
  assert.strictEqual(r1.status, 200);
  assert(r1.etag, '柜快照应带 ETag');
  const r2 = await api('GET', '/api/cabinet', null, { 'If-None-Match': r1.etag });
  assert.strictEqual(r2.status, 304);
  assert.strictEqual(r2.text, '');
  const s1 = await api('GET', '/app.js');
  const s2 = await api('GET', '/app.js', null, { 'If-None-Match': s1.etag });
  assert.strictEqual(s2.status, 304);
  assert.strictEqual(s2.text, '');
});

/* ---------- 两桌剧本 ---------- */

let W, P, Q, V, R;                 // 净宽、原对、替代对、改宽目标净宽、改宽原对
let reqA, reqB, reqAlt, permReq;   // 各申请原文
let opWidth, opCrack;              // 各改动原文
const saved = new Map();           // 申请号 -> 当时结果（对账底稿）

test('两桌同看一宽，推荐给出同一对原号', async () => {
  const cat = (await api('GET', '/api/catalog')).json;
  assert(cat.entries.length > 0, '册上应有合格净宽');
  const st = (await api('GET', '/api/state')).json;
  // 选一个扣掉最优对后仍有替代的净宽，保证败方能拿到替代
  let chosen = null;
  for (const e of cat.entries) {
    const after = st.pieces.map((p) => (e.pair.includes(p.id) ? Object.assign({}, p, { taken: true }) : p));
    if (Matcher.recommend(after, e.width)) { chosen = e; break; }
  }
  assert(chosen, '柜中应有扣片后仍可再配的净宽');
  W = chosen.width;
  P = chosen.pair;
  for (const t of ['甲', '乙']) {
    const r = await api('GET', '/api/recommend?w=' + W + '&table=' + encodeURIComponent(t));
    assert.deepStrictEqual(r.json.pair, P, t + '桌应看到同一对');
    assert.strictEqual(r.json.pair.length, 2, '推荐须见两枚原号');
    assert.strictEqual(r.json.widths[0] + r.json.widths[1] + Matcher.SEAM, W, '两宽加接缝须齐口');
  }
});

test('两桌同时递同一对：一桌成功，败方退单见当刻替代', async () => {
  reqA = { requestId: 'req-A-1', table: '甲', width: W, pair: P };
  reqB = { requestId: 'req-B-1', table: '乙', width: W, pair: P };
  const [ra, rb] = await Promise.all([
    api('POST', '/api/order', reqA),
    api('POST', '/api/order', reqB),
  ]);
  const results = [ra.json, rb.json];
  const filled = results.filter((r) => r.result.status === 'filled');
  const rejected = results.filter((r) => r.result.status === 'rejected');
  assert.strictEqual(filled.length, 1, '一对真片只够交一桌');
  assert.strictEqual(rejected.length, 1, '另一桌应拿到退单');
  assert.deepStrictEqual(filled[0].result.pair, P);
  saved.set(reqA.requestId, ra.json.result);
  saved.set(reqB.requestId, rb.json.result);
  Q = rejected[0].result.alternative;
  assert(Q, '退单须给出当刻可配的最优替代');
  assert(!Q.includes(P[0]) && !Q.includes(P[1]), '替代不得含已出库的两片');
  // 替代确为扣掉那两片后的当刻最优：与独立现算一致
  const st = (await api('GET', '/api/state')).json;
  assert.deepStrictEqual(Matcher.recommend(st.pieces, W), Q);
});

test('败方另请替代片，成功领料', async () => {
  const winnerTable = saved.get(reqA.requestId).status === 'filled' ? '甲' : '乙';
  const loserTable = winnerTable === '甲' ? '乙' : '甲';
  reqAlt = { requestId: 'req-ALT-1', table: loserTable, width: W, pair: Q };
  const r = await api('POST', '/api/order', reqAlt);
  assert.strictEqual(r.json.result.status, 'filled');
  assert.deepStrictEqual(r.json.result.pair, Q);
  saved.set(reqAlt.requestId, r.json.result);
});

test('另请与重放之间改动一枚片的宽度：旧推荐随之失效', async () => {
  const cat = (await api('GET', '/api/catalog')).json;
  const taken = [...P, ...Q];
  const entry = cat.entries.find((e) => !e.pair.some((id) => taken.includes(id)));
  assert(entry, '应还有未被扣的片对');
  V = entry.width;
  R = entry.pair;
  const before = await api('GET', '/api/recommend?w=' + V);
  assert.deepStrictEqual(before.json.pair, R);
  const piece = (await api('GET', '/api/state')).json.pieces.find((p) => p.id === R[0]);
  opWidth = { opId: 'op-width-1', id: R[0], width: piece.width + 137 };
  const r1 = await api('POST', '/api/piece', opWidth);
  assert.strictEqual(r1.json.result.status, 'ok');
  const after = await api('GET', '/api/recommend?w=' + V);
  assert.notDeepStrictEqual(after.json.pair, R, '换一片宽度后旧推荐须失效');
  assert(after.json.version > before.json.version, '柜版本应前进');
});

test('裂片标记幂等：重送原号不翻回、不复核', async () => {
  const st = (await api('GET', '/api/state')).json;
  const y = st.pieces.find((p) => !p.taken && !p.cracked && ![...P, ...Q, ...R].includes(p.id));
  assert(y, '应找得到可标记的完好片');
  opCrack = { opId: 'op-crack-1', id: y.id, cracked: true };
  const r1 = await api('POST', '/api/piece', opCrack);
  assert.strictEqual(r1.json.result.after.cracked, true);
  const r2 = await api('POST', '/api/piece', opCrack);
  assert.strictEqual(r2.json.replay, true, '重送原号只回当时结果');
  assert.deepStrictEqual(r2.json.result, r1.json.result);
  const st2 = (await api('GET', '/api/state')).json;
  assert(st2.cracked.includes(y.id), '重送不得把裂片标记翻回去');
});

test('重放旧申请与旧改动：只回当时结果，柜版本不动', async () => {
  const v0 = (await api('GET', '/api/state')).json.version;
  for (const body of [reqA, reqB, reqAlt]) {
    const r = await api('POST', '/api/order', body);
    assert.strictEqual(r.json.replay, true, body.requestId + ' 应识别为回放');
    assert.deepStrictEqual(r.json.result, saved.get(body.requestId), body.requestId + ' 须回当时结果');
  }
  for (const op of [opWidth, opCrack]) {
    const r = await api('POST', '/api/piece', op);
    assert.strictEqual(r.json.replay, true);
  }
  // 成功单不因后来的宽度改动换成新配片
  const winnerBody = saved.get(reqA.requestId).status === 'filled' ? reqA : reqB;
  const rw = await api('POST', '/api/order', winnerBody);
  assert.deepStrictEqual(rw.json.result.pair, P, '重送成功单仍见当时那对原号');
  const v1 = (await api('GET', '/api/state')).json.version;
  assert.strictEqual(v1, v0, '重放不得推动柜版本');
});

test('领用许可：暂停可查配不可出料，恢复后按当刻现状开单', async () => {
  await api('POST', '/api/permission', { table: '甲', allowed: false });
  const rec = await api('GET', '/api/recommend?w=' + W + '&table=' + encodeURIComponent('甲'));
  assert.strictEqual(rec.status, 200, '暂停时仍可查配片');
  const st = (await api('GET', '/api/state')).json;
  const cat = (await api('GET', '/api/catalog')).json;
  const free = cat.entries.find((e) => e.pair.every((id) => st.remaining.includes(id)));
  assert(free, '册上应还有可出的净宽');
  permReq = { requestId: 'req-P-1', table: '甲', width: free.width, pair: free.pair };
  const denied = await api('POST', '/api/order', permReq);
  assert.strictEqual(denied.json.result.status, 'denied', '暂停时不能出料');
  let orders = (await api('GET', '/api/orders')).json.orders;
  assert(!orders.some((o) => o.requestId === 'req-P-1'), '许可未过不入单册');
  const v0 = st.version;
  await api('POST', '/api/permission', { table: '甲', allowed: true });
  const r2 = await api('POST', '/api/order', permReq);
  assert.strictEqual(r2.json.replay, false, '恢复后按当刻现状新办');
  assert.strictEqual(r2.json.result.status, 'filled');
  saved.set(permReq.requestId, r2.json.result);
  orders = (await api('GET', '/api/orders')).json.orders;
  assert(orders.some((o) => o.requestId === 'req-P-1'), '恢复后原号正式入册');
  const st2 = (await api('GET', '/api/state')).json;
  assert.strictEqual(st2.version, v0 + 1, '许可起落本身不动柜版本，只有出料那一单动');
});

test('对账：扣剩编号与每张旧单逐笔相符', async () => {
  const st = (await api('GET', '/api/state')).json;
  const expectedTaken = [...P, ...Q, ...permReq.pair].sort((a, b) => a - b);
  assert.deepStrictEqual([...st.taken].sort((a, b) => a - b), expectedTaken, '出库编号须逐笔对上');
  const all = Array.from({ length: 96 }, (_, i) => i + 1);
  assert.deepStrictEqual(
    [...st.remaining].sort((a, b) => a - b),
    all.filter((id) => !expectedTaken.includes(id)),
    '柜剩编号须逐笔对上'
  );
  assert.strictEqual(st.orders.length, 4, '成功单与退单共四张，重放不增生');
  for (const o of st.orders) {
    assert.deepStrictEqual(o.result, saved.get(o.requestId), o.requestId + ' 册上所记须与当时所回一致');
  }
});

test('配片册完备：列出即合格，未列出即无对，两法一致', async () => {
  const cat = (await api('GET', '/api/catalog')).json;
  const st = (await api('GET', '/api/state')).json;
  const cmap = new Map(cat.entries.map((e) => [e.width, e.pair]));
  for (let w = 1; w <= 1810; w++) {
    const expect = Matcher.recommend(st.pieces, w);
    assert.deepStrictEqual(cmap.get(w) || null, expect, '净宽 ' + w + ' 册与现算须一致');
  }
  for (const e of cat.entries.slice(0, 20)) {
    const r = await api('GET', '/api/recommend?w=' + e.width + '&mode=ondemand');
    assert.deepStrictEqual(r.json.pair, e.pair, '现配与册对同一净宽须给同一对');
  }
  const r = await api('GET', '/api/recommend?w=1810');
  assert.strictEqual(r.json.pair, null, '册上没有的净宽即无合格片对');
});

/* ---------- 工时对比 ---------- */

test('工时：连续多窗格配片册最省，换库存册要重编，许可比两法都快', () => {
  const store = Store.createStore();
  const pieces = store.cabinet().pieces;
  const batch = [];
  for (let i = 0; i < 500; i++) batch.push(601 + i * 2);

  let t = performance.now();
  let cat = null;
  for (let i = 0; i < 2000; i++) cat = Matcher.buildCatalog(pieces);
  const rebuildMs = (performance.now() - t) / 2000;          // 册：每次换库存要重编

  t = performance.now();
  let hits = 0;
  for (let i = 0; i < 2000; i++) for (const w of batch) if (cat.get(w)) hits++;
  const catBatchMs = (performance.now() - t) / 2000;         // 册：一批窗格只查册

  t = performance.now();
  for (let i = 0; i < 50; i++) for (const w of batch) Matcher.recommend(pieces, w);
  const odBatchMs = (performance.now() - t) / 50;            // 现配：同一批逐单现算

  t = performance.now();
  for (let i = 0; i < 100000; i++) store.setPermission('丙', i % 2 === 0);
  const flipMs = (performance.now() - t) / 100000;           // 许可：一面旗的起落

  console.log(`    册重编 ${rebuildMs.toFixed(4)}ms/次 · 册查500宽 ${catBatchMs.toFixed(4)}ms · 现配500宽 ${odBatchMs.toFixed(4)}ms · 许可翻转 ${(flipMs * 1000).toFixed(2)}µs`);
  assert(catBatchMs < odBatchMs, '连续试好多窗格时配片册最省工');
  assert(rebuildMs > catBatchMs, '册每换库存要重编，重编贵于查册');
  assert(flipMs < rebuildMs && flipMs < odBatchMs, '领用许可的变化比两种配法都快');
});

/* ---------- 内存约束 ---------- */

test('约束：二十轮改选并离柜后，堆增量低于一千万字节', () => {
  let board = Board.createBoard();
  board.setCabinet({ version: 0, pieces: [] }); // 空柜页基线
  global.gc(); global.gc();
  const base = process.memoryUsage().heapUsed;
  const widths = [601, 751, 901, 1051, 1201, 1501];
  for (let r = 0; r < 20; r++) {
    const rand = Store.mulberry32(1000 + r);
    const pieces = [];
    for (let id = 1; id <= 96; id++) {
      pieces.push({ id, width: 300 + Math.floor(rand() * 601), cracked: id % 19 === 0, taken: false });
    }
    board.setCabinet({ version: r + 1, pieces }); // 每轮换一柜：旧推荐与旧册即废
    board.getCatalog();
    for (const w of widths) board.recommend(w);
    board.recordOrder({ requestId: 'm' + r, result: { status: 'filled', pair: [1, 2] } });
  }
  board.leave(); // 离柜：快照、缓存、旧单全部放手
  board = null;
  global.gc(); global.gc();
  const delta = process.memoryUsage().heapUsed - base;
  console.log(`    二十轮改选并离柜后堆增量 ${(delta / 1048576).toFixed(3)} MB`);
  assert(delta < 10 * 1024 * 1024, `堆增量 ${delta} 字节超限`);
});

/* ---------- 运行 ---------- */

(async () => {
  server = createServer();
  await new Promise((r) => server.listen(0, r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  for (const s of suites) {
    try {
      await s.fn();
      console.log('✓', s.name);
    } catch (e) {
      failed++;
      console.error('✗', s.name);
      console.error('   ' + String((e && e.stack) || e).split('\n').join('\n   '));
    }
  }
  server.close();
  console.log(failed ? `\n${failed} 项未过` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})();
