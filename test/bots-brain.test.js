'use strict';
// The bot brain's decisions, on small hand-made views (no server, no database): the late-game knots the telemetry showed
// (expansions waiting on orbital goods, the station's next ring, slots and links for selling, buying back what it sells).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Colony } = require('../bots/brain/model');
const { Ground } = require('../bots/brain/ground');
const { Supply } = require('../bots/brain/supply');
const { Orbit } = require('../bots/brain/orbit');
const { Trade } = require('../bots/brain/trade');
const { rngFrom } = require('../bots/brain');
const profiles = require('../bots/profiles');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'game_config.json'), 'utf8'));

// A view with the given places (type -> { resources: { r: amount | { amount, net } }, buildings, level }) and, optionally,
// a station (slots: [[resource, amount]...] padded to `size` open slots) and an orbital market.
function world({ places = {}, station = null, market = null, credits = 100000, tick = 1000, next = 'ring3', colony = {} } = {}) {
  const calls = [];
  const api = { act: async (route, body) => { calls.push({ route, body }); return { ok: true, id: calls.length }; } };
  const m = new Colony({ config, api, maxActions: 100 });
  const views = {};
  const districts = [];
  let id = 1;
  const res = (o) => Object.fromEntries(Object.entries(o || {}).map(([r, x]) => [r, typeof x === 'number' ? { amount: x, net: 0 } : x]));
  for (const [type, p] of Object.entries({ core: {}, ...places })) {
    const d = { id: id++, type, level: p.level || 5, resources: res(p.resources), buildings: p.buildings || [], orders: [], cap: 20000 };
    views[d.id] = d; districts.push({ id: d.id, type });
  }
  let orbital = { unlocked: true, station: null, launch: { next }, market, project: null, ships: { ships: [], territories: [] } };
  if (station) {
    const sid = id++;
    const slots = station.slots.map(([r, a], i) => ({ idx: i, state: 'open', resource: r, amount: a }));
    while (slots.length < (station.size || 6)) slots.push({ idx: slots.length, state: 'open', resource: null, amount: 0 });
    views[sid] = { id: sid, type: 'station', level: 1, resources: res(Object.fromEntries(station.slots)), buildings: [], orders: [], cap: 2000 };
    districts.push({ id: sid, type: 'station', orbital: true });
    orbital = { ...orbital, station: { districtId: sid, storage: { level: 1, cap: 2000, slots }, links: { level: 1, count: 4, rate: 25, list: [] } } };
  }
  m.v = {
    tick, districts, views, routes: [], shipments: [], orbital,
    colony: { credits, population: 100, maxPopulation: 100, morale: 80, hubLevel: 5, won: true, staffing: { ratio: 1, posts: 50 }, ...colony },
    resources: { clean_water: { amount: 5000, net: 5, cap: 20000 }, rations: { amount: 5000, net: 5, cap: 20000 } },
  };
  return { m, calls, byType: (t) => m.byType(t) };
}
const lv5 = (type, cost) => ({ id: 1, type, ring: 1, slot: 0, level: 5, xnext: { level: 6, cost } });

test('an expansion that needs orbital goods nobody on the ground holds asks the station instead of waiting on it', async () => {
  const cost = { frames: 15, fittings: 10, null_alloy: 2, lattice_cores: 2 };
  const { m, calls } = world({ places: { greenbelt: { buildings: [lv5('hydroponics_bay', cost)] }, freeport: {} } });
  const mem = {};
  const G = new Ground(m, mem, profiles.get('porter'));
  const S = new Supply(m, mem, profiles.get('porter'), G);
  const gb = m.byType('greenbelt');
  assert.equal(await S.expand(gb, 'hydroponics_bay'), false, 'not counted as under way: the plan looks for another plot');
  assert.deepEqual(Object.keys(mem.orbitDown).sort(), ['lattice_cores', 'null_alloy']);
  assert.equal(G.expandable(gb, gb.buildings[0]), false);
  assert.equal(calls.length, 0);
  // once the Core holds them they are shipped like anything else (the Core keeps none back)
  m.core().resources.null_alloy = { amount: 2, net: 0 };
  m.core().resources.lattice_cores = { amount: 2, net: 0 };
  assert.equal(G.expandable(gb, gb.buildings[0]), true);
  assert.equal(await S.expand(gb, 'hydroponics_bay'), true);
  assert.ok(calls.some((c) => c.route === 'shipment' && c.body.resource === 'null_alloy'), JSON.stringify(calls));
});

