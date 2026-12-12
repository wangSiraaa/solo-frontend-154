/* 领料窗口的本地状态：柜快照、按版本失效的推荐缓存、本桌旧单。
 * 浏览器与验收脚本共用（内存占用验收即测此结构）。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../src/matcher.js'));
  else root.Board = factory(root.Matcher);
})(typeof self !== 'undefined' ? self : this, function (Matcher) {
  'use strict';
  function createBoard() {
    let version = -1;
    let pieces = [];
    let catalog = null;      // 册缓存：柜版本一变即作废
    const recs = new Map();  // 净宽 -> 片对（仅当柜版本未变时有效）
    const orders = [];       // 本桌旧单（按真实开单笔数增长，有界）
    return {
      setCabinet(snap) {
        if (snap.version !== version) { recs.clear(); catalog = null; } // 换片后旧推荐随之失效
        version = snap.version;
        pieces = snap.pieces;
      },
      version() { return version; },
      pieces() { return pieces; },
      recommend(width) {
        if (!recs.has(width)) recs.set(width, Matcher.recommend(pieces, width));
        return recs.get(width);
      },
      getCatalog() {
        if (!catalog) catalog = Matcher.buildCatalog(pieces);
        return catalog;
      },
      recordOrder(o) { orders.push(o); },
      orders() { return orders.slice(); },
      leave() { version = -1; pieces = []; catalog = null; recs.clear(); orders.length = 0; },
    };
  }
  return { createBoard };
});
