'use strict';
// The bot API: how the bot runner (bots/runner.js, a separate process) finds parked colonies, claims them and plays them.
//
// It is off unless BOT_API_KEY is set, and every request must carry that key as a bearer token. A bot plays through the very
// same actions as a player (src/routes.js) under an account of its own: a generated callsign whose passcode nobody knows,
// marked with the profile it plays (users.bot_profile). Claiming goes through absence.claim, so the colony's previous
// commander, if they were a real player, is told when they next sign in, exactly as for any other claim.
//
//   GET  /api/bot/info                         tick, tick length and what the server allows
//   GET  /api/bot/config                       the game config (the bot plans with the same numbers the server runs)
//   GET  /api/bot/parked                       parked colonies waiting to be claimed
//   GET  /api/bot/parked/:colonyId             the full view of one, so the runner can judge it before claiming
//   POST /api/bot/claim {colonyId, profile}    claim it into a new bot account
//   GET  /api/bot/colonies                     the colonies bots run now
//   GET  /api/bot/colonies/:userId/state       one bot's view (what a player's client gets)
//   POST /api/bot/colonies/:userId/act/:route  one game action, as POST /api/<route> for a player
//   POST /api/bot/colonies/:userId/release     give the colony up: it parks again, under a generated account
//   GET  /api/bot/control                      the admin panel's pause and overrides
//   POST /api/bot/heartbeat {status, telemetry}  the runner's report (and new telemetry lines); answers with the control
const crypto = require('crypto');
const express = require('express');
const store = require('./db');
const actions = require('./actions');
const absence = require('./absence');
const engine = require('./engine');
const security = require('./security');
const ACTION_ROUTES = require('./routes');
const { body: plainBody, toInt } = require('./validate');
const { viewFor } = require('./state');
const { db, config } = store;

const ACTIONS = new Map(ACTION_ROUTES);
// Actions a bot never takes: wiping the colony is not a bot's call (a failed colony is released instead), and trace
// recovery is for players (the fragments it earns only unlock lore).
const REFUSED = new Set(['reset', 'restart', 'minigame-start', 'minigame-move', 'minigame-quit']);
const PROFILE = /^[a-z][a-z0-9_]{1,23}$/;

// The key: BOT_API_KEY, unless the admin panel has issued a new one (only its hash is kept, in meta `bot_key_sha256`). The
// panel can also switch the API off altogether (`bot_api_off`), and pause the bots (`bots_paused`): the runner then takes no
// turns and claims nothing, and the server refuses claims and actions until they are resumed.
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const envKey = () => process.env.BOT_API_KEY || '';
const keyHash = () => store.getMeta('bot_key_sha256') || (envKey().length >= 16 ? sha(envKey()) : '');
const keySource = () => (store.getMeta('bot_key_sha256') ? 'panel' : envKey().length >= 16 ? 'env' : null);
const enabled = () => !!keyHash() && store.getMeta('bot_api_off') !== '1';
// Paused from the panel, or the whole simulation is held (an admin paused it, or no player is active: there is nobody
// for the bots to play alongside, and their turns would keep nothing worth keeping moving).
const pausedByAdmin = () => store.getMeta('bots_paused') === '1';
const hold = () => { const h = require('./lifecycle').pauseState(); return h ? h.reason : null; };
const paused = () => pausedByAdmin() || !!hold();

function auth(req, res, next) {
  if (!enabled()) return res.status(404).json({ ok: false, error: 'Not found.' });
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  if (!m || !crypto.timingSafeEqual(Buffer.from(sha(m[1])), Buffer.from(keyHash()))) return res.status(401).json({ ok: false, error: 'Bad bot key.' });
  next();
}

// A new key, shown once. With BOT_API_KEY_FILE set (the runner on the same machine reads its key from that file), it is
// written there too, so the runner picks it up without a restart.
function resetKey() {
  const k = crypto.randomBytes(24).toString('base64url');
  store.setMeta('bot_key_sha256', sha(k));
  const file = process.env.BOT_API_KEY_FILE;
  let wrote = false;
  if (file) {
    try { require('fs').writeFileSync(file, `${k}\n`, { mode: 0o600 }); wrote = true; } catch (e) { wrote = false; }
  }
  return { key: k, file: file || null, wrote };
}

// The runner's settings that the panel overrides (each null: the runner's own environment decides).
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
const overrides = () => ({ limit: null, profiles: null, claim: null, ...parse(store.getMeta('bot_control'), {}) });
function setOverrides(o) {
  const cur = overrides();
  const next = { ...cur, ...o };
  store.setMeta('bot_control', JSON.stringify({ limit: next.limit, profiles: next.profiles, claim: next.claim }));
  return overrides();
}
const control = () => ({ paused: paused(), why: pausedByAdmin() ? 'bots' : hold() === 'admin' ? 'simulation-paused' : hold() === 'idle' ? 'no-active-players' : null, ...overrides() });