test('the station keeps the next ring\'s orbital goods back from sale', async () => {
  const market = (asks = []) => ({ maxOpenOrders: 10, maxQty: 500, ttlOptions: [60, 240, 960], orders: [], goods: [{ resource: 'lattice_cores', reference: 100, band: [50, 200], asks, bids: [] }] });
  const sell = async (have) => {
    const { m, calls } = world({ station: { slots: [['lattice_cores', have]] }, market: market() });
    const t = new Trade(m, { events: [] }, profiles.get('industrialist'), new Ground(m, {}, profiles.get('industrialist')), rngFrom(3));
    await t.orbitSell();
    return calls.filter((c) => c.route === 'orbit-market' && c.body.side === 'sell');
  };
  const need = config.orbital.launch.cycles.ring3.orbitalCost.lattice_cores;
  assert.equal((await sell(need + 1)).length, 0, 'one over the reserve is less than a lot');
  const s = await sell(need + 3);
  assert.equal(s.length, 1);
  assert.ok(s[0].body.qty <= 3, JSON.stringify(s));
});

test('a bot never buys back what it is selling, and a rich one buys what the next ring needs', async () => {
  const goods = [
    { resource: 'curios', reference: 30, band: [10, 60], asks: [{ price: 20, qty: 50, mine: false }], bids: [] },
    { resource: 'null_alloy', reference: 100, band: [50, 200], asks: [{ price: 110, qty: 40, mine: false }], bids: [] },
  ];
  const market = { maxOpenOrders: 10, maxQty: 500, ttlOptions: [60, 240, 960], orders: [], goods };
  let w = world({ station: { slots: [['curios', 300]] }, market });
  let t = new Trade(w.m, { selling: ['curios'], events: [] }, profiles.get('scavenger'), new Ground(w.m, {}, profiles.get('scavenger')), rngFrom(1));
  await t.orbitBuy();
  assert.equal(w.calls.length, 0, JSON.stringify(w.calls));
  // rich, and the station lacks the ring's goods: the cheap ask is taken (and the missing rest is still to find)
  w = world({ station: { slots: [['curios', 300], ['lattice_cores', 60]] }, market, credits: 2e6 });
  t = new Trade(w.m, { events: [] }, profiles.get('steward'), new Ground(w.m, {}, profiles.get('steward')), rngFrom(1));
  await t.launchBuy();
  const buy = w.calls.find((c) => c.route === 'orbit-market');
  assert.ok(buy && buy.body.resource === 'null_alloy' && buy.body.side === 'buy' && buy.body.qty === 40, JSON.stringify(w.calls));
});

test('trade counters survive another step starting them, and fills are told apart from orders', async () => {
  const market = { maxOpenOrders: 10, maxQty: 500, ttlOptions: [60, 240, 960], orders: [], goods: [] };
  const { m } = world({ station: { slots: [] }, market });
  const mem = { trade: { boughtForSupply: 40 } }; // (the supply step bought something on the ground first)
  const t = new Trade(m, mem, profiles.get('steward'), null, rngFrom(1));
  assert.equal(mem.trade.sold, 0);
  assert.equal(mem.trade.boughtForSupply, 40);
  // an order of 10 posted; next turn 4 are left, then it is gone before it was due to expire
  m.lastResult = { id: 7 };
  t.posted('sell', 10, 240);
  market.orders = [{ id: 7, side: 'sell', remaining: 4, ticksLeft: 200 }];
  t.fills();
  assert.equal(mem.trade.soldFilled, 6);
  market.orders = [];
  t.fills();
  assert.equal(mem.trade.soldFilled, 10);
});

