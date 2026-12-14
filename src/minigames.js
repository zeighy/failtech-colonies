'use strict';
// Trace recovery: short puzzles that earn successful recovery attempts (one, more at higher levels) toward the next data fragment, the same as a
// Data Recovery rig's (territories.addDataSuccess). Opens once the colony has read its first data packet.
//
// Server-authoritative. The server makes every puzzle (with crypto randomness, so it cannot be predicted from the colony
// or the tick), keeps it, and judges every move. The client is told only what a player may see:
//   cipher  the key never leaves the server; each guess is scored here
//   sweep   the corrupted sectors never leave the server; each read is answered here
//   relay   the scrambled grid is public (the player turns tiles in the client); the server checks the final layout
//   parity  the clues are public; the grid never leaves the server; each commit is checked here
//   splice  the pieces are public; their order (and which are decoys) never leaves the server
// The secret is revealed in the reply that ends a session, never before.
//
// Paying: one free play a server day, then `cost` standing a play, at most `paidPerDay` a day. Standing is spent from a
// separate counter (colonies.standing_spent): the standing a colony has earned stays its faction score.
// Difficulty: each game has its own level per colony, moved up after `promoteAfter` wins in a row and down after
// `demoteAfter` losses in a row.
const crypto = require('crypto');
const store = require('./db');
const orbital = require('./orbital');
const territories = require('./territories');
const { toInt } = require('./validate');
const { db, config } = store;

const fail = (error) => ({ ok: false, error });
const M = () => config.minigames;
const ri = (n) => crypto.randomInt(n);

// ---- the server day ---------------------------------------------------------------------------------------------
const zone = () => M().timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
function parts(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: zone(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second };
}
const dayKey = (ms) => { const p = parts(ms); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };
// The next midnight in the server's zone, as a timestamp (the zone's offset now, applied to tomorrow's midnight).
function nextReset(ms) {
  const p = parts(ms);
  const off = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
  return Date.UTC(p.y, p.m - 1, p.d + 1) - off;
}

// ---- the games -------------------------------------------------------------------------------------------------
// Each: make(L) -> { secret, state }; view(L, state, secret|null) -> what the client sees (secret only once it is over);
// move(L, secret, state, input, ctx) -> { error } | { status: 'active'|'won'|'lost', reply }  (it may change state/secret).

const cipher = {
  make(L) { return { secret: { code: Array.from({ length: L.length }, () => ri(L.symbols)) }, state: { guesses: [] } }; },
  view(L, st, sec) { return { length: L.length, symbols: L.symbols, maxGuesses: L.guesses, guesses: st.guesses, code: sec ? sec.code : undefined }; },
  move(L, sec, st, input) {
    const g = input && input.guess;
    if (!Array.isArray(g) || g.length !== L.length) return { error: `A guess is ${L.length} symbols.` };
    const guess = g.map(toInt);
    if (guess.some((x) => Number.isNaN(x) || x < 0 || x >= L.symbols)) return { error: 'Unknown symbol.' };
    let exact = 0;
    const a = new Array(L.symbols).fill(0); const b = new Array(L.symbols).fill(0);
    for (let i = 0; i < L.length; i++) {
      if (guess[i] === sec.code[i]) exact++;
      else { a[guess[i]]++; b[sec.code[i]]++; }
    }
    let near = 0;
    for (let k = 0; k < L.symbols; k++) near += Math.min(a[k], b[k]);
    st.guesses.push({ guess, exact, near });
    const status = exact === L.length ? 'won' : st.guesses.length >= L.guesses ? 'lost' : 'active';
    return { status, reply: { exact, near } };
  },
};