// What the runner last said about itself (kept in memory: it reports every loop).
let runner = null;
const runnerStatus = () => runner;

// The runner's telemetry, kept here so the panel can read and export it; older than BOT_TELEMETRY_DAYS (default 90) is pruned.
const telemetryDays = () => Math.max(1, Number(process.env.BOT_TELEMETRY_DAYS) || 90);
let telemetryWrites = 0;
const storeTelemetry = db.transaction((lines) => {
  const ins = db.prepare('INSERT INTO bot_telemetry (at, ev, bot, profile, colony, data) VALUES (?, ?, ?, ?, ?, ?)');
  let n = 0;
  for (const l of lines) {
    if (!l || typeof l !== 'object' || typeof l.ev !== 'string') continue;
    const at = Date.parse(l.at) || Date.now();
    ins.run(at, l.ev.slice(0, 32), typeof l.bot === 'string' ? l.bot.slice(0, 40) : null, typeof l.profile === 'string' ? l.profile.slice(0, 24) : null, Number.isInteger(l.colony) ? l.colony : null, JSON.stringify(l).slice(0, 64000));
    n++;
  }
  if ((telemetryWrites += n) > 2000) { telemetryWrites = 0; db.prepare('DELETE FROM bot_telemetry WHERE at < ?').run(Date.now() - telemetryDays() * 86400000); }
  return n;
});

const botUser = (userId) => db.prepare('SELECT id, username, bot_profile AS profile FROM users WHERE id = ? AND bot_profile IS NOT NULL').get(userId);

// A bot taking its turn is a commander at the screen: the colony stays simulated, and hazards may start for it.
function present(userId) {
  absence.markActive(userId);
  db.prepare('UPDATE colonies SET last_seen_at = ? WHERE user_id = ?').run(Date.now(), userId);
}

// A new account for a bot: a callsign like any generated one, a passcode nobody knows, and the profile it plays.
function botAccount(profile) {
  const id = absence.generatedAccount();
  db.prepare('UPDATE users SET generated = 0, bot_profile = ? WHERE id = ?').run(profile, id);
  return id;
}

const claim = db.transaction((colonyId, profile, now = Date.now()) => {
  const c = db.prepare('SELECT * FROM colonies WHERE id = ?').get(colonyId);
  if (!c || absence.phase(c, now) !== 'parked') return { ok: false, error: 'Only a parked colony can be claimed.' };
  const userId = botAccount(profile);
  const r = absence.claim(colonyId, userId, now);
  if (!r.ok) throw new Error(r.error); // (rolls the new account back with it)
  db.prepare('UPDATE colonies SET away_notice = NULL WHERE id = ?').run(colonyId);
  return { ok: true, userId, username: db.prepare('SELECT username FROM users WHERE id = ?').get(userId).username };
});

// Give a colony back: it parks again under a generated account (where a player or another bot may claim it), and the bot
// account, now empty, is removed.
const release = db.transaction((userId, now = Date.now()) => {
  const c = db.prepare('SELECT id FROM colonies WHERE user_id = ?').get(userId);
  if (c) absence.release(c.id, now);
  db.prepare('DELETE FROM users WHERE id = ? AND bot_profile IS NOT NULL').run(userId);
  return { ok: true };
});

