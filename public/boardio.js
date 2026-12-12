/* 配片板窗口的柜快照 IO：版本 ETag 校验，再开同柜不重传；离柜清本机缓存。 */
'use strict';
(function () {
  const LS = window.localStorage;
  const CAB_KEY = 'cabinetSnap';
  const ETAG_KEY = 'cabinetEtag';

  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch (e) { /* 空响应 */ }
    return { status: res.status, json, etag: res.headers.get('ETag') };
  }

  /* 柜快照：localStorage 留底 + If-None-Match 校验，版本没变就 304 用旧底 */
  async function loadCabinet(board, onSnap) {
    const etag = LS.getItem(ETAG_KEY);
    const res = await fetch('/api/cabinet', { headers: etag ? { 'If-None-Match': etag } : {} });
    let snap;
    if (res.status === 304) {
      snap = JSON.parse(LS.getItem(CAB_KEY));
    } else {
      snap = await res.json();
      LS.setItem(CAB_KEY, JSON.stringify(snap));
      LS.setItem(ETAG_KEY, res.headers.get('ETag'));
    }
    board.setCabinet(snap); // 版本一变，本机旧推荐随之失效
    if (onSnap) onSnap(snap);
    return snap;
  }

  function leave(board) {
    board.leave();
    LS.removeItem(CAB_KEY);
    LS.removeItem(ETAG_KEY);
  }

  window.BoardIO = { api, loadCabinet, leave };
})();
