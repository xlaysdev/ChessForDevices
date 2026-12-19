# Chess for Devices

Play chess against a robot in the browser, on any device. It is a static site: no server, no account, no install, and no third-party libraries.

**Play:** https://xlaysdev.github.io/ChessForDevices/

## Features

- Full chess rules: castling, en passant, promotion (with a piece chooser), check, checkmate, stalemate, threefold repetition, the 50-move rule and insufficient material.
- Six robot levels, from "Beginner" (looks one move ahead and plays sloppily on purpose) to "Expert" (iterative-deepening alpha-beta search with a time limit). Real strength depends on how fast your device is.
- Touch, mouse and drag-and-drop input; the layout adapts to phones, tablets and desktops, in portrait and landscape.
- Play as White, Black or random; undo; flip the board; move list in algebraic notation.
- The game is saved in your browser (`localStorage`), so a reload resumes where you left off.
- The robot runs in a Web Worker so the page stays responsive. If workers are unavailable (for example when opening `index.html` straight from disk in some browsers) it falls back to the main thread with a shorter think time.

## Files

| Path | What it is |
| --- | --- |
| `index.html`, `css/style.css` | Page and styles |
| `js/engine.js` | Rules, move generation, evaluation, search (works in the page, in a worker and in Node) |
| `js/worker.js` | Web Worker wrapper around the engine |
| `js/app.js` | Board UI, input handling, persistence |
| `tests/engine.test.js` | Node tests: perft, hashing, SAN, game status, search, self-play legality |

## Run locally

Any static file server works, for example:

```sh
python3 -m http.server 8000
# then open http://localhost:8000/
```

## Test the engine

```sh
node tests/engine.test.js          # quick run
DEEP=1 node tests/engine.test.js   # deeper perft counts (slower)
```

## Hosting

The site is served by GitHub Pages from the `main` branch, root folder. `.nojekyll` is present so files are served as-is.
