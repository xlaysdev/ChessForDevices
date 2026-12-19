/* Run with: node tests/engine.test.js   (set DEEP=1 for deeper perft) */
'use strict';
const E = require('../js/engine.js');
const { Position, START_FEN } = E;

let failed = 0, passed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log('  ok   ' + name); }
  else { failed++; console.log('  FAIL ' + name + (detail ? ' -> ' + detail : '')); }
}

console.log('perft');
const deep = !!process.env.DEEP;
const perftCases = [
  ['start', START_FEN, [[1, 20], [2, 400], [3, 8902], [4, 197281]].concat(deep ? [[5, 4865609]] : [])],
  ['kiwipete', 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', [[1, 48], [2, 2039], [3, 97862]].concat(deep ? [[4, 4085603]] : [])],
  ['position 3', '8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', [[1, 14], [2, 191], [3, 2812], [4, 43238]]],
  ['position 4', 'r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', [[1, 6], [2, 264], [3, 9467]]],
  ['position 5', 'rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', [[1, 44], [2, 1486], [3, 62379]]]
];
for (const [name, fen, rows] of perftCases) {
  const pos = new Position(fen);
  for (const [d, expected] of rows) {
    const got = pos.perft(d);
    check(name + ' depth ' + d + ' = ' + expected, got === expected, 'got ' + got);
  }
  check(name + ' state restored after perft', pos.getFEN().split(' ').slice(0, 4).join(' ') === fen.split(' ').slice(0, 4).join(' '));
}

console.log('fen / hash');
{
  const pos = new Position();
  check('start FEN round trip', pos.getFEN() === START_FEN, pos.getFEN());
  const lo = pos.lo, hi = pos.hi;
  const moves = pos.legalMoves();
  for (const m of moves) { pos.make(m); pos.unmake(); }
  check('hash restored after make/unmake', pos.lo === lo && pos.hi === hi);
  const saved = pos.getFEN();
  const k = new Position('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1');
  const khash = [k.lo, k.hi];
  for (const m of k.legalMoves()) {
    k.make(m);
    const inc = [k.lo, k.hi];
    const copy = new Position(k.getFEN());
    if (copy.lo !== inc[0] || copy.hi !== inc[1]) { check('incremental hash equals recomputed hash for ' + k.moveToUCI(m), false); break; }
    k.unmake();
  }
  check('incremental hash equals recomputed hash (kiwipete, all moves)', k.lo === khash[0] && k.hi === khash[1]);
  check('start position unchanged', pos.getFEN() === saved);
}

console.log('SAN / UCI / status');
{
  let pos = new Position();
  const play = (u) => { const m = pos.uciToMove(u); if (!m) throw new Error('illegal ' + u); const s = pos.toSAN(m); pos.make(m); return s; };
  check('e4', play('e2e4') === 'e4');
  check('Nf6', play('g8f6') === 'Nf6');
  check('Nf3', play('g1f3') === 'Nf3');
  check('e5 (push)', play('e7e5') === 'e5');
  check('Nxe5', play('f3e5') === 'Nxe5');
  pos = new Position();
  ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'f8c5'].forEach(play);
  check('white castles short', play('e1g1') === 'O-O');
  check('black castles short', play('g8f6') === 'Nf6');
  pos = new Position();
  ['f2f3', 'e7e5', 'g2g4'].forEach(play);
  check('scholar-style mate: Qh4#', play('d8h4') === 'Qh4#');
  check('status is checkmate, white loses', (function () { const s = pos.status(); return s.over && s.type === 'checkmate' && s.winner === E.BLACK; })());
  pos = new Position('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
  check('stalemate detected', pos.status().type === 'stalemate');
  pos = new Position('8/8/8/4k3/8/8/8/4K3 w - - 0 1');
  check('K vs K insufficient', pos.status().type === 'insufficient');
  pos = new Position('4k3/8/8/8/8/8/8/3BK3 w - - 0 1');
  check('K+B vs K insufficient', pos.status().type === 'insufficient');
  pos = new Position('4k3/8/8/8/8/8/P7/4K3 w - - 0 1');
  check('K+P vs K not insufficient', !pos.status().over);
  pos = new Position('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
  check('castling both ways available', ['e1g1', 'e1c1'].every(u => pos.uciToMove(u)));
  pos = new Position('4k3/P7/8/8/8/8/8/4K3 w - - 0 1');
  check('four promotion moves', ['a7a8q', 'a7a8r', 'a7a8b', 'a7a8n'].every(u => pos.uciToMove(u)));
  pos = new Position('rnbqkbnr/pppp1ppp/8/4pP2/8/8/PPPPP1PP/RNBQKBNR w KQkq e6 0 3');
  check('en passant available', !!pos.uciToMove('f5e6'));
  pos = new Position('4k3/8/8/8/8/8/4r3/R3K2R w KQ - 0 1');
  check('no castling out of check', !pos.uciToMove('e1g1') && !pos.uciToMove('e1c1'));
  pos = new Position();
  const rep = ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'f3g1', 'f6g8'];
  rep.forEach(u => pos.make(pos.uciToMove(u)));
  check('threefold repetition detected', pos.status().type === 'repetition');
  pos = new Position('4k3/8/8/8/8/8/8/R5RK w - - 0 1');
  check('SAN disambiguation by file', pos.toSAN(pos.uciToMove('a1d1')) === 'Rad1');
}

console.log('search');
{
  E.clearTT();
  let pos = new Position('6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1');
  let r = E.search(pos, { maxDepth: 4, timeMs: 3000 });
  check('finds back-rank mate in 1 (Ra8#)', pos.moveToUCI(r.move) === 'a1a8', pos.moveToUCI(r.move));
  E.clearTT();
  pos = new Position('r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4');
  r = E.search(pos, { maxDepth: 4, timeMs: 3000 });
  check('finds Qxf7#', pos.moveToUCI(r.move) === 'h5f7', pos.moveToUCI(r.move));
  E.clearTT();
  pos = new Position('3r2k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1');
  r = E.search(pos, { maxDepth: 5, timeMs: 3000 });
  check('trades or checks rooks on open file (Rxd8+)', pos.moveToUCI(r.move) === 'd1d8', pos.moveToUCI(r.move));
}

console.log('self-play legality (all levels)');
{
  let games = 0, plies = 0, bad = 0;
  for (let level = 0; level < 4; level++) {
    for (let g = 0; g < (level < 3 ? 3 : 1); g++) {
      E.clearTT();
      const pos = new Position();
      const moves = [];
      const maxPlies = level < 3 ? 160 : 24;
      for (let ply = 0; ply < maxPlies; ply++) {
        const st = pos.status();
        if (st.over) break;
        let res;
        try { res = E.think(START_FEN, moves, level, { maxTimeMs: 150 }); }
        catch (e) { bad++; console.log('    think threw: ' + e.message); break; }
        const m = pos.uciToMove(res.uci);
        if (!m) { bad++; console.log('    illegal move from engine: ' + res.uci + ' in ' + pos.getFEN()); break; }
        moves.push(res.uci);
        pos.make(m);
        plies++;
      }
      games++;
    }
  }
  check('engine only plays legal moves (' + games + ' games, ' + plies + ' plies)', bad === 0);
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