test('a foundry run that fits only without the trade good on sale takes its slot; the next ring\'s goods come first', () => {
  const ship = { id: 1, state: 'docked', integrity: 100, hold: 600, power: 50, linkRate: 15 };
  const goods = Object.keys(config.orbitalRecipes).map((g) => ({ resource: g, reference: g === 'lattice_cores' ? 50 : g === 'null_alloy' ? 40 : 100, band: [1, 999], asks: [], bids: [] }));
  const make = (size, selling) => {
    const { m } = world({ station: { slots: [['power_cells', 100], ['frames', 150], ['fittings', 110]], size }, market: { goods, orders: [] } });
    const o = new Orbit(m, { selling }, profiles.get('scavenger'), null);
    o.tripFor = () => ({ plan: { rate: 1, links: [] } });
    return o;
  };
  const tight = make(6, ['curios']);
  assert.equal(tight.chooseRun(ship), null, 'three slots kept, one for curios: two left, and every run needs three');
  assert.ok(tight.chooseRun(ship, 1), 'with the curios slot given up, a run fits');
  assert.equal(make(9, []).chooseRun(ship).good, 'lattice_cores', 'the next ring needs lattice cores, worth more than their price says');
  // while squeezed, only orbital goods are put up for sale
  const { m } = world({ station: { slots: [] }, market: { goods, orders: [] }, places: { freeport: { resources: { curios: 900 } } } });
  const mem = { orbit: { run: { good: 'phase_cells', squeezed: true } } };
  const t = new Trade(m, mem, profiles.get('scavenger'), null, rngFrom(1));
  assert.deepEqual(t.chooseSelling(), []);
  delete mem.orbit.run.squeezed;
  assert.deepEqual(t.chooseSelling(), ['curios']);
});

test('full homes past level 5 take larger families or tighter spaces while the place can spare the goods', async () => {
  const H = config.expansion.classes.housing.options;
  const habitat = (extra = {}) => ({ id: 5, type: 'habitat', ring: 3, slot: 0, level: 5, ...extra });
  const { m, calls } = world({ places: {} });
  m.core().buildings = [habitat()];
  m.core().resources = { scrap: { amount: 5000, net: 30 }, biomass: { amount: 4000, net: 20 }, meals: { amount: 50, net: 1 } };
  const G = new Ground(m, { events: [] }, profiles.get('industrialist'));
  await G.households();
  assert.deepEqual(calls.map((c) => [c.body.option, c.body.enabled]), [['tighter_spaces', true]], 'not larger families: too few meals');
  assert.ok(H.tighter_spaces.inputsPerTick.scrap > 0);
  // the goods run out: switched off
  calls.length = 0;
  m.core().buildings = [habitat({ boosts: { tighter_spaces: 'starved' } })];
  await G.households();
  assert.deepEqual(calls.map((c) => [c.body.option, c.body.enabled]), [['tighter_spaces', false]]);
  // room in the homes already: nothing switched on
  calls.length = 0;
  m.core().buildings = [habitat()];
  m.v.colony.maxPopulation = 200;
  await G.households();
  assert.equal(calls.length, 0);
});