function router() {
  const r = express.Router();
  const limit = security.limiter({ windowMs: 10000, max: Number(process.env.BOT_API_RATE_LIMIT) || 1500, key: () => 'bot' });
  // bodies are small, but the listing's blacklist can run to a few thousand keys
  r.use(auth, limit, express.json({ limit: '256kb', strict: true }));
  let cfgJson = null;

  r.get('/info', (req, res) => {
    const t = engine.timing();
    res.json({ ok: true, tick: t.globalTick, tickMs: t.tickMs, nextTickAt: t.lastTickAt + t.tickMs, absence: config.global.absence, control: control() });
  });
  // What the admin panel wants of the runner (pause, overrides). The runner asks every loop.
  r.get('/control', (req, res) => res.json({ ok: true, control: control() }));
  // The runner's report: its status and the telemetry written since its last report. The answer carries the control and
  // each bot's current profile so changes from the admin panel take effect on the next loop instead of waiting for poll().
  r.post('/heartbeat', (req, res) => {
    const b = plainBody(req.body);
    const st = b.status && typeof b.status === 'object' && !Array.isArray(b.status) ? b.status : {};
    runner = { at: Date.now(), ip: req.ip, status: st };
    const n = Array.isArray(b.telemetry) ? storeTelemetry(b.telemetry.slice(0, 2000)) : 0;
    const profs = Object.fromEntries(db.prepare('SELECT id, bot_profile AS profile FROM users WHERE bot_profile IS NOT NULL').all().map((u) => [u.id, u.profile]));
    res.json({ ok: true, stored: n, control: control(), profiles: profs });
  });
  r.get('/config', (req, res) => res.type('json').send(cfgJson || (cfgJson = JSON.stringify(config))));

  // The listing; POST { skip: ["12:1731400000000", ...] } leaves out colonies the runner has blacklisted (the colony id and
  // when it was parked, so one parked again later by someone else shows up again); ?since=<ms> only those parked since then.
  const parked = (req, res) => {
    if (paused()) return res.json({ ok: true, parked: [], paused: true });
    const b = req.method === 'POST' ? plainBody(req.body) : {};
    const skip = (Array.isArray(b.skip) ? b.skip : []).map(String).filter((k) => /^\d+:\d+$/.test(k)).slice(0, 5000);
    const since = Math.max(0, toInt(req.query.since) || 0);
    const list = absence.listParked(Math.min(200, toInt(req.query.limit) || 100), skip, since).map((p) => {
      const c = db.prepare('SELECT hub_level, population, status, won FROM colonies WHERE id = ?').get(p.id);
      return { colonyId: p.id, holder: p.username, generated: !!p.generated, bot: false, parkedAt: p.parkedAt, lastActive: p.lastActive, hubLevel: c.hub_level, population: c.population, status: c.status, won: !!c.won };
    });
    res.json({ ok: true, parked: list });
  };
  // paused: nothing to claim
  const notPaused = (req, res, next) => (paused() ? res.status(503).json({ ok: false, error: 'Bots are paused.', paused: true }) : next());
  r.get('/parked', parked);
  r.post('/parked', parked);
  r.get('/parked/:colonyId', (req, res) => {
    const c = db.prepare('SELECT * FROM colonies WHERE id = ?').get(toInt(req.params.colonyId));
    if (!c || absence.phase(c) !== 'parked') return res.status(404).json({ ok: false, error: 'No such parked colony.' });
    res.json({ ok: true, state: viewFor(c.user_id) });
  });
  r.post('/claim', notPaused, (req, res) => {
    const b = plainBody(req.body);
    const colonyId = toInt(b.colonyId);
    if (Number.isNaN(colonyId)) return res.status(400).json({ ok: false, error: 'Bad colony.' });
    if (typeof b.profile !== 'string' || !PROFILE.test(b.profile)) return res.status(400).json({ ok: false, error: 'Bad profile.' });
    const out = claim(colonyId, b.profile);
    res.status(out.ok ? 200 : 409).json(out);
  });

  r.get('/colonies', (req, res) => {
    const list = db.prepare(`SELECT u.id AS userId, u.username, u.bot_profile AS profile, c.id AS colonyId, c.hub_level AS hubLevel, c.status, c.population, c.parked_at AS parkedAt
      FROM users u LEFT JOIN colonies c ON c.user_id = u.id WHERE u.bot_profile IS NOT NULL ORDER BY u.id`).all();
    res.json({ ok: true, colonies: list });
  });
  const forBot = (req, res, next) => {
    const u = botUser(toInt(req.params.userId));
    if (!u) return res.status(404).json({ ok: false, error: 'No such bot.' });
    req.bot = u;
    next();
  };
  r.get('/colonies/:userId/state', forBot, (req, res) => {
    present(req.bot.id);
    res.json({ ok: true, state: viewFor(req.bot.id) });
  });
  r.post('/colonies/:userId/act/:route', notPaused, forBot, (req, res) => {
    const name = ACTIONS.get(req.params.route);
    if (!name || REFUSED.has(req.params.route)) return res.status(404).json({ ok: false, error: 'No such action.' });
    present(req.bot.id);
    const result = actions[name](req.bot.id, plainBody(req.body));
    const withState = req.query.state !== '0';
    res.status(result.ok ? 200 : 400).json({ ...result, state: result.ok && withState ? viewFor(req.bot.id) : undefined });
  });
  r.post('/colonies/:userId/release', forBot, (req, res) => res.json(release(req.bot.id)));
  return r;
}

module.exports = { router, enabled, paused, pausedByAdmin, keySource, resetKey, overrides, setOverrides, control, runnerStatus, storeTelemetry, claim, release, botAccount, PROFILE };
