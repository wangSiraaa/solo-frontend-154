/* 配片核心算法：浏览器与服务器共用。
 * 规则：两片实物宽度之和 + 接缝 1mm = 窗格净宽；
 * 裂片与已出库片不得入选；同一片不能报两次（同宽须两枚不同实物）；
 * 多解时两枚编号按(小,大)排列，取字典序最小的一对。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Matcher = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const SEAM = 1; // 接缝恰好一毫米

  function usable(p) {
    return !p.cracked && !p.taken; // 裂片、已出库片不得入选
  }

  /* 每个宽度只留编号最小的至多两枚（同宽配对只需最小的两枚实物） */
  function indexByWidth(pieces) {
    const byWidth = new Map();
    for (const p of pieces) {
      if (!usable(p)) continue;
      let e = byWidth.get(p.width);
      if (!e) byWidth.set(p.width, (e = []));
      if (e.length < 2) {
        e.push(p.id);
        if (e.length === 2 && e[1] < e[0]) { const t = e[0]; e[0] = e[1]; e[1] = t; }
      } else if (p.id < e[1]) {
        e[1] = p.id;
        if (e[1] < e[0]) { const t = e[0]; e[0] = e[1]; e[1] = t; }
      }
    }
    return byWidth;
  }

  function better(a, b) { // 字典序 a < b ?
    return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  }

  function norm(x, y) { return x < y ? [x, y] : [y, x]; }

  /* 现配：保留逐片尺寸，接单时现算。换片几乎无需备工。 */
  function recommend(pieces, netWidth) {
    if (!Number.isInteger(netWidth) || netWidth <= SEAM) return null;
    const need = netWidth - SEAM;
    const byWidth = indexByWidth(pieces);
    let best = null;
    for (const [w, ids] of byWidth) {
      const c = need - w;
      if (c < w) continue; // 每对宽度只查一次
      const other = byWidth.get(c);
      if (!other) continue;
      let cand = null;
      if (c === w) {
        if (ids.length >= 2) cand = [ids[0], ids[1]]; // 同一片不能报两次
      } else {
        cand = norm(ids[0], other[0]);
      }
      if (cand && (!best || better(cand, best))) best = cand;
    }
    return best;
  }

  /* 配片册：把柜中完好实片拼得出的每个净宽都记进册；
   * 册上没有的净宽即无合格片对。连续试多窗格时最省工，换库存要重编。 */
  function buildCatalog(pieces) {
    const byWidth = indexByWidth(pieces);
    const widths = [...byWidth.keys()];
    const catalog = new Map(); // 净宽 -> [小编号, 大编号]
    for (let i = 0; i < widths.length; i++) {
      for (let j = i; j < widths.length; j++) {
        const wa = widths[i];
        const wb = widths[j];
        let pair = null;
        if (wa === wb) {
          const ids = byWidth.get(wa);
          if (ids.length >= 2) pair = [ids[0], ids[1]];
        } else {
          pair = norm(byWidth.get(wa)[0], byWidth.get(wb)[0]);
        }
        if (!pair) continue;
        const net = wa + wb + SEAM;
        const cur = catalog.get(net);
        if (!cur || better(pair, cur)) catalog.set(net, pair);
      }
    }
    return catalog;
  }

  return { SEAM, recommend, buildCatalog };
});