test('the money pit, past 2 million credits, takes a few listed orbital goods off the market now and then and jettisons them', async () => {
  const { Sink } = require('../bots/brain/sink');
  const P = profiles.get('moneypit');
  const goods = [
    { resource: 'lattice_cores', reference: 1400, band: [700, 2800], bids: [], asks: [{ price: 1300, qty: 1, maker: true }, { price: 1450, qty: 3, maker: false }] },
    { resource: 'null_alloy', reference: 1400, band: [700, 2800], bids: [], asks: [{ price: 1500, qty: 9, maker: false }, { price: 2000, qty: 50, maker: false }] },
    { resource: 'frames', reference: 216, band: [100, 400], bids: [], asks: [{ price: 200, qty: 500, maker: false }] },
    { resource: 'curios', reference: 30, band: [15, 60], bids: [], asks: [{ price: 30, qty: 400, maker: false }] },
  ];
  const market = { maxOpenOrders: 10, maxQty: 1000, ttlOptions: [100, 300, 1000], orders: [], goods };
  const station = (more = [], size = 6) => ({ slots: [['power_cells', 100], ['frames', 150], ['fittings', 110], ...more], size });
  // not rich enough: nothing
  let w = world({ station: station(), market, credits: 1500000 });
  await new Sink(w.m, { events: [] }, P, rngFrom(1)).turn();
  assert.equal(w.calls.length, 0);
  // rich: the orbital good with the most units others listed within 15% of the reference (null alloy: 9; its 2000 ask is
  // too dear, and lattice cores' cheaper ask is the market maker's), from its cheapest ask, a few units. Never frames, and
  // curios only when no orbital good qualifies, however many are listed.
  w = world({ station: station(), market, credits: 2500000 });
  const mem = { events: [] };
  const sink = new Sink(w.m, mem, P, rngFrom(1));
  await sink.turn();
  const buy = w.calls.find((c) => c.route === 'orbit-market');
  assert.ok(buy && buy.body.resource === 'null_alloy' && buy.body.side === 'buy' && buy.body.price === 1500, JSON.stringify(w.calls));
  assert.ok(buy.body.qty >= 1 && buy.body.qty <= 4);
  assert.deepEqual(mem.sink.goods, ['null_alloy']);
  // not again until the interval has passed
  w.calls.length = 0;
  await sink.turn();
  assert.equal(w.calls.length, 0);
  // a slot of what it bought, once it holds enough, is jettisoned and rebuilt
  w = world({ station: station([['null_alloy', 45]]), market, credits: 100 });
  await new Sink(w.m, { events: [], sink: { bought: 45, spent: 0, dumped: 0, at: 0, goods: ['null_alloy'] } }, P, rngFrom(1)).turn();
  assert.deepEqual(w.calls.map((c) => c.route), ['jettison', 'rebuild-slot']);
  // every slot taken: the fullest of its own goes to make room for the next buy
  w = world({ station: station([['null_alloy', 5], ['lattice_cores', 30], ['chiral_serum', 2]]), market, credits: 2500000 });
  await new Sink(w.m, { events: [], sink: { bought: 0, spent: 0, dumped: 0, at: 0, goods: ['null_alloy', 'lattice_cores', 'chiral_serum'] } }, P, rngFrom(1)).turn();
  assert.deepEqual(w.calls.map((c) => c.route), ['orbit-market'], 'it holds null alloy already, so no room is needed');
  // a good it holds no slot for: the fullest slot of its own goes first
  const only = { ...market, goods: [{ resource: 'resonators', reference: 1400, band: [700, 2800], bids: [], asks: [{ price: 1400, qty: 2, maker: false }] }] };
  w = world({ station: station([['null_alloy', 5], ['lattice_cores', 30], ['chiral_serum', 2]]), market: only, credits: 2500000 });
  await new Sink(w.m, { events: [], sink: { bought: 0, spent: 0, dumped: 0, at: 0, goods: ['null_alloy', 'lattice_cores', 'chiral_serum'] } }, P, rngFrom(1)).turn();
  assert.deepEqual(w.calls.map((c) => [c.route, c.body.slot === undefined ? c.body.resource : c.body.slot]), [['jettison', 4], ['rebuild-slot', 4], ['orbit-market', 'resonators']]);
  // no orbital good worth taking (the maker's ask only, or too dear): trade goods instead, in bigger lots
  const tradeOnly = { ...market, goods: [{ ...goods[0], asks: [goods[0].asks[0]] }, { ...goods[1], asks: [goods[1].asks[1]] }, goods[2], goods[3], { resource: 'tool_steel', reference: 68, band: [34, 136], bids: [], asks: [{ price: 70, qty: 100, maker: false }] }] };
  w = world({ station: station(), market: tradeOnly, credits: 2500000 });
  await new Sink(w.m, { events: [] }, P, rngFrom(1)).turn();
  const tb = w.calls.find((c) => c.route === 'orbit-market');
  assert.ok(tb && tb.body.resource === 'curios' && tb.body.qty >= P.sink.tradeLot[0] && tb.body.qty <= P.sink.tradeLot[1], JSON.stringify(w.calls));
});

