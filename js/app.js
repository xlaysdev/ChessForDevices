/* app.js - UI for Chess for Devices. Depends on js/engine.js (window.ChessEngine). */
(function () {
  'use strict';

  var E = window.ChessEngine;
  var Position = E.Position, WHITE = E.WHITE, BLACK = E.BLACK, LEVELS = E.LEVELS, START_FEN = E.START_FEN;
  var KING = E.KING;
  var STORE_KEY = 'chessfordevices.v1';
  var DEFAULT_LEVEL = 2;
  // Solid glyphs for both colours (index = piece type); U+FE0E asks for text, not emoji, presentation.
  var GLYPH = ['', '\u265F\uFE0E', '\u265E\uFE0E', '\u265D\uFE0E', '\u265C\uFE0E', '\u265B\uFE0E', '\u265A\uFE0E'];
  var FILES = 'abcdefgh';

  function $(id) { return document.getElementById(id); }
  var boardEl = $('board'), statusEl = $('status'), movesEl = $('moves');
  var sideSel = $('side'), levelSel = $('level');
  var newBtn = $('new'), undoBtn = $('undo'), flipBtn = $('flip');
  var promoEl = $('promo'), promoButtons = $('promo-buttons');
  var bannerEl = $('banner'), bannerText = $('banner-text'), bannerNew = $('banner-new');

  /* ---------- game state ---------- */
  var pos = new Position();
  var movesUci = [], movesSan = [], movesFT = [];
  var humanSide = WHITE, level = DEFAULT_LEVEL, flipped = false;
  var selected = -1, targets = [];
  var over = false, result = null, thinking = false, errorMsg = '';
  var gameToken = 0, promoPending = null;

  /* ---------- robot host: Web Worker with a main-thread fallback ---------- */
  var host = (function () {
    var worker = null, broken = false, pending = null, nextId = 1;

    function runFallback(id, job) {
      setTimeout(function () {
        if (!pending || pending.id !== id) return;
        var p = pending;
        try {
          var r = E.think(job.startFen, job.moves, job.level, { maxTimeMs: 1500 });
          if (pending && pending.id === id) { pending = null; p.resolve(r); }
        } catch (err) {
          if (pending && pending.id === id) { pending = null; p.reject(err); }
        }
      }, 40);
    }

    function spawn() {
      if (broken || typeof Worker === 'undefined') { broken = true; return null; }
      try {
        var w = new Worker('js/worker.js');
        w.onmessage = function (ev) {
          var d = ev.data;
          if (!pending || d.id !== pending.id) return;
          var p = pending; pending = null;
          if (d.ok) p.resolve(d); else p.reject(new Error(d.error));
        };
        w.onerror = function (ev) {
          if (ev && ev.preventDefault) ev.preventDefault();
          try { w.terminate(); } catch (e) { /* ignore */ }
          if (worker === w) worker = null;
          broken = true;
          if (pending) runFallback(pending.id, pending.job);
        };
        return w;
      } catch (err) {
        broken = true;
        return null;
      }
    }

    return {
      think: function (job) {
        return new Promise(function (resolve, reject) {
          var id = nextId++;
          pending = { id: id, job: job, resolve: resolve, reject: reject };
          if (!worker) worker = spawn();
          if (worker) worker.postMessage({ id: id, startFen: job.startFen, moves: job.moves, level: job.level });
          else runFallback(id, job);
        });
      },
      cancel: function () {
        pending = null;
        if (worker) { try { worker.terminate(); } catch (e) { /* ignore */ } worker = null; }
      }
    };
  })();

  /* ---------- persistence ---------- */
  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        humanSide: humanSide, level: level, flipped: flipped, moves: movesUci
      }));
    } catch (e) { /* storage unavailable: play on without saving */ }
  }

  function loadSaved() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      var d = JSON.parse(raw);
      if (!d || !Array.isArray(d.moves)) return null;
      return d;
    } catch (e) { return null; }
  }

  /* ---------- helpers ---------- */
  function clampLevel(v) {
    v = parseInt(v, 10);
    if (isNaN(v)) return DEFAULT_LEVEL;
    return Math.max(0, Math.min(LEVELS.length - 1, v));
  }
  function isOwn(sq) { var v = pos.b[sq]; return humanSide === WHITE ? v > 0 : v < 0; }
  function canHumanMove() { return !over && !thinking && !promoPending && pos.side === humanSide; }
  function canUndo() { return movesUci.length > (humanSide === BLACK ? 1 : 0); }

  function computeTargets(from) {
    var out = [], seen = {}, moves = pos.legalMoves();
    for (var i = 0; i < moves.length; i++) {
      var m = moves[i];
      if ((m & 63) !== from) continue;
      var to = (m >> 6) & 63;
      if (seen[to]) continue;
      seen[to] = true;
      out.push({ to: to, cap: ((m >> 15) & 3) !== 0 });
    }
    return out;
  }
  function findTarget(sq) {
    for (var i = 0; i < targets.length; i++) if (targets[i].to === sq) return true;
    return false;
  }

  /* ---------- moves ---------- */
  function applyMove(m) {
    var san = pos.toSAN(m), uci = pos.moveToUCI(m);
    pos.make(m);
    movesUci.push(uci); movesSan.push(san);
    movesFT.push({ from: m & 63, to: (m >> 6) & 63 });
    selected = -1; targets = []; errorMsg = '';
    result = pos.status();
    over = result.over;
    save();
    render();
    if (!over) maybeRobot();
  }

  function tryMove(from, to) {
    var legal = pos.legalMoves(), ms = [];
    for (var i = 0; i < legal.length; i++) {
      if ((legal[i] & 63) === from && ((legal[i] >> 6) & 63) === to) ms.push(legal[i]);
    }
    if (!ms.length) return;
    if (ms.length === 1) { applyMove(ms[0]); return; }
    showPromo(ms);
  }

  function showPromo(ms) {
    promoPending = ms;
    promoButtons.textContent = '';
    var order = [5, 4, 3, 2], cls = humanSide === WHITE ? 'w' : 'b';
    order.forEach(function (pt) {
      var mv = 0;
      for (var i = 0; i < ms.length; i++) if (((ms[i] >> 12) & 7) === pt) mv = ms[i];
      if (!mv) return;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = cls;
      btn.textContent = GLYPH[pt];
      btn.setAttribute('aria-label', ['', '', 'Knight', 'Bishop', 'Rook', 'Queen'][pt]);
      btn.addEventListener('click', function () { hidePromo(); applyMove(mv); });
      promoButtons.appendChild(btn);
    });
    promoEl.hidden = false;
    render();
  }
  function hidePromo() { promoPending = null; promoEl.hidden = true; }
  promoEl.addEventListener('click', function (e) {
    if (e.target === promoEl) { hidePromo(); selected = -1; targets = []; render(); }
  });

  function maybeRobot() {
    if (over || thinking || pos.side === humanSide) return;
    thinking = true;
    var token = ++gameToken;
    render();
    host.think({ startFen: START_FEN, moves: movesUci.slice(), level: level }).then(function (r) {
      if (token !== gameToken) return;
      thinking = false;
      var m = pos.uciToMove(r.uci);
      if (!m) { errorMsg = 'The robot returned an illegal move. Start a new game.'; render(); return; }
      applyMove(m);
    }, function (err) {
      if (token !== gameToken) return;
      thinking = false;
      errorMsg = 'Robot error: ' + (err && err.message ? err.message : err);
      render();
    });
  }

  function newGame(choice) {
    var side = choice === 'r' ? (Math.random() < 0.5 ? WHITE : BLACK) : (choice === 'b' ? BLACK : WHITE);
    gameToken++;
    host.cancel();
    hidePromo();
    thinking = false; errorMsg = '';
    pos = new Position();
    movesUci = []; movesSan = []; movesFT = [];
    humanSide = side;
    flipped = side === BLACK;
    level = clampLevel(levelSel.value);
    selected = -1; targets = [];
    result = pos.status(); over = false;
    save();
    render();
    maybeRobot();
  }

  function undo() {
    if (!canUndo()) return;
    gameToken++;
    host.cancel();
    hidePromo();
    thinking = false; errorMsg = '';
    do {
      pos.unmake(); movesUci.pop(); movesSan.pop(); movesFT.pop();
    } while (pos.side !== humanSide && movesUci.length > 0);
    selected = -1; targets = [];
    result = pos.status(); over = result.over;
    save();
    render();
    maybeRobot();
  }

  function restore(d) {
    var p = new Position(), uci = [], san = [], ft = [];
    for (var i = 0; i < d.moves.length; i++) {
      var m = p.uciToMove(d.moves[i]);
      if (!m) return false;
      san.push(p.toSAN(m)); uci.push(d.moves[i]); ft.push({ from: m & 63, to: (m >> 6) & 63 });
      p.make(m);
    }
    pos = p; movesUci = uci; movesSan = san; movesFT = ft;
    humanSide = d.humanSide === BLACK ? BLACK : WHITE;
    level = clampLevel(d.level);
    flipped = !!d.flipped;
    result = pos.status(); over = result.over;
    return true;
  }

  /* ---------- rendering ---------- */
  function statusText() {
    if (errorMsg) return errorMsg;
    if (over && result) {
      switch (result.type) {
        case 'checkmate': return result.winner === humanSide ? 'Checkmate \u2014 you win!' : 'Checkmate \u2014 the robot wins.';
        case 'stalemate': return 'Draw by stalemate.';
        case 'insufficient': return 'Draw \u2014 not enough material to checkmate.';
        case 'repetition': return 'Draw by threefold repetition.';
        case 'fifty': return 'Draw by the 50-move rule.';
      }
    }
    if (thinking) return 'Robot is thinking\u2026';
    return (pos.inCheck() ? 'Check! ' : '') + 'Your move (' + (humanSide === WHITE ? 'White' : 'Black') + ')';
  }

  function render() {
    var frag = document.createDocumentFragment();
    var inCheck = !over && pos.inCheck(), kingSq = pos.ks[pos.side];
    var last = movesFT.length ? movesFT[movesFT.length - 1] : null;
    for (var row = 0; row < 8; row++) {
      for (var col = 0; col < 8; col++) {
        var file = flipped ? 7 - col : col, rank = flipped ? row : 7 - row, sq = rank * 8 + file;
        var d = document.createElement('div');
        var cls = 'sq ' + (((file + rank) & 1) ? 'light' : 'dark');
        if (last && (sq === last.from || sq === last.to)) cls += ' last';
        if (sq === selected) cls += ' sel';
        if (inCheck && sq === kingSq) cls += ' check';
        for (var t = 0; t < targets.length; t++) {
          if (targets[t].to === sq) { cls += ' target' + (targets[t].cap ? ' cap' : ''); break; }
        }
        d.className = cls;
        d.setAttribute('data-sq', sq);
        var v = pos.b[sq];
        if (v) {
          var pc = document.createElement('span');
          pc.className = 'pc ' + (v > 0 ? 'w' : 'b');
          pc.textContent = GLYPH[v > 0 ? v : -v];
          d.appendChild(pc);
        }
        if (col === 0) { var rl = document.createElement('span'); rl.className = 'coord rank'; rl.textContent = rank + 1; d.appendChild(rl); }
        if (row === 7) { var fl = document.createElement('span'); fl.className = 'coord file'; fl.textContent = FILES[file]; d.appendChild(fl); }
        frag.appendChild(d);
      }
    }
    boardEl.textContent = '';
    boardEl.appendChild(frag);

    statusEl.textContent = statusText();
    undoBtn.disabled = !canUndo();

    movesEl.textContent = '';
    if (!movesSan.length) {
      var em = document.createElement('span'); em.className = 'empty'; em.textContent = 'No moves yet.'; movesEl.appendChild(em);
    } else {
      for (var i = 0; i < movesSan.length; i += 2) {
        var n = document.createElement('span'); n.className = 'n'; n.textContent = (i / 2 + 1) + '.';
        var w = document.createElement('span'); w.textContent = movesSan[i];
        var b = document.createElement('span'); b.textContent = movesSan[i + 1] || '';
        movesEl.appendChild(n); movesEl.appendChild(w); movesEl.appendChild(b);
      }
      movesEl.scrollTop = movesEl.scrollHeight;
    }

    if (over && result && !promoPending) { bannerText.textContent = statusText(); bannerEl.hidden = false; }
    else bannerEl.hidden = true;
  }

  /* ---------- input: tap/click to select + move, or drag ---------- */
  var drag = null;

  function sqFromPoint(x, y) {
    var r = boardEl.getBoundingClientRect();
    var fx = (x - r.left) / r.width, fy = (y - r.top) / r.height;
    if (fx < 0 || fx >= 1 || fy < 0 || fy >= 1) return -1;
    var col = Math.floor(fx * 8), row = Math.floor(fy * 8);
    var file = flipped ? 7 - col : col, rank = flipped ? row : 7 - row;
    return rank * 8 + file;
  }

  function clearDrag() {
    if (drag && drag.ghost && drag.ghost.parentNode) drag.ghost.parentNode.removeChild(drag.ghost);
    drag = null;
  }

  boardEl.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!canHumanMove()) return;
    var sq = sqFromPoint(e.clientX, e.clientY);
    if (sq < 0) return;
    e.preventDefault();
    if (selected >= 0 && findTarget(sq)) { var from = selected; tryMove(from, sq); return; }
    if (isOwn(sq)) {
      var wasSelected = selected === sq;
      selected = sq; targets = computeTargets(sq);
      drag = { from: sq, startX: e.clientX, startY: e.clientY, active: false, ghost: null, wasSelected: wasSelected };
      render();
      try { boardEl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    } else {
      selected = -1; targets = [];
      render();
    }
  });

  boardEl.addEventListener('pointermove', function (e) {
    if (!drag) return;
    if (!drag.active) {
      var dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
      if (dx * dx + dy * dy < 36) return;
      drag.active = true;
      var v = pos.b[drag.from];
      var g = document.createElement('div');
      g.className = 'ghost ' + (v > 0 ? 'w' : 'b');
      g.textContent = GLYPH[v > 0 ? v : -v];
      g.style.fontSize = (boardEl.getBoundingClientRect().width / 8 * 0.95) + 'px';
      document.body.appendChild(g);
      drag.ghost = g;
      var src = boardEl.querySelector('[data-sq="' + drag.from + '"] .pc');
      if (src) src.classList.add('hidden');
    }
    drag.ghost.style.left = e.clientX + 'px';
    drag.ghost.style.top = e.clientY + 'px';
  });

  function endDrag(e, cancelled) {
    if (!drag) return;
    var d = drag;
    clearDrag();
    if (d.active) {
      var to = cancelled ? -1 : sqFromPoint(e.clientX, e.clientY);
      if (to >= 0 && to !== d.from && findTarget(to)) tryMove(d.from, to);
      else render();
    } else if (!cancelled && d.wasSelected) {
      selected = -1; targets = [];
      render();
    }
  }
  boardEl.addEventListener('pointerup', function (e) { endDrag(e, false); });
  boardEl.addEventListener('pointercancel', function (e) { endDrag(e, true); });
  boardEl.addEventListener('contextmenu', function (e) { e.preventDefault(); });

  /* ---------- controls ---------- */
  LEVELS.forEach(function (lv, i) {
    var o = document.createElement('option');
    o.value = String(i); o.textContent = (i + 1) + ' \u00b7 ' + lv.name;
    levelSel.appendChild(o);
  });

  newBtn.addEventListener('click', function () {
    if (movesUci.length > 0 && !over && !window.confirm('Start a new game? The current game will be lost.')) return;
    newGame(sideSel.value);
  });
  bannerNew.addEventListener('click', function () { newGame(sideSel.value); });
  undoBtn.addEventListener('click', undo);
  flipBtn.addEventListener('click', function () { flipped = !flipped; save(); render(); });
  levelSel.addEventListener('change', function () { level = clampLevel(levelSel.value); save(); });
  window.addEventListener('pagehide', function () { host.cancel(); });

  /* ---------- start ---------- */
  var saved = loadSaved();
  if (saved && restore(saved)) {
    levelSel.value = String(level);
    sideSel.value = humanSide === BLACK ? 'b' : 'w';
    render();
    maybeRobot();
  } else {
    levelSel.value = String(DEFAULT_LEVEL);
    sideSel.value = 'w';
    newGame('w');
  }
})();
