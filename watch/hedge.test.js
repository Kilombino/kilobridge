'use strict';
// node --test watch/hedge.test.js
const test = require('node:test');
const assert = require('node:assert');
const { sources, planHedge, compare, line, summary, summaryDue, buttons } = require('./hedge');

const info = (o = {}) => ({
  ok: true, min_xbt: 100_000, max_xbt: 2_000_000,
  rates: { buy_xbt: 0.004, sell_xbt: 0.0038, mkt_buy: 0.004 / 1.015, mkt_sell: 0.0038 / 0.985 },
  max_now_xbt: { buy_xbt: 2_000_000, sell_xbt: 2_000_000 }, avail_xbt: { buy_xbt: 20_000_000, sell_xbt: 20_000_000 }, ...o,
});
const emptyBook = { ok: true, on: true, asks: [], bids: [], fee_pct: 1 };

test('sell side: one desk swap when it fits, priced and charged', () => {
  const p = planHedge({ side: 'sell_xbt', target: 3_800, srcs: sources('sell_xbt', info(), emptyBook), routePct: 0.2 });
  assert.strictEqual(p.n, 1);
  assert.strictEqual(p.swaps[0].xbt, 1_000_000);
  assert.strictEqual(p.got, 3_800);
  assert.strictEqual(p.paid, 1_000_000);
  assert.strictEqual(p.route, 2_000);
  assert.ok(Math.abs(p.exchangeFee - 15_000) <= 1, p.exchangeFee); // 1.5 % of what was paid
  assert.ok(p.full);
});

test('split across swaps when the per-swap max is smaller', () => {
  // 19 000 BTC sats at 0.0038 = 5 000 000 XBT sats: 2 M + 2 M + 1 M
  const p = planHedge({ side: 'sell_xbt', target: 19_000, srcs: sources('sell_xbt', info(), emptyBook) });
  assert.deepStrictEqual(p.swaps.map(w => w.xbt), [2_000_000, 2_000_000, 1_000_000]);
  assert.ok(p.full);
});

test('best offers first: a maker bid above the desk is taken before it', () => {
  const book = { ...emptyBook, bids: [{ price: 0.0039, xbt: 1_500_000, offers: 1, makers: [{ id: 'm1', done: 3, failed: 0 }] }],
    asks: [{ price: 0.0041, xbt: 9_000_000, offers: 1, makers: [] }] };
  const s = sources('sell_xbt', info(), book);
  assert.deepStrictEqual(s.map(x => x.src), ['maker:m1', 'desk']);
  const p = planHedge({ side: 'sell_xbt', target: 19_000, srcs: s });
  assert.strictEqual(p.swaps[0].src, 'maker:m1');
  assert.strictEqual(p.swaps[0].xbt, 1_500_000);
  assert.strictEqual(p.swaps[0].fee, 0);  // the maker pays the exchange's fee
  assert.ok(p.full);
  // buying: the desk (0.004) beats the maker's ask (0.0041)
  assert.deepStrictEqual(sources('buy_xbt', info(), book).map(x => x.src), ['desk', 'maker']);
});

test('a level of new makers is capped per swap at their new-maker limit', () => {
  const book = { ...emptyBook, bids: [{ price: 0.0039, xbt: 1_000_000, offers: 1, makers: [{ id: 'n', new: true, max_xbt: 300_000 }] }] };
  const p = planHedge({ side: 'sell_xbt', target: 3_900, srcs: sources('sell_xbt', null, book) });
  assert.deepStrictEqual(p.swaps.map(w => w.xbt), [300_000, 300_000, 300_000, 100_000]);
});