test('the money pit settles once its station is up: no expansions, no launches, surplus out by convoy', async () => {
  const P = profiles.get('moneypit');
  const { Endgame } = require('../bots/brain/endgame');
  const cost = { frames: 15, fittings: 10 };
  const { m, calls } = world({ station: { slots: [] }, places: { greenbelt: { buildings: [lv5('hydroponics_bay', cost)], resources: { frames: 100, fittings: 100 } }, freeport: {} } });
  const mem = { events: [] };
  const G = new Ground(m, mem, P);
  assert.equal(G.settled(), true);
  assert.equal(await new Supply(m, mem, P, G).expand(m.byType('greenbelt'), 'hydroponics_bay'), false);
  m.v.orbital.site = { staging: {}, catapult: {}, command: {} };
  m.v.orbital.launch = { next: 'ring2', ready: 'ring2' };
  await new Endgame(m, mem, P, G, rngFrom(1)).turn();
  assert.ok(!calls.some((c) => c.route === 'launch' || c.route === 'launch-cycle'), JSON.stringify(calls));
  // the convoy takes anything it carries above 60% of the Core's cap, down to 40%
  calls.length = 0;
  m.core().resources = { ingots: { amount: 15000, net: 0 }, clean_water: { amount: 9000, net: 5 } };
  m.v.contracts = { export: {}, import: {} };
  m.v.market = { prices: { clean_water: { buy: 3 }, rations: { buy: 3 } } };
  m.v.resources = { clean_water: { amount: 9000, net: 5, ticksLeft: null }, rations: { amount: 9000, net: 5, ticksLeft: null } };
  await G.contracts();
  const ex = calls.filter((c) => c.route === 'contract' && c.body.side === 'export');
  assert.ok(ex.some((c) => c.body.resource === 'ingots' && c.body.amount > 0), JSON.stringify(ex));
  assert.ok(!ex.some((c) => c.body.resource === 'clean_water'), 'below 60%: kept');
});

test('global project contributions never donate the next ring\'s orbital goods', async () => {
  const { m, calls } = world({
    station: { slots: [['power_cells', 100], ['frames', 200], ['fittings', 150], ['lattice_cores', 55], ['null_alloy', 70], ['phase_cells', 40]], size: 9 },
  });
  m.v.orbital.project = { status: 'active', endsIn: 500, needs: { lattice_cores: 40, null_alloy: 40, phase_cells: 40 }, contributed: {} };
  m.v.orbital.ships.ships = [{ id: 1, num: 1, state: 'docked', integrity: 100, hold: 600 }];
  await new Orbit(m, { events: [] }, profiles.get('industrialist'), null).contribute();
  const contrib = calls.find((c) => c.route === 'project-contribute');
  assert.ok(contrib, JSON.stringify(calls));
  assert.equal(contrib.body.cargo.lattice_cores, undefined, 'below the 60 reserve: kept');
  assert.equal(contrib.body.cargo.null_alloy, 5, 'only half of the 10 above the 60 reserve');
  assert.equal(contrib.body.cargo.phase_cells, 20);
});

test('orbital links release at fractional target and refill selling goods above the sell keep floor', async () => {
  const { m, calls } = world({
    places: { core: { resources: { power_cells: 500, tool_steel: 500 } } },
    station: { slots: [['power_cells', 99.6], ['frames', 300], ['fittings', 200], ['tool_steel', 22]], size: 9 },
  });
  const sid = m.v.orbital.station.districtId;
  m.v.routes = [{ fromDistrict: m.core().id, toDistrict: sid, resource: 'power_cells', rate: 25, reserve: 0, target: 100 }];
  const mem = { selling: ['tool_steel'], events: [] };
  await new Orbit(m, mem, profiles.get('porter'), new Ground(m, mem, profiles.get('porter'))).links();
  assert.ok(calls.some((c) => c.route === 'route' && c.body.resource === 'power_cells' && c.body.rate === 0), '99.6 cannot receive another integer unit toward 100, so the link closes');
  assert.ok(calls.some((c) => c.route === 'route' && c.body.resource === 'tool_steel' && c.body.rate > 0), 'tool_steel at 22 with keep 20 + lot [3,12] triggers a refill');
});