const around = (w, h, i) => {
  const x = i % w, y = Math.floor(i / w), out = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = x + dx, ny = y + dy;
    if (nx >= 0 && ny >= 0 && nx < w && ny < h) out.push(ny * w + nx);
  }
  return out;
};
// How many safe cells standard minesweeper deduction (single-cell + subset rules) opens from `start` without guessing.
function sweepScore(w, h, bad, start, nb) {
  const n = w * h, open = new Uint8Array(n), flag = new Uint8Array(n), clues = new Uint8Array(n);
  let openN = 0, flagN = 0;
  for (let i = 0; i < n; i++) { let c = 0; for (const j of nb[i]) if (bad.has(j)) c++; clues[i] = c; }
  const reveal = (c) => {
    const todo = [c];
    while (todo.length) {
      const i = todo.pop();
      if (open[i] || bad.has(i)) continue;
      open[i] = 1; openN++;
      if (!clues[i]) for (const j of nb[i]) if (!open[j] && !flag[j]) todo.push(j);
    }
  };
  reveal(start);
  for (;;) {
    let changed = false;
    const front = [];
    for (let i = 0; i < n; i++) {
      if (!open[i] || !clues[i]) continue;
      const unk = []; let fl = 0;
      for (const j of nb[i]) { if (flag[j]) fl++; else if (!open[j]) unk.push(j); }
      if (!unk.length) continue;
      const rem = clues[i] - fl;
      if (rem === 0) { for (const j of unk) reveal(j); changed = true; }
      else if (rem === unk.length) { for (const j of unk) if (!flag[j]) { flag[j] = 1; flagN++; } changed = true; }
      else front.push({ unk, rem });
    }
    if (changed) continue;
    if (flagN === bad.size) return n - bad.size;
    for (let a = 0; a < front.length && !changed; a++) {
      const A = front[a];
      for (let b = 0; b < front.length; b++) {
        const B = front[b];
        if (A.unk.length >= B.unk.length || !A.unk.every((x) => B.unk.includes(x))) continue;
        const diff = B.unk.filter((x) => !A.unk.includes(x));
        const drem = B.rem - A.rem;
        if (drem === 0) { for (const j of diff) reveal(j); changed = true; break; }
        if (drem === diff.length) { for (const j of diff) if (!flag[j]) { flag[j] = 1; flagN++; } changed = true; break; }
      }
    }
    if (!changed) break;
  }
  return openN;
}
// Lay corrupted sectors away from the opening click, preferring a layout a careful player can finish without guessing.
function sweepLayout(L, cell) {
  const n = L.width * L.height;
  const nb = Array.from({ length: n }, (_, i) => around(L.width, L.height, i));
  const keep = new Set([cell, ...nb[cell]]);
  let base = [...Array(n).keys()].filter((i) => !keep.has(i));
  if (base.length < L.bad) base = [...Array(n).keys()].filter((i) => i !== cell);
  const safeTotal = n - L.bad;
  let best = null, bestScore = -1;
  for (let t = 0; t < 80; t++) {
    const pool = base.slice();
    for (let i = pool.length - 1; i > 0; i--) { const j = ri(i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    const pick = pool.slice(0, L.bad);
    const sc = sweepScore(L.width, L.height, new Set(pick), cell, nb);
    if (sc >= safeTotal) return pick.sort((a, b) => a - b);
    if (sc > bestScore) { bestScore = sc; best = pick; }
  }
  return best.sort((a, b) => a - b);
}
const sweep = {
  // The board is laid on the first read, away from it (and its neighbours where there is room), so the first read is safe.
  make() { return { secret: { bad: null }, state: { open: {}, blown: [], hits: 0 } }; },
  view(L, st, sec) {
    return { width: L.width, height: L.height, bad: L.bad, integrity: L.integrity, hits: st.hits, open: st.open, blown: st.blown,
      corrupted: sec ? (sec.bad || []) : undefined };
  },
  move(L, sec, st, input) {
    const n = L.width * L.height, cell = toInt(input && input.cell);
    if (Number.isNaN(cell) || cell < 0 || cell >= n) return { error: 'No such sector.' };
    if (st.open[cell] !== undefined || st.blown.includes(cell)) return { error: 'That sector has been read.' };
    if (!sec.bad) sec.bad = sweepLayout(L, cell);
    const bad = new Set(sec.bad);
    if (bad.has(cell)) {
      st.blown.push(cell); st.hits++;
      return { status: st.hits >= L.integrity ? 'lost' : 'active', reply: { corrupted: true } };
    }
    const count = (i) => around(L.width, L.height, i).filter((j) => bad.has(j)).length;
    const todo = [cell];
    while (todo.length) {
      const i = todo.pop();
      if (st.open[i] !== undefined || bad.has(i)) continue;
      st.open[i] = count(i);
      if (st.open[i] === 0) for (const j of around(L.width, L.height, i)) if (st.open[j] === undefined && !st.blown.includes(j)) todo.push(j);
    }
    return { status: Object.keys(st.open).length >= n - L.bad ? 'won' : 'active', reply: {} };
  },
};

// Relay tiles are bit masks of their open sides: N 1, E 2, S 4, W 8. Turning a tile a quarter clockwise shifts them left.
const DIRS = [[1, 0, -1, 4], [2, 1, 0, 8], [4, 0, 1, 1], [8, -1, 0, 2]]; // [bit, dx, dy, opposite bit]
const turn = (m, k) => { for (let i = 0; i < (k & 3); i++) m = ((m << 1) | (m >> 3)) & 15; return m; };
// Every open side meets an open side, and every tile is reached from the core. (The tiles come from a tree, so a layout
// that passes has no loops: rotating a tile does not change how many sides are open.)
function relayValid(size, core, masks) {
  for (let i = 0; i < masks.length; i++) {
    const x = i % size, y = Math.floor(i / size);
    for (const [bit, dx, dy, opp] of DIRS) {
      if (!(masks[i] & bit)) continue;
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= size || ny >= size || !(masks[ny * size + nx] & opp)) return false;
    }
  }
  const seen = new Set([core]); const todo = [core];
  while (todo.length) {
    const i = todo.pop(), x = i % size, y = Math.floor(i / size);
    for (const [bit, dx, dy] of DIRS) if (masks[i] & bit) { const j = (y + dy) * size + x + dx; if (!seen.has(j)) { seen.add(j); todo.push(j); } }
  }
  return seen.size === masks.length;
}
// A random spanning tree grown out from the centre, no tile with more than three sides (a four-way tile cannot be turned).
function relayTree(size) {
  const n = size * size, core = Math.floor(size / 2) * size + Math.floor(size / 2);
  for (;;) {
    const masks = new Array(n).fill(0), inTree = new Set([core]);
    const deg = (m) => (m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m >> 3) & 1);
    while (inTree.size < n) {
      const edges = [];
      for (const i of inTree) {
        if (deg(masks[i]) >= 3) continue;
        const x = i % size, y = Math.floor(i / size);
        for (const [bit, dx, dy, opp] of DIRS) {
          const nx = x + dx, ny = y + dy, j = ny * size + nx;
          if (nx >= 0 && ny >= 0 && nx < size && ny < size && !inTree.has(j)) edges.push([i, j, bit, opp]);
        }
      }
      if (!edges.length) break;
      const [i, j, bit, opp] = edges[ri(edges.length)];
      masks[i] |= bit; masks[j] |= opp; inTree.add(j);
    }
    if (inTree.size === n) return { core, masks };
  }
}
const relay = {
  make(L) {
    const { core, masks } = relayTree(L.size);
    let tiles;
    do tiles = masks.map((m) => turn(m, ri(4))); while (relayValid(L.size, core, tiles));
    return { secret: { solution: masks }, state: { tiles, core } };
  },
  view(L, st, sec) { return { size: L.size, core: st.core, tiles: st.tiles, solution: sec ? sec.solution : undefined }; },
  // One move: the whole layout, as quarter turns for each tile. It is final: a layout that does not hold loses.
  move(L, sec, st, input, ctx) {
    const rot = input && input.turns;
    if (!Array.isArray(rot) || rot.length !== st.tiles.length) return { error: 'Send a turn for every tile.' };
    const k = rot.map(toInt);
    if (k.some((x) => Number.isNaN(x) || x < 0 || x > 3)) return { error: 'A tile turns 0 to 3 quarters.' };
    if (ctx.elapsed < (M().games.relay.minSolveSec || 0) * 1000) return { error: 'The relay is still settling. Try again in a moment.' };
    const masks = st.tiles.map((m, i) => turn(m, k[i]));
    st.turns = k;
    return { status: relayValid(L.size, st.core, masks) ? 'won' : 'lost', reply: {} };
  },
};

