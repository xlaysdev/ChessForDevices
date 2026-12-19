/* engine.js - dependency-free chess rules, evaluation and search.
 *
 * Loaded three ways: as a classic <script> in the page (window.ChessEngine),
 * with importScripts() inside js/worker.js, and with require() in Node (tests).
 *
 * Board: Int8Array(64), square = rank * 8 + file, a1 = 0, h8 = 63.
 * Pieces: +1..+6 white P N B R Q K, -1..-6 black.
 * Move: int = from | to << 6 | promo << 12 | flags << 15.
 */
(function () {
  'use strict';

  var WHITE = 0, BLACK = 1;
  var PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
  var CAP = 1, EP = 2, DBL = 4, CASTLE = 8;
  var CR_WK = 1, CR_WQ = 2, CR_BK = 4, CR_BQ = 8;
  var START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  var FILES = 'abcdefgh';
  var PIECE_CHARS = 'PNBRQK';
  var PROMO_ORDER = [QUEEN, ROOK, BISHOP, KNIGHT];

  function sqName(sq) { return FILES[sq & 7] + ((sq >> 3) + 1); }
  function parseSq(s) {
    if (!/^[a-h][1-8]$/.test(s)) return -1;
    return (s.charCodeAt(1) - 49) * 8 + (s.charCodeAt(0) - 97);
  }

  var CR_MASK = new Int8Array(64).fill(15);
  CR_MASK[4] = 15 & ~(CR_WK | CR_WQ);
  CR_MASK[0] = 15 & ~CR_WQ;
  CR_MASK[7] = 15 & ~CR_WK;
  CR_MASK[60] = 15 & ~(CR_BK | CR_BQ);
  CR_MASK[56] = 15 & ~CR_BQ;
  CR_MASK[63] = 15 & ~CR_BK;

  /* ---------- precomputed geometry ---------- */
  var KNIGHT_TARGETS = [], KING_TARGETS = [], RAYS = [];
  // dirs 0..3 are rook directions, 4..7 are bishop directions
  var DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
  var KNIGHT_D = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
  (function () {
    for (var sq = 0; sq < 64; sq++) {
      var f = sq & 7, r = sq >> 3, kn = [], kg = [], rays = [], i;
      for (i = 0; i < 8; i++) {
        var nf = f + KNIGHT_D[i][0], nr = r + KNIGHT_D[i][1];
        if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) kn.push(nr * 8 + nf);
      }
      for (i = 0; i < 8; i++) {
        var ray = [], gf = f + DIRS[i][0], gr = r + DIRS[i][1];
        while (gf >= 0 && gf < 8 && gr >= 0 && gr < 8) {
          ray.push(gr * 8 + gf);
          gf += DIRS[i][0];
          gr += DIRS[i][1];
        }
        rays.push(ray);
        if (ray.length) kg.push(ray[0]);
      }
      KNIGHT_TARGETS.push(kn);
      KING_TARGETS.push(kg);
      RAYS.push(rays);
    }
  })();

  /* ---------- Zobrist hashing (two 32-bit halves) ---------- */
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) | 0;
    };
  }
  var rnd = mulberry32(0x9E3779B9);
  var Z_PIECE_LO = new Int32Array(12 * 64), Z_PIECE_HI = new Int32Array(12 * 64);
  var Z_CR_LO = new Int32Array(16), Z_CR_HI = new Int32Array(16);
  var Z_EP_LO = new Int32Array(8), Z_EP_HI = new Int32Array(8);
  var Z_SIDE_LO, Z_SIDE_HI;
  (function () {
    var i;
    for (i = 0; i < 768; i++) { Z_PIECE_LO[i] = rnd(); Z_PIECE_HI[i] = rnd(); }
    for (i = 0; i < 16; i++) { Z_CR_LO[i] = rnd(); Z_CR_HI[i] = rnd(); }
    for (i = 0; i < 8; i++) { Z_EP_LO[i] = rnd(); Z_EP_HI[i] = rnd(); }
    Z_SIDE_LO = rnd(); Z_SIDE_HI = rnd();
  })();
  function pieceIndex(p) { return p > 0 ? p - 1 : 5 - p; }

  /* ---------- Position ---------- */
  function Position(fen) {
    this.b = new Int8Array(64);
    this.side = WHITE;
    this.cr = 0;
    this.ep = -1;
    this.half = 0;
    this.full = 1;
    this.ks = [4, 60];
    this.lo = 0;
    this.hi = 0;
    this.hLo = []; this.hHi = []; this.hCr = []; this.hEp = [];
    this.hHalf = []; this.hCap = []; this.hMove = [];
    this.setFEN(fen || START_FEN);
  }
  var PP = Position.prototype;

  PP.setFEN = function (fen) {
    var parts = String(fen).trim().split(/\s+/);
    if (parts.length < 4) throw new Error('Bad FEN: needs at least 4 fields');
    var rows = parts[0].split('/');
    if (rows.length !== 8) throw new Error('Bad FEN: need 8 ranks');
    var b = new Int8Array(64), kings = [0, 0], i, j;
    for (i = 0; i < 8; i++) {
      var rank = 7 - i, file = 0;
      for (j = 0; j < rows[i].length; j++) {
        var ch = rows[i][j];
        if (ch >= '1' && ch <= '8') {
          file += +ch;
        } else {
          var idx = PIECE_CHARS.indexOf(ch.toUpperCase());
          if (idx < 0 || file > 7) throw new Error('Bad FEN: piece placement');
          var sign = ch === ch.toUpperCase() ? 1 : -1;
          b[rank * 8 + file] = sign * (idx + 1);
          if (idx === 5) kings[sign > 0 ? 0 : 1]++;
          file++;
        }
      }
      if (file !== 8) throw new Error('Bad FEN: rank length');
    }
    if (kings[0] !== 1 || kings[1] !== 1) throw new Error('Bad FEN: need exactly one king per side');
    this.b.set(b);
    this.side = parts[1] === 'b' ? BLACK : WHITE;
    var cr = 0, c = parts[2] || '-';
    if (c.indexOf('K') >= 0 && b[4] === KING && b[7] === ROOK) cr |= CR_WK;
    if (c.indexOf('Q') >= 0 && b[4] === KING && b[0] === ROOK) cr |= CR_WQ;
    if (c.indexOf('k') >= 0 && b[60] === -KING && b[63] === -ROOK) cr |= CR_BK;
    if (c.indexOf('q') >= 0 && b[60] === -KING && b[56] === -ROOK) cr |= CR_BQ;
    this.cr = cr;
    this.ep = -1;
    if (parts[3] !== '-') {
      var e = parseSq(parts[3]);
      if (e >= 0 && (e >> 3) === (this.side === WHITE ? 5 : 2)) this.ep = e;
    }
    this.half = parseInt(parts[4], 10) || 0;
    this.full = parseInt(parts[5], 10) || 1;
    for (i = 0; i < 64; i++) {
      if (b[i] === KING) this.ks[0] = i;
      else if (b[i] === -KING) this.ks[1] = i;
    }
    this.hLo.length = 0; this.hHi.length = 0; this.hCr.length = 0; this.hEp.length = 0;
    this.hHalf.length = 0; this.hCap.length = 0; this.hMove.length = 0;
    this.computeHash();
  };

  PP.getFEN = function () {
    var s = '', r, f, empty;
    for (r = 7; r >= 0; r--) {
      empty = 0;
      for (f = 0; f < 8; f++) {
        var v = this.b[r * 8 + f];
        if (!v) { empty++; continue; }
        if (empty) { s += empty; empty = 0; }
        var ch = PIECE_CHARS[Math.abs(v) - 1];
        s += v > 0 ? ch : ch.toLowerCase();
      }
      if (empty) s += empty;
      if (r > 0) s += '/';
    }
    var cr = '';
    if (this.cr & CR_WK) cr += 'K';
    if (this.cr & CR_WQ) cr += 'Q';
    if (this.cr & CR_BK) cr += 'k';
    if (this.cr & CR_BQ) cr += 'q';
    return s + ' ' + (this.side === WHITE ? 'w' : 'b') + ' ' + (cr || '-') + ' ' +
      (this.ep >= 0 ? sqName(this.ep) : '-') + ' ' + this.half + ' ' + this.full;
  };

  PP.computeHash = function () {
    var lo = 0, hi = 0, sq;
    for (sq = 0; sq < 64; sq++) {
      var p = this.b[sq];
      if (p) { var i = pieceIndex(p) * 64 + sq; lo ^= Z_PIECE_LO[i]; hi ^= Z_PIECE_HI[i]; }
    }
    lo ^= Z_CR_LO[this.cr]; hi ^= Z_CR_HI[this.cr];
    if (this.ep >= 0) { lo ^= Z_EP_LO[this.ep & 7]; hi ^= Z_EP_HI[this.ep & 7]; }
    if (this.side === BLACK) { lo ^= Z_SIDE_LO; hi ^= Z_SIDE_HI; }
    this.lo = lo | 0;
    this.hi = hi | 0;
  };

  PP.xPiece = function (p, sq) {
    var i = pieceIndex(p) * 64 + sq;
    this.lo ^= Z_PIECE_LO[i];
    this.hi ^= Z_PIECE_HI[i];
  };

  PP.isAttacked = function (sq, by) {
    var b = this.b, s = by === WHITE ? 1 : -1, f = sq & 7, i, j, t, v, ray, list;
    if (by === WHITE) {
      if (f > 0 && b[sq - 9] === PAWN) return true;
      if (f < 7 && b[sq - 7] === PAWN) return true;
    } else {
      if (f < 7 && b[sq + 9] === -PAWN) return true;
      if (f > 0 && b[sq + 7] === -PAWN) return true;
    }
    list = KNIGHT_TARGETS[sq];
    for (i = 0; i < list.length; i++) if (b[list[i]] === s * KNIGHT) return true;
    list = KING_TARGETS[sq];
    for (i = 0; i < list.length; i++) if (b[list[i]] === s * KING) return true;
    for (i = 0; i < 4; i++) {
      ray = RAYS[sq][i];
      for (j = 0; j < ray.length; j++) {
        t = ray[j]; v = b[t];
        if (v !== 0) { if (v === s * ROOK || v === s * QUEEN) return true; break; }
      }
    }
    for (i = 4; i < 8; i++) {
      ray = RAYS[sq][i];
      for (j = 0; j < ray.length; j++) {
        t = ray[j]; v = b[t];
        if (v !== 0) { if (v === s * BISHOP || v === s * QUEEN) return true; break; }
      }
    }
    return false;
  };

  PP.inCheck = function () { return this.isAttacked(this.ks[this.side], this.side ^ 1); };

  PP.genPseudo = function (out, capsOnly) {
    var b = this.b, side = this.side, us = side === WHITE ? 1 : -1, from, i, j, t, tp, p, f, r, ray, list, d, q;
    for (from = 0; from < 64; from++) {
      p = b[from] * us;
      if (p <= 0) continue;
      f = from & 7; r = from >> 3;
      if (p === PAWN) {
        var dir = us === 1 ? 8 : -8, startRank = us === 1 ? 1 : 6, promoRank = us === 1 ? 6 : 1;
        var to = from + dir;
        if (b[to] === 0) {
          if (r === promoRank) {
            if (capsOnly) out.push(from | (to << 6) | (QUEEN << 12));
            else for (q = 0; q < 4; q++) out.push(from | (to << 6) | (PROMO_ORDER[q] << 12));
          } else if (!capsOnly) {
            out.push(from | (to << 6));
            if (r === startRank && b[to + dir] === 0) out.push(from | ((to + dir) << 6) | (DBL << 15));
          }
        }
        for (d = -1; d <= 1; d += 2) {
          var nf = f + d;
          if (nf < 0 || nf > 7) continue;
          t = from + dir + d;
          tp = b[t] * us;
          if (tp < 0) {
            if (r === promoRank) {
              for (q = 0; q < 4; q++) out.push(from | (t << 6) | (PROMO_ORDER[q] << 12) | (CAP << 15));
            } else out.push(from | (t << 6) | (CAP << 15));
          } else if (tp === 0 && t === this.ep) {
            out.push(from | (t << 6) | ((CAP | EP) << 15));
          }
        }
      } else if (p === KNIGHT) {
        list = KNIGHT_TARGETS[from];
        for (i = 0; i < list.length; i++) {
          t = list[i]; tp = b[t] * us;
          if (tp > 0) continue;
          if (tp < 0) out.push(from | (t << 6) | (CAP << 15));
          else if (!capsOnly) out.push(from | (t << 6));
        }
      } else if (p === KING) {
        list = KING_TARGETS[from];
        for (i = 0; i < list.length; i++) {
          t = list[i]; tp = b[t] * us;
          if (tp > 0) continue;
          if (tp < 0) out.push(from | (t << 6) | (CAP << 15));
          else if (!capsOnly) out.push(from | (t << 6));
        }
        var base = us === 1 ? 0 : 56;
        if (!capsOnly && from === base + 4) {
          var kR = us === 1 ? CR_WK : CR_BK, qR = us === 1 ? CR_WQ : CR_BQ, enemy = side ^ 1;
          if ((this.cr & (kR | qR)) && !this.isAttacked(from, enemy)) {
            if ((this.cr & kR) && b[base + 7] === us * ROOK && b[base + 5] === 0 && b[base + 6] === 0 &&
                !this.isAttacked(base + 5, enemy) && !this.isAttacked(base + 6, enemy)) {
              out.push(from | ((base + 6) << 6) | (CASTLE << 15));
            }
            if ((this.cr & qR) && b[base] === us * ROOK && b[base + 1] === 0 && b[base + 2] === 0 && b[base + 3] === 0 &&
                !this.isAttacked(base + 3, enemy) && !this.isAttacked(base + 2, enemy)) {
              out.push(from | ((base + 2) << 6) | (CASTLE << 15));
            }
          }
        }
      } else {
        var d0 = p === BISHOP ? 4 : 0, d1 = p === ROOK ? 4 : 8;
        for (d = d0; d < d1; d++) {
          ray = RAYS[from][d];
          for (j = 0; j < ray.length; j++) {
            t = ray[j]; tp = b[t] * us;
            if (tp === 0) { if (!capsOnly) out.push(from | (t << 6)); }
            else { if (tp < 0) out.push(from | (t << 6) | (CAP << 15)); break; }
          }
        }
      }
    }
  };

  PP.make = function (m) {
    var b = this.b, from = m & 63, to = (m >> 6) & 63, promo = (m >> 12) & 7, fl = m >> 15;
    var side = this.side, us = side === WHITE ? 1 : -1, piece = b[from];
    this.hLo.push(this.lo); this.hHi.push(this.hi); this.hCr.push(this.cr);
    this.hEp.push(this.ep); this.hHalf.push(this.half); this.hMove.push(m);
    this.lo ^= Z_CR_LO[this.cr]; this.hi ^= Z_CR_HI[this.cr];
    if (this.ep >= 0) { this.lo ^= Z_EP_LO[this.ep & 7]; this.hi ^= Z_EP_HI[this.ep & 7]; }
    var capSq = (fl & EP) ? to - 8 * us : to;
    var captured = b[capSq];
    this.hCap.push(captured);
    if (captured !== 0) { this.xPiece(captured, capSq); b[capSq] = 0; }
    this.xPiece(piece, from);
    b[from] = 0;
    var placed = promo ? us * promo : piece;
    b[to] = placed;
    this.xPiece(placed, to);
    if (fl & CASTLE) {
      var rf = to > from ? from + 3 : from - 4, rt = to > from ? from + 1 : from - 1, rook = b[rf];
      this.xPiece(rook, rf); b[rf] = 0; b[rt] = rook; this.xPiece(rook, rt);
    }
    var abs = piece < 0 ? -piece : piece;
    if (abs === KING) this.ks[side] = to;
    this.cr &= CR_MASK[from] & CR_MASK[to];
    this.ep = -1;
    if (fl & DBL) {
      var ef = to & 7, enemyPawn = -us * PAWN;
      if ((ef > 0 && b[to - 1] === enemyPawn) || (ef < 7 && b[to + 1] === enemyPawn)) this.ep = (from + to) >> 1;
    }
    this.half = (abs === PAWN || captured !== 0) ? 0 : this.half + 1;
    if (side === BLACK) this.full++;
    this.side ^= 1;
    this.lo ^= Z_SIDE_LO; this.hi ^= Z_SIDE_HI;
    this.lo ^= Z_CR_LO[this.cr]; this.hi ^= Z_CR_HI[this.cr];
    if (this.ep >= 0) { this.lo ^= Z_EP_LO[this.ep & 7]; this.hi ^= Z_EP_HI[this.ep & 7]; }
  };

  PP.makeNull = function () {
    this.hLo.push(this.lo); this.hHi.push(this.hi); this.hCr.push(this.cr);
    this.hEp.push(this.ep); this.hHalf.push(this.half); this.hMove.push(0); this.hCap.push(0);
    if (this.ep >= 0) { this.lo ^= Z_EP_LO[this.ep & 7]; this.hi ^= Z_EP_HI[this.ep & 7]; }
    this.ep = -1;
    this.side ^= 1;
    this.lo ^= Z_SIDE_LO; this.hi ^= Z_SIDE_HI;
    this.half++;
  };

  PP.unmake = function () {
    var b = this.b, m = this.hMove.pop();
    this.cr = this.hCr.pop(); this.ep = this.hEp.pop(); this.half = this.hHalf.pop();
    this.lo = this.hLo.pop(); this.hi = this.hHi.pop();
    var captured = this.hCap.pop();
    this.side ^= 1;
    if (m === 0) return; // null move
    var from = m & 63, to = (m >> 6) & 63, promo = (m >> 12) & 7, fl = m >> 15;
    var side = this.side, us = side === WHITE ? 1 : -1;
    if (side === BLACK) this.full--;
    var piece = promo ? us * PAWN : b[to];
    b[from] = piece;
    b[to] = 0;
    if (captured !== 0) b[(fl & EP) ? to - 8 * us : to] = captured;
    if (fl & CASTLE) {
      var rf = to > from ? from + 3 : from - 4, rt = to > from ? from + 1 : from - 1;
      b[rf] = b[rt]; b[rt] = 0;
    }
    if (piece === KING || piece === -KING) this.ks[side] = from;
  };

  PP.legalMoves = function () {
    var pseudo = [], out = [], us = this.side, i;
    this.genPseudo(pseudo, false);
    for (i = 0; i < pseudo.length; i++) {
      this.make(pseudo[i]);
      if (!this.isAttacked(this.ks[us], this.side)) out.push(pseudo[i]);
      this.unmake();
    }
    return out;
  };

  PP.isRepetition = function (count) {
    var n = this.hLo.length, c = 1;
    for (var i = n - 2; i >= 0 && i >= n - this.half; i -= 2) {
      if (this.hLo[i] === this.lo && this.hHi[i] === this.hi) c++;
    }
    return c >= count;
  };

  PP.insufficientMaterial = function () {
    var minors = 0, bishopColors = 0, knights = 0, bishops = 0, sq, v;
    for (sq = 0; sq < 64; sq++) {
      v = this.b[sq]; if (v < 0) v = -v;
      if (v === 0 || v === KING) continue;
      if (v === PAWN || v === ROOK || v === QUEEN) return false;
      minors++;
      if (v === KNIGHT) knights++;
      else { bishops++; bishopColors |= 1 << (((sq >> 3) + (sq & 7)) & 1); }
    }
    if (minors <= 1) return true;
    if (knights === 0 && bishops === minors && (bishopColors === 1 || bishopColors === 2)) return true;
    return false;
  };

  PP.status = function () {
    var moves = this.legalMoves();
    if (moves.length === 0) {
      return this.inCheck() ? { over: true, type: 'checkmate', winner: this.side ^ 1 }
                            : { over: true, type: 'stalemate', winner: null };
    }
    if (this.insufficientMaterial()) return { over: true, type: 'insufficient', winner: null };
    if (this.isRepetition(3)) return { over: true, type: 'repetition', winner: null };
    if (this.half >= 100) return { over: true, type: 'fifty', winner: null };
    return { over: false, type: null, winner: null };
  };

  PP.moveToUCI = function (m) {
    var promo = (m >> 12) & 7;
    return sqName(m & 63) + sqName((m >> 6) & 63) + (promo ? 'xxnbrq'[promo] : '');
  };

  PP.uciToMove = function (uci) {
    var moves = this.legalMoves();
    for (var i = 0; i < moves.length; i++) if (this.moveToUCI(moves[i]) === uci) return moves[i];
    return 0;
  };

  PP.toSAN = function (m) {
    var b = this.b, from = m & 63, to = (m >> 6) & 63, promo = (m >> 12) & 7, fl = m >> 15;
    var piece = Math.abs(b[from]), s, i;
    if (fl & CASTLE) {
      s = to > from ? 'O-O' : 'O-O-O';
    } else {
      var dest = sqName(to), isCap = (fl & (CAP | EP)) !== 0;
      if (piece === PAWN) {
        s = isCap ? FILES[from & 7] + 'x' + dest : dest;
        if (promo) s += '=' + 'xxNBRQ'[promo];
      } else {
        s = PIECE_CHARS[piece - 1];
        var others = this.legalMoves().filter(function (o) {
          return o !== m && ((o >> 6) & 63) === to && Math.abs(b[o & 63]) === piece;
        });
        if (others.length) {
          var sameFile = false, sameRank = false;
          for (i = 0; i < others.length; i++) {
            if ((others[i] & 7) === (from & 7)) sameFile = true;
            if (((others[i] & 63) >> 3) === (from >> 3)) sameRank = true;
          }
          if (!sameFile) s += FILES[from & 7];
          else if (!sameRank) s += (from >> 3) + 1;
          else s += FILES[from & 7] + ((from >> 3) + 1);
        }
        s += (isCap ? 'x' : '') + dest;
      }
    }
    this.make(m);
    if (this.inCheck()) s += this.legalMoves().length ? '+' : '#';
    this.unmake();
    return s;
  };

  PP.perft = function (depth) {
    if (depth === 0) return 1;
    var moves = this.legalMoves(), n = 0, i;
    if (depth === 1) return moves.length;
    for (i = 0; i < moves.length; i++) {
      this.make(moves[i]);
      n += this.perft(depth - 1);
      this.unmake();
    }
    return n;
  };

  /* ---------- evaluation (score from the side to move's point of view) ---------- */
  var MG_VAL = [0, 82, 337, 365, 477, 1025, 0];
  var EG_VAL = [0, 94, 281, 297, 512, 936, 0];
  var PHASE_W = [0, 0, 1, 1, 2, 4, 0];
  var PST_MG = [], PST_EG = [];
  var PASSED_MG = [0, 0, 5, 10, 20, 35, 60, 0];
  var PASSED_EG = [0, 0, 10, 20, 40, 70, 110, 0];
  (function () {
    var p, sq;
    for (p = 0; p < 7; p++) { PST_MG.push(new Int16Array(64)); PST_EG.push(new Int16Array(64)); }
    var adv = [0, 0, 2, 6, 14, 28, 50, 0], advE = [0, 0, 5, 12, 25, 45, 80, 0];
    var kingBack = [5, 12, 8, -10, -8, -5, 22, 10];
    for (sq = 0; sq < 64; sq++) {
      var f = sq & 7, r = sq >> 3, cf = Math.min(f, 7 - f), cr = Math.min(r, 7 - r), cen = cf + cr;
      PST_MG[1][sq] = adv[r] + (((f === 3 || f === 4) && r >= 2 && r <= 4) ? 8 : 0) +
        (((f === 2 || f === 5) && r >= 3 && r <= 4) ? 3 : 0) - ((f === 0 || f === 7) ? 3 : 0);
      PST_EG[1][sq] = advE[r];
      PST_MG[2][sq] = 8 * cen - 24 - (r === 0 ? 10 : 0);
      PST_EG[2][sq] = 6 * cen - 18;
      PST_MG[3][sq] = 4 * cen - 12 - (r === 0 ? 6 : 0);
      PST_EG[3][sq] = 3 * cen - 9;
      PST_MG[4][sq] = ((f === 3 || f === 4) ? 4 : 0) + (r === 6 ? 10 : 0);
      PST_EG[4][sq] = r === 6 ? 8 : 0;
      PST_MG[5][sq] = 2 * cen - 6;
      PST_EG[5][sq] = 4 * cen - 12;
      PST_MG[6][sq] = r === 0 ? kingBack[f] : (r === 1 ? -15 : -30 - 10 * (r - 2));
      PST_EG[6][sq] = 10 * cen - 30;
    }
  })();

  var wMask = new Int32Array(8), bMask = new Int32Array(8);

  function evaluate(pos) {
    var b = pos.b, mg = 0, eg = 0, phase = 0, sq, v, p, w, i, m, e, f, r;
    var wBishops = 0, bBishops = 0;
    wMask.fill(0); bMask.fill(0);
    for (sq = 0; sq < 64; sq++) {
      v = b[sq];
      if (v === 0) continue;
      w = v > 0; p = w ? v : -v; i = w ? sq : sq ^ 56;
      m = MG_VAL[p] + PST_MG[p][i];
      e = EG_VAL[p] + PST_EG[p][i];
      if (w) { mg += m; eg += e; } else { mg -= m; eg -= e; }
      phase += PHASE_W[p];
      if (p === PAWN) { if (w) wMask[sq & 7] |= 1 << (sq >> 3); else bMask[sq & 7] |= 1 << (sq >> 3); }
      else if (p === BISHOP) { if (w) wBishops++; else bBishops++; }
    }
    if (wBishops >= 2) { mg += 25; eg += 45; }
    if (bBishops >= 2) { mg -= 25; eg -= 45; }
    for (f = 0; f < 8; f++) {
      if (wMask[f] & (wMask[f] - 1)) { mg -= 12; eg -= 16; }
      if (bMask[f] & (bMask[f] - 1)) { mg += 12; eg += 16; }
    }
    for (sq = 0; sq < 64; sq++) {
      v = b[sq];
      if (v === 0) continue;
      f = sq & 7; r = sq >> 3;
      if (v === PAWN) {
        if ((f === 0 ? 0 : (bMask[f - 1] >> (r + 1))) === 0 && (bMask[f] >> (r + 1)) === 0 &&
            (f === 7 ? 0 : (bMask[f + 1] >> (r + 1))) === 0) {
          mg += PASSED_MG[r]; eg += PASSED_EG[r];
        }
      } else if (v === -PAWN) {
        var lowMask = (1 << r) - 1;
        if ((f === 0 ? 0 : (wMask[f - 1] & lowMask)) === 0 && (wMask[f] & lowMask) === 0 &&
            (f === 7 ? 0 : (wMask[f + 1] & lowMask)) === 0) {
          mg -= PASSED_MG[7 - r]; eg -= PASSED_EG[7 - r];
        }
      } else if (v === ROOK) {
        if (!wMask[f]) { var o = bMask[f] ? 8 : 15; mg += o; eg += o - 3; }
      } else if (v === -ROOK) {
        if (!bMask[f]) { var o2 = wMask[f] ? 8 : 15; mg -= o2; eg -= o2 - 3; }
      }
    }
    if (phase > 24) phase = 24;
    var score = ((mg * phase + eg * (24 - phase)) / 24) | 0;
    if (pos.side === BLACK) score = -score;
    return score + 10;
  }

  /* ---------- search ---------- */
  var INF = 32000, MATE = 30000, MATE_BOUND = MATE - 200, MAXPLY = 96;
  var TT_SIZE = 1 << 18, TT_MASK = TT_SIZE - 1;
  var ttLo = new Int32Array(TT_SIZE), ttHi = new Int32Array(TT_SIZE), ttMove = new Int32Array(TT_SIZE);
  var ttScore = new Int32Array(TT_SIZE), ttDepth = new Int8Array(TT_SIZE), ttFlag = new Int8Array(TT_SIZE);
  var TT_EXACT = 1, TT_LOWER = 2, TT_UPPER = 3;
  function clearTT() { ttFlag.fill(0); }

  function search(pos, opts) {
    opts = opts || {};
    var maxDepth = opts.maxDepth || 6, timeMs = opts.timeMs || 1000, noise = opts.noise || 0;
    var t0 = Date.now(), nodes = 0, stopped = false, canStop = false;
    var killer1 = new Int32Array(MAXPLY + 2), killer2 = new Int32Array(MAXPLY + 2);
    var history = new Int32Array(2 * 64 * 64);

    function timeUp() { return Date.now() - t0 >= timeMs; }

    function hasNonPawn(side) {
      var us = side === WHITE ? 1 : -1;
      for (var sq = 0; sq < 64; sq++) {
        var v = pos.b[sq] * us;
        if (v >= KNIGHT && v <= QUEEN) return true;
      }
      return false;
    }

    function scoreMove(m, ttM, ply) {
      if (m === ttM) return 10000000;
      var fl = m >> 15, to = (m >> 6) & 63, from = m & 63, promo = (m >> 12) & 7;
      if (fl & (CAP | EP)) {
        var victim = (fl & EP) ? PAWN : Math.abs(pos.b[to]);
        return 1000000 + victim * 16 - Math.abs(pos.b[from]) + (promo ? 50 : 0);
      }
      if (promo) return 900000 + promo;
      if (m === killer1[ply]) return 800000;
      if (m === killer2[ply]) return 700000;
      return Math.min(history[(pos.side * 64 + from) * 64 + to], 600000);
    }

    function qsearch(alpha, beta, ply) {
      if ((++nodes & 2047) === 0 && canStop && timeUp()) stopped = true;
      if (stopped) return 0;
      var stand = evaluate(pos);
      if (ply >= MAXPLY - 1) return stand;
      if (stand >= beta) return stand;
      if (stand > alpha) alpha = stand;
      var moves = [], i, j, n, scores;
      pos.genPseudo(moves, true);
      n = moves.length;
      scores = new Array(n);
      for (i = 0; i < n; i++) scores[i] = scoreMove(moves[i], 0, ply);
      var us = pos.side;
      for (i = 0; i < n; i++) {
        var bi = i;
        for (j = i + 1; j < n; j++) if (scores[j] > scores[bi]) bi = j;
        var tm = moves[bi]; moves[bi] = moves[i]; moves[i] = tm;
        var ts = scores[bi]; scores[bi] = scores[i]; scores[i] = ts;
        pos.make(tm);
        if (pos.isAttacked(pos.ks[us], pos.side)) { pos.unmake(); continue; }
        var score = -qsearch(-beta, -alpha, ply + 1);
        pos.unmake();
        if (stopped) return 0;
        if (score >= beta) return score;
        if (score > alpha) alpha = score;
      }
      return alpha;
    }

    function negamax(depth, alpha, beta, ply, allowNull) {
      if ((++nodes & 2047) === 0 && canStop && timeUp()) stopped = true;
      if (stopped) return 0;
      if (pos.half >= 100 || pos.isRepetition(2)) return 0;
      var inCheck = pos.inCheck();
      if (inCheck && ply < MAXPLY - 1) depth++;
      if (depth <= 0) return qsearch(alpha, beta, ply);
      if (ply >= MAXPLY - 1) return evaluate(pos);
      if (alpha < -MATE + ply) alpha = -MATE + ply;
      if (beta > MATE - ply) beta = MATE - ply;
      if (alpha >= beta) return alpha;

      var idx = pos.lo & TT_MASK, ttM = 0;
      if (ttFlag[idx] && ttLo[idx] === pos.lo && ttHi[idx] === pos.hi) {
        ttM = ttMove[idx];
        if (ttDepth[idx] >= depth) {
          var ts0 = ttScore[idx];
          if (ts0 > MATE_BOUND) ts0 -= ply; else if (ts0 < -MATE_BOUND) ts0 += ply;
          var fg = ttFlag[idx];
          if (fg === TT_EXACT) return ts0;
          if (fg === TT_LOWER && ts0 >= beta) return ts0;
          if (fg === TT_UPPER && ts0 <= alpha) return ts0;
        }
      }

      var us = pos.side;
      if (allowNull && !inCheck && depth >= 3 && hasNonPawn(us) && evaluate(pos) >= beta) {
        pos.makeNull();
        var R = depth >= 6 ? 3 : 2;
        var ns = -negamax(depth - 1 - R, -beta, -beta + 1, ply + 1, false);
        pos.unmake();
        if (stopped) return 0;
        if (ns >= beta) return ns > MATE_BOUND ? beta : ns;
      }

      var moves = [], i, j, n, scores;
      pos.genPseudo(moves, false);
      n = moves.length;
      scores = new Array(n);
      for (i = 0; i < n; i++) scores[i] = scoreMove(moves[i], ttM, ply);

      var best = -INF, bestMove = 0, legal = 0, flag = TT_UPPER, origAlpha = alpha;
      for (i = 0; i < n; i++) {
        var bi = i;
        for (j = i + 1; j < n; j++) if (scores[j] > scores[bi]) bi = j;
        var m = moves[bi]; moves[bi] = moves[i]; moves[i] = m;
        var sc = scores[bi]; scores[bi] = scores[i]; scores[i] = sc;

        pos.make(m);
        if (pos.isAttacked(pos.ks[us], pos.side)) { pos.unmake(); continue; }
        legal++;
        var fl = m >> 15, isCap = (fl & (CAP | EP)) !== 0, isPromo = ((m >> 12) & 7) !== 0;
        var score, nd = depth - 1;
        if (legal === 1) {
          score = -negamax(nd, -beta, -alpha, ply + 1, true);
        } else {
          var red = 0;
          if (depth >= 3 && legal > 4 && !isCap && !isPromo && !inCheck &&
              m !== killer1[ply] && m !== killer2[ply] && !pos.inCheck()) {
            red = legal > 8 ? 2 : 1;
          }
          score = -negamax(nd - red, -alpha - 1, -alpha, ply + 1, true);
          if (score > alpha && red > 0) score = -negamax(nd, -alpha - 1, -alpha, ply + 1, true);
          if (score > alpha && score < beta) score = -negamax(nd, -beta, -alpha, ply + 1, true);
        }
        pos.unmake();
        if (stopped) return 0;
        if (score > best) {
          best = score; bestMove = m;
          if (score > alpha) {
            alpha = score; flag = TT_EXACT;
            if (alpha >= beta) {
              flag = TT_LOWER;
              if (!isCap && !isPromo) {
                if (killer1[ply] !== m) { killer2[ply] = killer1[ply]; killer1[ply] = m; }
                history[(us * 64 + (m & 63)) * 64 + ((m >> 6) & 63)] += depth * depth;
              }
              break;
            }
          }
        }
      }
      if (legal === 0) return inCheck ? -MATE + ply : 0;

      var store = best;
      if (store > MATE_BOUND) store += ply; else if (store < -MATE_BOUND) store -= ply;
      ttLo[idx] = pos.lo; ttHi[idx] = pos.hi; ttMove[idx] = bestMove;
      ttScore[idx] = store; ttDepth[idx] = depth > 127 ? 127 : depth; ttFlag[idx] = flag;
      void origAlpha;
      return best;
    }

    var legalRoot = pos.legalMoves();
    if (legalRoot.length === 0) return { move: 0, score: 0, depth: 0, nodes: 0, timeMs: 0 };
    if (legalRoot.length === 1) return { move: legalRoot[0], score: 0, depth: 0, nodes: 0, timeMs: 0 };

    var i, d;
    if (noise > 0) {
      // Weaker levels: score every root move at a fixed depth, then add random noise before choosing.
      canStop = true;
      var results = [];
      for (i = 0; i < legalRoot.length; i++) {
        pos.make(legalRoot[i]);
        var s = -negamax(maxDepth - 1, -INF, INF, 1, true);
        pos.unmake();
        if (stopped) break;
        results.push({ m: legalRoot[i], s: s });
      }
      if (!results.length) return { move: legalRoot[Math.floor(Math.random() * legalRoot.length)], score: 0, depth: 0, nodes: nodes, timeMs: Date.now() - t0 };
      var pick = results[0], pickScore = -Infinity;
      for (i = 0; i < results.length; i++) {
        var noisy = results[i].s + (Math.random() * 2 - 1) * noise;
        if (noisy > pickScore) { pickScore = noisy; pick = results[i]; }
      }
      return { move: pick.m, score: pick.s, depth: maxDepth, nodes: nodes, timeMs: Date.now() - t0 };
    }

    var order = legalRoot.slice();
    var rootScores = order.map(function (m) { return scoreMove(m, 0, 0); });
    var idxs = order.map(function (_, k) { return k; }).sort(function (a, b2) { return rootScores[b2] - rootScores[a]; });
    order = idxs.map(function (k) { return order[k]; });

    var bestMoveRoot = order[0], bestScoreRoot = 0, doneDepth = 0;
    for (d = 1; d <= maxDepth; d++) {
      canStop = d > 1;
      var alpha = -INF, beta = INF, iterBest = 0, iterScore = -INF;
      for (i = 0; i < order.length; i++) {
        var mv = order[i], sco;
        pos.make(mv);
        if (i === 0) {
          sco = -negamax(d - 1, -beta, -alpha, 1, true);
        } else {
          sco = -negamax(d - 1, -alpha - 1, -alpha, 1, true);
          if (sco > alpha && !stopped) sco = -negamax(d - 1, -beta, -alpha, 1, true);
        }
        pos.unmake();
        if (stopped) break;
        if (sco > iterScore) { iterScore = sco; iterBest = mv; if (sco > alpha) alpha = sco; }
      }
      if (stopped) {
        if (iterBest) { bestMoveRoot = iterBest; bestScoreRoot = iterScore; }
        break;
      }
      bestMoveRoot = iterBest; bestScoreRoot = iterScore; doneDepth = d;
      var bi2 = order.indexOf(bestMoveRoot);
      if (bi2 > 0) { order.splice(bi2, 1); order.unshift(bestMoveRoot); }
      if (opts.onInfo) opts.onInfo({ depth: d, score: bestScoreRoot, nodes: nodes, move: bestMoveRoot });
      if (Math.abs(bestScoreRoot) > MATE_BOUND) break;
      if (Date.now() - t0 > timeMs * 0.5) break;
    }
    return { move: bestMoveRoot, score: bestScoreRoot, depth: doneDepth, nodes: nodes, timeMs: Date.now() - t0 };
  }

  var LEVELS = [
    { name: 'Beginner', maxDepth: 1, timeMs: 300, noise: 300 },
    { name: 'Easy', maxDepth: 2, timeMs: 500, noise: 150 },
    { name: 'Casual', maxDepth: 3, timeMs: 800, noise: 60 },
    { name: 'Club player', maxDepth: 5, timeMs: 1000, noise: 0 },
    { name: 'Strong', maxDepth: 9, timeMs: 2500, noise: 0 },
    { name: 'Expert', maxDepth: 14, timeMs: 5000, noise: 0 }
  ];

  // Rebuilds the game from the start position + UCI moves, then returns the robot's reply.
  function think(startFen, uciMoves, levelIndex, extra) {
    var lv = LEVELS[Math.max(0, Math.min(LEVELS.length - 1, levelIndex | 0))];
    var pos = new Position(startFen || START_FEN);
    for (var i = 0; i < uciMoves.length; i++) {
      var m = pos.uciToMove(uciMoves[i]);
      if (!m) throw new Error('Illegal move in history: ' + uciMoves[i]);
      pos.make(m);
    }
    var timeMs = lv.timeMs;
    if (extra && extra.maxTimeMs) timeMs = Math.min(timeMs, extra.maxTimeMs);
    var r = search(pos, { maxDepth: lv.maxDepth, timeMs: timeMs, noise: lv.noise });
    if (!r.move) throw new Error('No legal moves');
    return { uci: pos.moveToUCI(r.move), score: r.score, depth: r.depth, nodes: r.nodes, timeMs: r.timeMs };
  }

  var api = {
    Position: Position, search: search, think: think, evaluate: evaluate, clearTT: clearTT,
    LEVELS: LEVELS, START_FEN: START_FEN, WHITE: WHITE, BLACK: BLACK,
    PAWN: PAWN, KNIGHT: KNIGHT, BISHOP: BISHOP, ROOK: ROOK, QUEEN: QUEEN, KING: KING,
    sqName: sqName, parseSq: parseSq
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else (typeof self !== 'undefined' ? self : globalThis).ChessEngine = api;
})();