test('slot accounting avoids double-counting selling goods, respects launch reserves, purges empty rares, and aborts stalled runs', async () => {
  const ship = { id: 1, num: 1, state: 'docked', integrity: 100, hold: 600, power: 50, linkRate: 15 };
  const goods = Object.keys(config.orbitalRecipes).map((g) => ({ resource: g, reference: 1400, band: [700, 2800], asks: [], bids: [] }));
  // 6-slot station selling ['phase_cells', 'curios']: squeezing curios leaves 2 slots, which fits phase_cells (2 rares)
  let w = world({ station: { slots: [['power_cells', 300], ['frames', 300], ['fittings', 200], ['phase_cells', 39], ['phase_silt', 0], ['chiral_salts', 0]], size: 6 }, market: { goods, orders: [] } });
  let o = new Orbit(w.m, { selling: ['phase_cells', 'curios'], events: [] }, profiles.get('scavenger'), null);
  o.tripFor = () => ({ plan: { rate: 1, links: [] } });
  assert.equal(o.chooseRun(ship, 1).good, 'phase_cells', 'phase_cells is already in selling so it is not counted twice');
  // empty rare slot not in keepSet is purged
  await o.purge();
  assert.ok(w.calls.some((c) => c.route === 'jettison' && (c.body.slot === 4 || c.body.slot === 5)), JSON.stringify(w.calls));

  // 9-slot station with 2 launch reserves + 2 selling orbital goods (7 locked): chiral_serum (3 new slots) does not fit, phase_cells (2 new) does
  w = world({
    station: { slots: [['power_cells', 99], ['frames', 500], ['fittings', 500], ['null_alloy', 13], ['lattice_cores', 1], ['phase_cells', 890], ['chiral_serum', 1]], size: 9 },
    market: { goods, orders: [] },
  });
  o = new Orbit(w.m, { selling: ['chiral_serum', 'phase_cells'], events: [] }, profiles.get('industrialist'), null);
  o.tripFor = () => ({ plan: { rate: 1, links: [] } });
  const pick = o.chooseRun(ship);
  assert.ok(pick && pick.good === 'phase_cells', JSON.stringify(pick));

  // stalled foundry run waiting > 1200 ticks for missing ground input aborts and enters avoid cooldown
  w = world({
    tick: 5000,
    station: { slots: [['power_cells', 200], ['frames', 300], ['fittings', 200], ['drift_spores', 800], ['hum_resin', 300]], size: 9 },
    market: { goods, orders: [] },
  });
  w.m.stationView().buildings = [{ id: 9, type: 'orbital_foundry', ring: 1, slot: 0, paused: false }, { id: 10, type: 'klein_reactor', ring: 1, slot: 1, paused: false }];
  const mem = { events: [], orbit: { run: { good: 'chiral_serum', fetch: { drift_spores: 'home', hum_resin: 'home' }, startedAt: 2000, progressAt: 3000 }, trips: {}, expected: [], made: 0, bought: [] } };
  o = new Orbit(w.m, mem, profiles.get('steward'), null);
  await o.foundryStep();
  assert.equal(mem.orbit.run, null);
  assert.ok(mem.orbit.avoid.chiral_serum > 5000);
});

