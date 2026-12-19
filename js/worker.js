/* worker.js - runs the robot's search off the UI thread. */
'use strict';
importScripts('engine.js');

self.onmessage = function (e) {
  var d = e.data;
  try {
    var r = self.ChessEngine.think(d.startFen, d.moves, d.level);
    self.postMessage({ id: d.id, ok: true, uci: r.uci, score: r.score, depth: r.depth, nodes: r.nodes, timeMs: r.timeMs });
  } catch (err) {
    self.postMessage({ id: d.id, ok: false, error: String(err && err.message || err) });
  }
};