test('buy side: XBT received is the target, BTC is paid with the commission inside', () => {
  const p = planHedge({ side: 'buy_xbt', target: 4_500_000, srcs: sources('buy_xbt', info(), emptyBook), routePct: 0.2 });
  assert.deepStrictEqual(p.swaps.map(w => w.xbt), [2_000_000, 2_000_000, 500_000]);
  assert.strictEqual(p.got, 4_500_000);
  assert.strictEqual(p.paid, 18_000);
  assert.strictEqual(p.route, 36);
  const c = compare({ dir: 'toBLAKE2b', received: 19_425, paidOut: 4_500_000, bridgeFee: 777, plan: p });
  assert.strictEqual(c.net, 19_425 - 18_000 - 36);
  assert.ok(c.hedgeable);
});

test('a last piece under the minimum borrows from the swap before it, or is taken at the minimum', () => {
  // 2 050 000 XBT: 2 M, then 50 000 under the 100 000 minimum: the first gives 50 000 to the second, exact
  const p = planHedge({ side: 'buy_xbt', target: 2_050_000, srcs: sources('buy_xbt', info(), emptyBook) });
  assert.deepStrictEqual(p.swaps.map(w => w.xbt), [1_950_000, 100_000]);
  assert.strictEqual(p.got, 2_050_000);
  // selling: same, the BTC received still reaches the target
  const s = planHedge({ side: 'sell_xbt', target: 7_700, srcs: sources('sell_xbt', info(), emptyBook) });
  assert.ok(s.swaps.every(w => w.xbt >= 100_000 && w.xbt <= 2_000_000)); assert.ok(s.got >= 7_700 && s.got < 7_700 + 4);
  // nothing before to borrow from: one swap at the minimum, over-hedged
  const q = planHedge({ side: 'buy_xbt', target: 50_000, srcs: sources('buy_xbt', info(), emptyBook) });
  assert.deepStrictEqual(q.swaps.map(w => w.xbt), [100_000]);
  // the over-hedge comes back in the comparison at its price
  const c = compare({ dir: 'toBLAKE2b', received: 1_000, paidOut: 50_000, bridgeFee: 0, plan: q });
  assert.strictEqual(c.net, Math.round(1_000 - 400 - q.route + 50_000 * 0.004));
});

test('insufficient liquidity: partial, not hedgeable, compared on the hedged share', () => {
  const i = info({ avail_xbt: { buy_xbt: 0, sell_xbt: 3_000_000 } });
  const p = planHedge({ side: 'sell_xbt', target: 19_000, srcs: sources('sell_xbt', i, emptyBook) });
  assert.ok(!p.full);
  assert.strictEqual(p.got, 11_400);
  assert.ok(Math.abs(p.frac - 0.6) < 1e-9);
  const c = compare({ dir: 'toSHA256', received: 5_100_000, paidOut: 19_000, bridgeFee: 100_000, plan: p });
  assert.ok(!c.hedgeable);
  assert.strictEqual(c.net, Math.round(5_100_000 * 0.6 - 3_000_000 - p.route));
  assert.match(line({ ...c, n: p.n, frac: p.frac }, 'es', 'sats BTC'), /Sin liquidez suficiente en PyBLØCK/);
  // nothing at all on that side
  const z = planHedge({ side: 'buy_xbt', target: 1_000_000, srcs: sources('buy_xbt', i, emptyBook) });
  assert.strictEqual(z.n, 0); assert.ok(!z.full);
  assert.strictEqual(line({ hedgeable: false, frac: 0, n: 0 }, 'es', 'x'), '🧮 Sin liquidez suficiente en PyBLØCK para cubrirlo');
});

test('toSHA256 against the bridge: net margin in the coin received', () => {
  const p = planHedge({ side: 'sell_xbt', target: 500_000, srcs: sources('sell_xbt', info({ max_xbt: 200_000_000, max_now_xbt: { sell_xbt: 200_000_000 }, avail_xbt: { sell_xbt: 200_000_000 } }), emptyBook), routePct: 0.2 });
  const c = compare({ dir: 'toSHA256', received: 134_000_000, paidOut: 500_000, bridgeFee: 2_680_000, plan: p });
  // 500 000 / 0.0038 = 131 578 948 XBT paid, +0.2 % routing
  assert.strictEqual(p.paid, 131_578_948);
  assert.strictEqual(c.net, 134_000_000 - 131_578_948 - Math.ceil(131_578_948 * 0.002));
  assert.match(line({ ...c, n: p.n }, 'es', 'sats BTC'), /^🧮 Cobertura simulada: 1 cambio en PyBLØCK, margen neto ≈ \+1,61 % \(\+2\.157\.894 sats BTC\)$/);
});