// Parity Rebuild: a grid of intact (1) and void (0) cells with run-length clues for every row and column. The clues are
// public; the grid stays here. Only grids a line-by-line reasoner can finish are dealt (so the visible clues fit exactly
// one grid and no guessing is needed); `hidden` clues are then scrambled while that still holds.
const runsOf = (bits) => { const out = []; let r = 0; for (const b of bits) { if (b) r++; else if (r) { out.push(r); r = 0; } } if (r) out.push(r); return out; };
const lineCache = {};
// Every pattern of n cells (as an int, bit i = cell i), grouped by its clue.
function linePatterns(n) {
  if (lineCache[n]) return lineCache[n];
  const by = {};
  for (let p = 0; p < 1 << n; p++) {
    const key = runsOf(Array.from({ length: n }, (_, i) => (p >> i) & 1)).join(',');
    (by[key] = by[key] || []).push(p);
  }
  return (lineCache[n] = { by, all: [...Array(1 << n).keys()] });
}
// Fill in what the clues force, line by line, until nothing changes. Returns the grid (1, 0, or null for unknown).
function paritySolve(n, rows, cols) {
  const P = linePatterns(n), grid = new Array(n * n).fill(null);
  const cand = (clue) => (clue === null ? P.all : P.by[clue.join(',')] || []);
  const lines = [...rows.map((c, y) => ({ clue: cand(c), at: (i) => y * n + i })), ...cols.map((c, x) => ({ clue: cand(c), at: (i) => i * n + x }))];
  for (let changed = true; changed;) {
    changed = false;
    for (const L of lines) {
      let K = 0, V = 0;
      for (let i = 0; i < n; i++) { const v = grid[L.at(i)]; if (v !== null) { K |= 1 << i; if (v) V |= 1 << i; } }
      if (K === (1 << n) - 1) continue;
      let on = (1 << n) - 1, off = (1 << n) - 1, any = false;
      for (const p of L.clue) if ((p & K) === V) { on &= p; off &= ~p; any = true; }
      if (!any) return null;
      for (let i = 0; i < n; i++) {
        if (K & (1 << i)) continue;
        if (on & (1 << i)) { grid[L.at(i)] = 1; changed = true; } else if (off & (1 << i)) { grid[L.at(i)] = 0; changed = true; }
      }
    }
  }
  return grid;
}
const parityClues = (n, cells) => ({
  rows: Array.from({ length: n }, (_, y) => runsOf(cells.slice(y * n, y * n + n))),
  cols: Array.from({ length: n }, (_, x) => runsOf(Array.from({ length: n }, (_, y) => cells[y * n + x]))),
});
const solvedBy = (n, rows, cols) => { const g = paritySolve(n, rows, cols); return !!g && !g.includes(null); };
function parityBoard(L) {
  const n = L.size, density = L.density || 0.55;
  for (let tries = 0; ; tries++) {
    const cells = Array.from({ length: n * n }, () => (ri(1000) < density * 1000 ? 1 : 0));
    const { rows, cols } = parityClues(n, cells);
    if (rows.some((r) => !r.length) || cols.some((c) => !c.length)) continue; // no blank lines: they give too much away
    if (!solvedBy(n, rows, cols)) continue;
    // Scramble clues one at a time, at random, keeping only those the grid can still be finished without.
    const vis = { rows: rows.slice(), cols: cols.slice() };
    let hidden = 0;
    const order = [...Array(2 * n).keys()];
    for (let i = order.length - 1; i > 0; i--) { const j = ri(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
    for (const k of order) {
      if (hidden >= (L.hidden || 0)) break;
      const side = k < n ? 'rows' : 'cols', i = k % n, keep = vis[side][i];
      vis[side][i] = null;
      if (solvedBy(n, vis.rows, vis.cols)) hidden++; else vis[side][i] = keep;
    }
    if (hidden >= (L.hidden || 0) || tries > 200) return { cells, rows: vis.rows, cols: vis.cols };
  }
}
const parity = {
  make(L) {
    const b = parityBoard(L);
    return { secret: { cells: b.cells }, state: { rows: b.rows, cols: b.cols, commits: [] } };
  },
  view(L, st, sec) { return { size: L.size, rows: st.rows, cols: st.cols, maxCommits: L.commits, commits: st.commits, solution: sec ? sec.cells : undefined }; },
  // A commit is the whole grid (1 intact, anything else void). A wrong one is told how many cells are off.
  move(L, sec, st, input, ctx) {
    const g = input && input.cells, n = L.size * L.size;
    if (!Array.isArray(g) || g.length !== n) return { error: `Send all ${n} cells.` };
    if (ctx.elapsed < (M().games.parity.minSolveSec || 0) * 1000) return { error: 'The block is still loading. Try again in a moment.' };
    const off = g.reduce((s, v, i) => s + ((v === 1 ? 1 : 0) !== sec.cells[i] ? 1 : 0), 0);
    st.commits.push({ off });
    return { status: !off ? 'won' : st.commits.length >= L.commits ? 'lost' : 'active', reply: { off } };
  },
};

// Log Splice: a log cut into overlapping pieces, dealt shuffled with decoys. Each real piece starts with the last
// `overlap` symbols of the one before; the first opens with BEGIN and the last closes with END. Symbols are 0..n-1;
// BEGIN is -1 and END is -2. Only logs whose pieces fit together in exactly one chain are dealt. Each attempt is told
// how many of its links are right.
const BEGIN = -1, END = -2;
const fits = (a, b, k) => a.length >= k && b.length >= k && a.slice(-k).every((s, i) => s === b[i] && s >= 0);
// The chains of `count` distinct pieces from a BEGIN piece to an END piece, every link fitting (stops once past `cap`).
function spliceChains(pieces, count, k, cap = 2) {
  const out = [], used = new Set();
  const walk = (path) => {
    if (out.length > cap) return;
    const last = pieces[path[path.length - 1]];
    if (path.length === count) { if (last[last.length - 1] === END) out.push(path.slice()); return; }
    if (last[last.length - 1] === END) return;
    for (let j = 0; j < pieces.length; j++) if (!used.has(j) && fits(last, pieces[j], k)) { used.add(j); path.push(j); walk(path); path.pop(); used.delete(j); }
  };
  pieces.forEach((p, i) => { if (p[0] === BEGIN) { used.add(i); walk([i]); used.delete(i); } });
  return out;
}
function spliceBoard(L) {
  const k = L.overlap, sym = () => ri(L.symbols);
  for (let tries = 0; ; tries++) {
    const real = [];
    let prev = null;
    for (let i = 0; i < L.pieces; i++) {
      const body = Array.from({ length: Math.max(L.minFresh || 2, k) + ri(2) }, sym);
      const p = [...(prev ? prev.slice(-k) : [BEGIN]), ...body];
      if (i === L.pieces - 1) p.push(END);
      real.push(p); prev = p;
    }
    // A decoy opens with the tail of some real piece, so it looks like it follows on, and goes nowhere.
    const decoys = Array.from({ length: L.decoys || 0 }, () => {
      const src = real[ri(L.pieces - 1)];
      return [...src.slice(-k), ...Array.from({ length: Math.max(L.minFresh || 2, k) + ri(2) }, sym)];
    });
    const all = [...real.map((p, i) => ({ p, i })), ...decoys.map((p) => ({ p, i: -1 }))];
    for (let i = all.length - 1; i > 0; i--) { const j = ri(i + 1); [all[i], all[j]] = [all[j], all[i]]; }
    const pieces = all.map((x) => x.p);
    const order = real.map((_, r) => all.findIndex((x) => x.i === r));
    const chains = spliceChains(pieces, L.pieces, k);
    if (chains.length === 1 || tries > 2000) return { pieces, order };
  }
}
const splice = {
  make(L) {
    const b = spliceBoard(L);
    return { secret: { order: b.order }, state: { pieces: b.pieces, attempts: [] } };
  },
  view(L, st, sec) {
    return { pieces: st.pieces, length: L.pieces, decoys: L.decoys || 0, overlap: L.overlap, maxAttempts: L.attempts, attempts: st.attempts, order: sec ? sec.order : undefined };
  },
  // An attempt is the chain, BEGIN to END, as indexes into the pieces.
  move(L, sec, st, input) {
    const o = input && input.order;
    if (!Array.isArray(o) || o.length !== L.pieces) return { error: `A chain is ${L.pieces} pieces.` };
    const order = o.map(toInt);
    if (order.some((x) => Number.isNaN(x) || x < 0 || x >= st.pieces.length) || new Set(order).size !== order.length) return { error: 'Each piece once.' };
    const next = {};
    sec.order.forEach((p, i) => { if (i + 1 < sec.order.length) next[p] = sec.order[i + 1]; });
    let links = 0;
    for (let i = 0; i + 1 < order.length; i++) if (next[order[i]] === order[i + 1]) links++;
    const won = order.every((p, i) => p === sec.order[i]);
    st.attempts.push({ order, links });
    return { status: won ? 'won' : st.attempts.length >= L.attempts ? 'lost' : 'active', reply: { links, of: L.pieces - 1 } };
  },
};

const GAMES = { cipher, sweep, relay, parity, splice };
const kinds = () => Object.keys(GAMES).filter((k) => M().games[k] && M().games[k].levels && M().games[k].levels.length);
const levelOf = (kind, level) => { const ls = M().games[kind].levels; return ls[Math.max(0, Math.min(ls.length - 1, level))]; };

// ---- the colony's side ------------------------------------------------------------------------------------------
const unlocked = (c) => !!db.prepare('SELECT 1 FROM colony_data_packets WHERE colony_id = ? AND level >= 1').get(c.id);
function standing(c) {
  const earned = orbital.standingTotal(c.id);
  const spent = db.prepare('SELECT standing_spent AS n FROM colonies WHERE id = ?').get(c.id).n;
  return { earned, spent, spendable: Math.max(0, earned - spent) };
}
const used = (c, day, paid) => db.prepare('SELECT COUNT(*) AS n FROM minigame_sessions WHERE colony_id = ? AND day = ? AND paid = ?').get(c.id, day, paid).n;
const skillOf = (c, kind) => db.prepare('SELECT level, streak FROM minigame_skill WHERE colony_id = ? AND kind = ?').get(c.id, kind) || { level: 0, streak: 0 };
const activeRow = (c) => db.prepare("SELECT * FROM minigame_sessions WHERE colony_id = ? AND status = 'active'").get(c.id);

// Win or lose, the game's level for this colony follows the streak.
function adjust(c, kind, won) {
  const G = M(); const top = G.games[kind].levels.length - 1;
  let { level, streak } = skillOf(c, kind);
  level = Math.max(0, Math.min(top, level));
  streak = won ? Math.max(streak, 0) + 1 : Math.min(streak, 0) - 1;
  if (won && streak >= G.promoteAfter) { if (level < top) level++; streak = 0; }
  if (!won && -streak >= G.demoteAfter) { if (level > 0) level--; streak = 0; }
  db.prepare('INSERT INTO minigame_skill (colony_id, kind, level, streak) VALUES (?, ?, ?, ?) ON CONFLICT (colony_id, kind) DO UPDATE SET level = excluded.level, streak = excluded.streak')
    .run(c.id, kind, level, streak);
  return level;
}

// Steps toward a fragment for a win at a level (0-based): `progressByLevel`, the last entry covering any level past it.
const stepsFor = (level) => { const p = M().progressByLevel || [1]; return Math.max(1, toInt(p[Math.min(level, p.length - 1)]) || 1); };

// Close a session. The status guard makes it happen once, however many requests race for it.
function finish(c, row, status, now, tick) {
  const changed = db.prepare("UPDATE minigame_sessions SET status = ?, ended_at = ?, state = ?, secret = ? WHERE id = ? AND status = 'active'")
    .run(status, now, row.state, row.secret, row.id).changes;
  if (!changed) return null;
  const won = status === 'won';
  const level = adjust(c, row.kind, won);
  const name = M().games[row.kind].name;
  const award = won ? territories.addDataSuccess(c, tick, `${name}: a trace was recovered`, stepsFor(row.level)) : null;
  if (!won) store.addEvent(c.id, tick, 'info', `${name}: the trace was lost.`);
  return { award, level, levelChanged: level !== row.level };
}

function publicSession(row, over) {
  const L = levelOf(row.kind, row.level), st = JSON.parse(row.state), sec = over ? JSON.parse(row.secret) : null;
  return { id: row.id, kind: row.kind, name: M().games[row.kind].name, level: row.level, paid: row.paid, startedAt: row.started_at, expiresAt: row.expires_at,
    status: row.status, game: GAMES[row.kind].view(L, st, sec) };
}

// A session past its time is lost. Called by every minigame action, so a stale one never blocks a new play.
function settleExpired(c, now, tick) {
  const row = activeRow(c);
  if (row && now > row.expires_at) { finish(c, row, 'expired', now, tick); return db.prepare('SELECT * FROM minigame_sessions WHERE id = ?').get(row.id); }
  return null;
}

// Start a play: the free one when it is there (or when asked for), otherwise one paid with standing.
function start(c, args, now, tick) {
  const G = M();
  if (!unlocked(c)) return fail('Trace recovery opens once you have read a data packet.');
  settleExpired(c, now, tick);
  if (activeRow(c)) return fail('A trace is already open. Finish it or let it go first.');
  const day = dayKey(now);
  const freeLeft = used(c, day, 'free') < G.freePerDay;
  const want = args && args.paid === 'standing' ? 'standing' : args && args.paid === 'free' ? 'free' : freeLeft ? 'free' : 'standing';
  if (want === 'free' && !freeLeft) return fail('Today\'s free trace has been used. It comes back at midnight.');
  if (want === 'standing') {
    if (used(c, day, 'standing') >= G.paidPerDay) return fail(`That is all ${G.paidPerDay} paid traces for today. More at midnight.`);
    if (standing(c).spendable < G.cost) return fail(`A trace costs ${G.cost} standing.`);
    db.prepare('UPDATE colonies SET standing_spent = standing_spent + ? WHERE id = ?').run(G.cost, c.id);
  }
  // A different game from the last one, when there is a choice.
  const last = db.prepare('SELECT kind FROM minigame_sessions WHERE colony_id = ? ORDER BY id DESC LIMIT 1').get(c.id);
  let pool = kinds();
  if (last && pool.length > 1) pool = pool.filter((k) => k !== last.kind);
  const kind = pool[ri(pool.length)];
  const level = Math.max(0, Math.min(G.games[kind].levels.length - 1, skillOf(c, kind).level));
  const L = levelOf(kind, level);
  const { secret, state } = GAMES[kind].make(L);
  const id = Number(db.prepare(`INSERT INTO minigame_sessions (colony_id, kind, level, paid, cost, day, secret, state, started_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.id, kind, level, want, want === 'standing' ? G.cost : 0, day, JSON.stringify(secret), JSON.stringify(state), now, now + L.timeLimitSec * 1000).lastInsertRowid);
  // Finished sessions are kept for the difficulty report (scripts/minigame-report.js); their boards are dropped after two weeks.
  db.prepare("UPDATE minigame_sessions SET secret = '{}', state = '{}' WHERE colony_id = ? AND status != 'active' AND started_at < ? AND state != '{}'").run(c.id, now - 14 * 86400000);
  return { ok: true, session: publicSession(db.prepare('SELECT * FROM minigame_sessions WHERE id = ?').get(id), false) };
}

function ended(c, row, status, now, tick, reply) {
  const r = finish(c, row, status, now, tick);
  const after = db.prepare('SELECT * FROM minigame_sessions WHERE id = ?').get(row.id);
  return { ok: true, status: after.status, reply, award: r ? r.award : null, levelChanged: r ? r.levelChanged : false, session: publicSession(after, true) };
}

function move(c, args, now, tick) {
  const row = activeRow(c);
  const id = toInt(args && args.id);
  if (!row || row.id !== id) {
    const old = !Number.isNaN(id) && db.prepare('SELECT * FROM minigame_sessions WHERE id = ? AND colony_id = ?').get(id, c.id);
    return old && old.status !== 'active' ? { ok: true, status: old.status, session: publicSession(old, true) } : fail('That trace is not open.');
  }
  if (now > row.expires_at) return ended(c, row, 'expired', now, tick, null);
  const L = levelOf(row.kind, row.level), sec = JSON.parse(row.secret), st = JSON.parse(row.state);
  const r = GAMES[row.kind].move(L, sec, st, args.input, { elapsed: now - row.started_at });
  if (r.error) return fail(r.error);
  row.secret = JSON.stringify(sec); row.state = JSON.stringify(st);
  if (r.status !== 'active') return ended(c, row, r.status, now, tick, r.reply);
  db.prepare("UPDATE minigame_sessions SET secret = ?, state = ? WHERE id = ? AND status = 'active'").run(row.secret, row.state, row.id);
  return { ok: true, status: 'active', reply: r.reply, session: publicSession(row, false) };
}

// Give up the open trace (or close one whose time ran out). It counts as a loss.
function quit(c, args, now, tick) {
  const row = activeRow(c);
  if (!row) return fail('No trace is open.');
  const id = toInt(args && args.id);
  if (!Number.isNaN(id) && id !== row.id) return fail('That trace is not open.');
  return ended(c, row, now > row.expires_at ? 'expired' : 'abandoned', now, tick, null);
}

function view(c, now = Date.now()) {
  const G = M();
  if (!G) return null;
  const open = unlocked(c);
  const day = dayKey(now);
  const row = open ? activeRow(c) : null;
  return {
    unlocked: open, cost: G.cost, standing: standing(c), serverNow: now, nextReset: nextReset(now),
    free: { used: used(c, day, 'free'), limit: G.freePerDay },
    paid: { used: used(c, day, 'standing'), limit: G.paidPerDay },
    games: Object.fromEntries(kinds().map((k) => [k, { name: G.games[k].name, blurb: G.games[k].blurb, level: Math.min(skillOf(c, k).level, G.games[k].levels.length - 1), levels: G.games[k].levels.length }])),
    active: row ? publicSession(row, false) : null,
  };
}

module.exports = { stepsFor, paritySolve, parityClues, spliceChains, sweepScore, sweepLayout, BEGIN, END, start, move, quit, view, dayKey, nextReset, relayValid, turn, standing, unlocked, GAMES };
