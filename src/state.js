/* 柜账：实片、申请单、改动单、领用许可。
 * 要点：
 *  - 出料检查与扣片在同一个同步临界区内完成，一对真片只够交一桌；
 *  - 成功单与退单都按申请号留底，重送原号只回当时的结果；
 *  - 升降库存与裂片标记按改动号幂等，重送不复核、不换配；
 *  - 领用许可只是台账上的一面旗，起落都快，但每张正式单都要认领用台的现状。 */
'use strict';
const Matcher = require('./matcher');

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ok = (payload) => ({ code: 200, payload });
const bad = (msg) => ({ code: 400, payload: { error: msg } });
const MODES = ['catalog', 'ondemand'];

function createStore() {
  // 从零建九十六片样柜：宽度 300–900mm，逢十九倍数号先记为裂片
  const rand = mulberry32(42);
  const pieces = new Map();
  for (let id = 1; id <= 96; id++) {
    pieces.set(id, { id, width: 300 + Math.floor(rand() * 601), cracked: id % 19 === 0, taken: false });
  }

  let version = 1;              // 柜版本：库存或片况一变就加一
  let mode = 'catalog';         // 配法：配片册 catalog / 现配 ondemand
  let catalogCache = null;      // 册缓存，库存一变即作废重编
  const orders = new Map();     // 申请号 -> { requestId, table, width, result }
  const ops = new Map();        // 改动号 -> { opId, result }
  const perm = new Map();       // 桌号 -> 是否许可（缺省许可）

  const list = () => [...pieces.values()].sort((a, b) => a.id - b.id);
  const bump = () => { version++; catalogCache = null; };
  const getCatalog = () => (catalogCache || (catalogCache = Matcher.buildCatalog(list())));

  function recommend(width, modeOverride) {
    const m = modeOverride || mode;
    const pair = m === 'catalog' ? (getCatalog().get(width) || null) : Matcher.recommend(list(), width);
    const widths = pair ? [pieces.get(pair[0]).width, pieces.get(pair[1]).width] : null;
    return { width, pair, widths, version, mode: m };
  }

  function order(body) {
    const b = body || {};
    if (typeof b.requestId !== 'string' || !b.requestId) return bad('requestId required');
    // 重送原号：只回当时的结果，不看后来的库存与许可
    const seen = orders.get(b.requestId);
    if (seen) return ok({ replay: true, result: seen.result });
    if (typeof b.table !== 'string' || !b.table) return bad('table required');
    if (!Number.isInteger(b.width) || b.width <= 0) return bad('bad width');
    if (!Array.isArray(b.pair) || b.pair.length !== 2 ||
        !b.pair.every((x) => Number.isInteger(x)) || b.pair[0] === b.pair[1]) return bad('bad pair');
    // 正式开单都得认领用台的现状
    if (perm.get(b.table) === false) {
      return ok({ replay: false, result: { status: 'denied', reason: 'paused', table: b.table } });
    }
    const a = pieces.get(b.pair[0]);
    const c = pieces.get(b.pair[1]);
    let result;
    // —— 临界区：检查与扣片同步完成，不让第二个请求插队 ——
    if (a && c && !a.taken && !c.taken && !a.cracked && !c.cracked &&
        a.width + c.width + Matcher.SEAM === b.width) {
      a.taken = true;
      c.taken = true;
      bump();
      result = { status: 'filled', table: b.table, width: b.width, pair: [b.pair[0], b.pair[1]], version };
    } else {
      // 退单：按扣片之后的当刻柜况现算最优替代
      result = { status: 'rejected', table: b.table, width: b.width, alternative: Matcher.recommend(list(), b.width), version };
    }
    orders.set(b.requestId, { requestId: b.requestId, table: b.table, width: b.width, result });
    return ok({ replay: false, result });
  }

  function updatePiece(body) {
    const b = body || {};
    if (typeof b.opId !== 'string' || !b.opId) return bad('opId required');
    // 改动幂等：重送原号只回当时结果，不再复核、不换配
    const seen = ops.get(b.opId);
    if (seen) return ok({ replay: true, result: seen.result });
    if (!Number.isInteger(b.id)) return bad('bad id');
    if (b.width !== undefined && (!Number.isInteger(b.width) || b.width <= 0)) return bad('bad width');
    const p = pieces.get(b.id);
    let result;
    if (!p) {
      result = { status: 'error', reason: 'no-such-piece', id: b.id };
    } else {
      const before = { ...p };
      if (b.width !== undefined) p.width = b.width;
      if (b.cracked !== undefined) p.cracked = !!b.cracked;
      if (b.taken !== undefined) p.taken = !!b.taken;
      bump();
      result = { status: 'ok', id: b.id, before, after: { ...p }, version };
    }
    ops.set(b.opId, { opId: b.opId, result });
    return ok({ replay: false, result });
  }

  return {
    version: () => version,
    mode: () => mode,
    setMode(m) {
      if (!MODES.includes(m)) return bad('bad mode');
      mode = m;
      return ok({ mode });
    },
    cabinet: () => ({ version, mode, pieces: list() }),
    recommend,
    order,
    updatePiece,
    catalog: () => ({
      version,
      entries: [...getCatalog().entries()]
        .map(([width, pair]) => ({ width, pair }))
        .sort((x, y) => x.width - y.width),
    }),
    getPermission: (table) => ({ table, allowed: perm.get(table) !== false }),
    allPermissions: () => ({ tables: [...perm.entries()].map(([table, allowed]) => ({ table, allowed })) }),
    setPermission(table, allowed) {
      if (typeof table !== 'string' || !table) return bad('table required');
      perm.set(table, !!allowed); // 一面旗的起落，比两种配法都快
      return ok({ table, allowed: !!allowed });
    },
    orders: () => [...orders.values()],
    snapshot: () => ({
      version,
      mode,
      pieces: list(),
      remaining: list().filter((p) => !p.taken).map((p) => p.id),
      taken: list().filter((p) => p.taken).map((p) => p.id),
      cracked: list().filter((p) => p.cracked).map((p) => p.id),
      orders: [...orders.values()],
      ops: [...ops.values()],
    }),
  };
}

module.exports = { createStore, mulberry32 };