test('daily summary: once a day after the hour, not on the first run', () => {
  const st = {};
  const at = h => Date.parse(`2026-11-29T${String(h).padStart(2, '0')}:30:00+01:00`);
  assert.strictEqual(summaryDue(st, at(22)), null); // first run: remembers today
  assert.strictEqual(st.hedgeDay, '2026-11-29');
  const next = Date.parse('2026-11-30T20:59:00+01:00'), after = Date.parse('2026-11-30T21:00:00+01:00');
  assert.strictEqual(summaryDue(st, next), null);
  assert.strictEqual(summaryDue(st, after), '2026-11-30');
  const ts = Date.parse('2026-11-30T12:00:00+01:00');
  const rows = [{ ts, dir: 'toSHA256', hedgeable: true, net: 1_000, received: 100_000 }, { ts, dir: 'toSHA256', hedgeable: false, net: 5, received: 9 },
    { ts: ts - 86400e3, dir: 'toSHA256', hedgeable: true, net: 9, received: 9 }];
  assert.strictEqual(summary('2026-11-30', rows, 'es', { toSHA256: 'sats BTC', toBLAKE2b: 'suits' }),
    '🧮 Cobertura simulada de hoy: 2 cambios, 1 cubribles; neto +1.000 sats BTC (+1,0 %).');
});

test('buttons stay off until phase 2 turns them on', () => {
  assert.strictEqual(buttons({ id: 'x', n: 2, hedgeable: true }, 'es'), null);
});

test('Paperclip: payments within its limits, priced with its spread', () => {
  const { planPaperclip } = require('./hedge');
  // after a toSHA256 swap: get 20 000 SHA-256 sats back paying XBT, at 0.004155 with 6 %
  const p = planPaperclip({ side: 'sell_xbt', target: 20_000, info: { open: true, rate: 0.004155, spread: 0.06, min_sat: 1_000, max_sat: 100_000 }, routePct: 0.2 });
  assert.strictEqual(p.n, 1);
  assert.strictEqual(p.got, 20_000);
  assert.strictEqual(p.paid, Math.ceil(20_000 / 0.004155 * 1.06));
  assert.ok(p.full);
  const c = compare({ dir: 'toSHA256', received: 5_272_049, paidOut: 20_000, bridgeFee: 0, plan: p });
  assert.strictEqual(c.net, 5_272_049 - p.paid - p.route);
  // bigger than its per-payment max: split; under its min: taken at the min
  const q = planPaperclip({ side: 'buy_xbt', target: 250_000, info: { open: true, rate: 231, spread: 0.03, min_sat: 100_000, max_sat: 200_000 } });
  assert.deepStrictEqual(q.swaps.map((w) => w.get), [200_000, 100_000]);
  // closed: nothing planned
  assert.strictEqual(planPaperclip({ side: 'buy_xbt', target: 1, info: { open: false, status: 'price_pause' } }).n, 0);
});

test('the line names the venue and the other one', () => {
  const s = { hedgeable: true, n: 1, netPct: 2.7, net: 140_000, venue: 'paperclip', alt: { venue: 'pyblock', netPct: -1.5, hedgeable: true } };
  assert.strictEqual(line(s, 'es', 'sats BTC'), '🧮 Cobertura simulada: 1 cambio en Paperclip, margen neto ≈ +2,7 % (+140.000 sats BTC) · en PyBLØCK: -1,5 %');
});