test('launchBuy takes affordable asks even with an open resting bid and caps resting bid size', async () => {
  const goods = [
    { resource: 'lattice_cores', reference: 1400, band: [700, 2800], asks: [{ price: 1512, qty: 1, mine: false }], bids: [] },
    { resource: 'null_alloy', reference: 1400, band: [700, 2800], asks: [], bids: [] },
  ];
  const market = {
    maxOpenOrders: 10, maxQty: 1000, ttlOptions: [100, 300, 1000], goods,
    orders: [{ id: 1, resource: 'lattice_cores', side: 'buy', price: 1400, remaining: 10, ticksLeft: 200 }],
  };
  let w = world({ station: { slots: [['lattice_cores', 5], ['null_alloy', 60]], size: 9 }, market, credits: 2e6 });
  let t = new Trade(w.m, { events: [] }, profiles.get('porter'), new Ground(w.m, {}, profiles.get('porter')), rngFrom(1));
  await t.launchBuy();
  const askBuy = w.calls.find((c) => c.route === 'orbit-market');
  assert.ok(askBuy && askBuy.body.resource === 'lattice_cores' && askBuy.body.price === 1512 && askBuy.body.qty === 1, JSON.stringify(w.calls));

  // with no ask, resting bid is capped to 10 units rather than the full 60 short
  w = world({ station: { slots: [['lattice_cores', 60], ['null_alloy', 0]], size: 9 }, market: { ...market, orders: [] }, credits: 2e6 });
  t = new Trade(w.m, { events: [] }, profiles.get('porter'), new Ground(w.m, {}, profiles.get('porter')), rngFrom(1));
  await t.launchBuy();
  const bid = w.calls.find((c) => c.route === 'orbit-market');
  assert.ok(bid && bid.body.resource === 'null_alloy' && bid.body.qty === 10, JSON.stringify(w.calls));
});

test('Trade.feed ships trade goods for selling and foundry runs when Core is dry', async () => {
  const { m, calls } = world({
    places: { freeport: { resources: { preserves: 500, precision_tools: 400 } }, core: { resources: {} } },
    station: { slots: [['power_cells', 200]], size: 9 },
  });
  const mem = { events: [], orbit: { run: { good: 'resonators', fetch: {} } } };
  const G = new Ground(m, mem, profiles.get('steward'));
  const t = new Trade(m, mem, profiles.get('steward'), G, rngFrom(1));
  await t.feed(['preserves', 'precision_tools']);
  assert.ok(calls.some((c) => c.route === 'route' && c.body.resource === 'precision_tools'), JSON.stringify(calls));
  assert.ok(calls.some((c) => c.route === 'shipment' && c.body.resource === 'preserves'), JSON.stringify(calls));
});

test('ground survival: essential buildings ignore crew hold, full links do not spam refusals, households pause on doom, express buys emergency rations, raid asks for watch posts', async () => {
  const { m, calls } = world({
    places: {
      core: { resources: { scrap: 2000, machined_parts: 200 }, buildings: [{ id: 5, type: 'habitat', ring: 3, slot: 0, level: 5 }] },
      stacks: { resources: { rations: 500 } },
    },
    credits: 50000,
    colony: { population: 100, maxPopulation: 100, morale: 85, staffing: { ratio: 0.6, posts: 100 } },
  });
  const stacksMeta = m.v.districts.find((d) => d.type === 'stacks');
  stacksMeta.link = { capacity: 200, load: 200, next: { capacity: 260, upgradeCost: { frames: 8, fittings: 4, alloys: 60 } } };
  const mem = { events: [] };
  const G = new Ground(m, mem, profiles.get('broker'));

  // essential buildings are never held back by shortHanded
  assert.equal(G.shortHanded('hydroponics_bay'), false);
  assert.equal(G.shortHanded('parts_assembler'), true);

  // full link + unaffordable upgrade: zero refused route or link calls
  await G.routes([['stacks', 'core', 'rations', 30, 20]]);
  assert.equal(calls.filter((c) => c.route === 'route' || c.route === 'link').length, 0, JSON.stringify(calls));

  // doom active: households does not switch on new options
  calls.length = 0;
  m.core().resources = { scrap: { amount: 5000, net: 30 }, biomass: { amount: 4000, net: 20 }, meals: { amount: 5000, net: 20 }, clean_water: { amount: 5000, net: 20 } };
  m.v.doom = { phase: 'depleting', ticks: 150, resources: ['rations'] };
  await G.households();
  assert.equal(calls.length, 0);

  // emergency express triggers when rations will run out before the next convoy
  m.v.resources.rations = { amount: 200, net: -20, cap: 20000, ticksLeft: 10 };
  m.v.express = { fee: 350, readyIn: 0, active: null, prices: { rations: { buy: 9 }, clean_water: { buy: 7.5 } }, limits: { rations: 800, clean_water: 800 } };
  await G.emergencyExpress();
  const exp = calls.find((c) => c.route === 'express');
  assert.ok(exp && exp.body.buy.rations >= 400, JSON.stringify(calls));

  // raid forecast: missing optional shield does not set costShort; low defense flags watch_post
  calls.length = 0;
  mem.costShort = {};
  mem.wanted = {};
  m.v.hazard = {
    state: 'forecast', name: 'Raid',
    shield: { resource: 'field_kits', need: 17, have: 0, enabled: false },
    requirements: [{ kind: 'defense', need: 11, have: 2 }],
  };
  await G.hazards();
  assert.equal(Object.keys(mem.costShort).length, 0, 'missing optional field_kits shield should not raise cannot_afford');
  assert.ok(calls.some((c) => c.route === 'build' && c.body.type === 'watch_post') || Object.keys(mem.wanted).some((k) => k.endsWith(':watch_post')), JSON.stringify({ calls, wanted: mem.wanted }));
});

