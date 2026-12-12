/* 玻璃工坊 · 配片板 —— 领料窗口（甲乙两桌共用，?table= 区分） */
'use strict';
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const table = new URLSearchParams(location.search).get('table') || '甲';
  const board = Board.createBoard();
  const HKEY = 'orders-' + table;
  let lastRec = null;   // 当前推荐 {width, pair}
  let paused = false;

  $('#tbl').textContent = table + ' 桌';

  async function refreshCabinet() {
    const snap = await BoardIO.loadCabinet(board);
    $('#ver').textContent = snap.version;
    $('#mode').textContent = snap.mode === 'catalog' ? '配片册' : '现配';
    $('#grid').innerHTML = snap.pieces.map((p) =>
      `<span class="chip${p.cracked ? ' cracked' : ''}${p.taken ? ' taken' : ''}" title="${p.cracked ? '裂片' : p.taken ? '已出库' : '完好'}">#${p.id}<i>${p.width}</i></span>`
    ).join('');
  }

  async function doRecommend() {
    const w = parseInt($('#w').value, 10);
    if (!Number.isInteger(w)) return;
    const r = await BoardIO.api('GET', '/api/recommend?w=' + w + '&table=' + encodeURIComponent(table));
    lastRec = null;
    if (r.json && r.json.pair) {
      const [a, b] = r.json.pair;
      const [wa, wb] = r.json.widths;
      $('#recOut').innerHTML = `净宽 <b>${w}</b> ＝ 片 <b>#${a}</b>（${wa}）＋ 片 <b>#${b}</b>（${wb}）＋ 接缝 1`;
      lastRec = { width: w, pair: [a, b] };
    } else {
      $('#recOut').textContent = '净宽 ' + w + '：柜中无合格片对';
    }
    $('#order').disabled = paused || !lastRec;
  }

  function showOrder(prefix, reqId, result) {
    if (result.status === 'filled') {
      $('#ordOut').innerHTML = `${prefix}成功单 <code>${esc(reqId.slice(0, 8))}</code>：发片 #${result.pair[0]}、#${result.pair[1]}`;
    } else if (result.status === 'rejected') {
      const alt = result.alternative;
      $('#ordOut').innerHTML = `${prefix}退单 <code>${esc(reqId.slice(0, 8))}</code>：原对不可得。` +
        (alt ? `当刻最优替代：#${alt[0]}、#${alt[1]} <button data-alt="${alt[0]},${alt[1]}">另请替代</button>` : '暂无替代');
    } else {
      $('#ordOut').textContent = `${prefix}${esc(reqId)}：本桌许可暂停，暂不能出料`;
    }
  }

  async function sendOrder(requestId, width, pair) {
    const r = await BoardIO.api('POST', '/api/order', { requestId, table, width, pair });
    return r.json;
  }

  async function doOrder() {
    if (!lastRec) return;
    const requestId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
    const r = await sendOrder(requestId, lastRec.width, lastRec.pair);
    showOrder('', requestId, r.result);
    if (r.result.status !== 'denied') saveHistory(requestId, lastRec.width, lastRec.pair, r.result);
    await refreshCabinet();
  }

  function saveHistory(requestId, width, pair, result) {
    const h = JSON.parse(localStorage.getItem(HKEY) || '[]');
    if (!h.some((o) => o.requestId === requestId)) h.push({ requestId, width, pair, result });
    localStorage.setItem(HKEY, JSON.stringify(h));
    renderHistory();
  }

  function renderHistory() {
    const h = JSON.parse(localStorage.getItem(HKEY) || '[]');
    $('#history').innerHTML = h.map((o) => {
      const r = o.result;
      const desc = r.status === 'filled' ? `成功：#${r.pair[0]}、#${r.pair[1]}`
        : r.status === 'rejected' ? `退单${r.alternative ? `（替代 #${r.alternative[0]}、#${r.alternative[1]}）` : ''}` : '未出料';
      return `<li><code>${esc(o.requestId.slice(0, 8))}</code> 净宽${o.width} ${desc}
        <button data-replay="${esc(o.requestId)}" data-w="${o.width}" data-pair="${o.pair[0]},${o.pair[1]}">重送原号</button></li>`;
    }).join('');
  }

  async function doReplay(btn) {
    const requestId = btn.dataset.replay;
    const width = parseInt(btn.dataset.w, 10);
    const pair = btn.dataset.pair.split(',').map(Number);
    const r = await sendOrder(requestId, width, pair);
    showOrder(r.replay ? '回放 · ' : '', requestId, r.result);
  }

  async function doPiece() {
    const id = parseInt($('#pid').value, 10);
    if (!Number.isInteger(id)) return;
    const body = { opId: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()), id };
    const w = $('#pw').value.trim();
    if (w !== '') body.width = parseInt(w, 10);
    if ($('#pc').checked) body.cracked = true;
    if ($('#pt').checked) body.taken = true;
    const r = await BoardIO.api('POST', '/api/piece', body);
    $('#pieceOut').textContent = r.json && r.json.result && r.json.result.status === 'ok'
      ? `片 #${id} 改动已记（改动单 ${body.opId.slice(0, 8)}，重送原号不再改）`
      : '改动未生效';
    await refreshCabinet();
  }

  async function loadCatalog() {
    const r = await BoardIO.api('GET', '/api/catalog');
    $('#catOut').innerHTML = r.json.entries.length
      ? r.json.entries.map((e) => `<span class="cat">净宽 ${e.width} → #${e.pair[0]}＋#${e.pair[1]}</span>`).join('')
      : '册上暂无合格净宽';
  }

  async function toggleMode() {
    const cur = await BoardIO.api('GET', '/api/mode');
    const next = cur.json.mode === 'catalog' ? 'ondemand' : 'catalog';
    await BoardIO.api('POST', '/api/mode', { mode: next });
    await refreshCabinet();
  }

  async function pollPerm() {
    const r = await BoardIO.api('GET', '/api/permission?table=' + encodeURIComponent(table));
    if (!r.json) return;
    paused = !r.json.allowed;
    $('#perm').textContent = paused ? '许可暂停·可查配不可出料' : '许可正常';
    $('#perm').className = paused ? 'bad' : 'ok';
    $('#order').disabled = paused || !lastRec;
  }

  $('#rec').addEventListener('click', doRecommend);
  $('#order').addEventListener('click', doOrder);
  $('#piece').addEventListener('click', doPiece);
  $('#cat').addEventListener('click', loadCatalog);
  $('#modeBtn').addEventListener('click', toggleMode);
  $('#ordOut').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-alt]');
    if (!b) return;
    lastRec = { width: parseInt($('#w').value, 10), pair: b.dataset.alt.split(',').map(Number) };
    doOrder();
  });
  $('#history').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-replay]');
    if (b) doReplay(b);
  });
  $('#leave').addEventListener('click', () => {
    BoardIO.leave(board);
    $('#grid').innerHTML = '';
    lastRec = null;
    $('#order').disabled = true;
  });

  refreshCabinet().then(renderHistory);
  pollPerm();
  setInterval(pollPerm, 2000);
})();