test('switching an existing bot to moneypit applies on heartbeat, clears stale plans, and frees a leftover full slot to buy', async () => {
  const { Runner } = require('../bots/runner');
  const { Sink } = require('../bots/brain/sink');
  const beats = [];
  const client = {
    heartbeat: async (st) => {
      beats.push(st.bots.map((b) => [b.user, b.profile]));
      return { ok: true, control: { paused: false, limit: null, profiles: null, claim: null }, profiles: { 42: 'moneypit' } };
    },
  };
  const r = new Runner({ limit: 5, profiles: profiles.ORDER, claim: 'all', turnTicks: 4, pollMs: 3600000, parkedMs: 0, recheckMs: 0, stateFile: '/tmp/bots-test-nonexistent.json', telemetry: 'off', log: 'quiet', uploadTelemetry: false }, client);
  r.bots.set(42, { userId: 42, username: 'Cmdr_A0FAA7', profile: 'porter', colonyId: 7, mem: { selling: ['tool_steel'], launchSaving: true, launchShort: { lattice_cores: 60 }, orbit: { run: { good: 'phase_cells' } } }, claimedAt: Date.now(), errors: 0, last: null });
  await r.heartbeat();
  const bot = r.bots.get(42);
  assert.equal(bot.profile, 'moneypit');
  assert.deepEqual(bot.mem.selling, []);
  assert.equal(bot.mem.launchSaving, false);
  assert.equal(bot.mem.orbit.run, null);
  assert.equal(beats.length, 2, 'reports back at once with the updated profile');
  assert.deepEqual(beats[1], [['Cmdr_A0FAA7', 'moneypit']]);

  // full station with leftover slots from the previous profile (none in sink.goods): Sink jettisons the least-full non-KEEP slot
  const goods = [{ resource: 'null_alloy', reference: 1400, band: [700, 2800], bids: [], asks: [{ price: 1450, qty: 4, maker: false }] }];
  const market = { maxOpenOrders: 10, maxQty: 1000, ttlOptions: [100, 300, 1000], orders: [], goods };
  const w = world({ station: { slots: [['power_cells', 200], ['frames', 400], ['fittings', 300], ['tool_steel', 22], ['preserves', 309], ['phase_cells', 500]], size: 6 }, market, credits: 5e6 });
  await new Sink(w.m, { events: [] }, profiles.get('moneypit'), rngFrom(1)).turn();
  assert.deepEqual(w.calls.map((c) => [c.route, c.body.slot === undefined ? c.body.resource : c.body.slot]), [['jettison', 3], ['rebuild-slot', 3], ['orbit-market', 'null_alloy']], JSON.stringify(w.calls));
});
