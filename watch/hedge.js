// hedge: what hedging each settled bridge swap on PyBLØCK Exchange would have cost, without doing
// it (phase 1: read only towards the exchange). After a swap to SHA-256 the bridge holds more of
// its own coin (XBT) and less SHA-256 outbound, so the hedge sells XBT on the exchange
// (exchange side sell_xbt) until the SHA-256 paid out is back; after a reverse swap it buys XBT
// (buy_xbt) until the XBT paid out is back. The net is in the coin the bridge was paid in.
//
// The exchange's public data (no login):
//   GET api/exchange_swap.php?a=info   the house desk: rates.buy_xbt / sell_xbt (BTC per XBT,
//        commission included), rates.mkt_buy / mkt_sell (market, no commission), margin_buy /
//        margin_sell (%), min_xbt / max_xbt (XBT sats per swap), max_now_xbt[side] (largest swap
//        right now), avail_xbt[side] (what is left today)
//   GET api/exchange_swap.php?a=book   makers' offers: asks (they sell XBT: we buy) and bids
//        (they buy XBT: we sell), levels {price, xbt, offers, makers[{id, done, failed, new,
//        max_xbt}]}; fee_pct is charged to the maker, not the taker
//
// Configuration (environment), all optional:
//   HEDGE_SIM          0 turns it off                      (default: on)
//   HEDGE_API          the exchange's API                  (default: https://exchange.pyblock.xyz/api/exchange_swap.php)
//   HEDGE_ROUTE_PCT    Lightning routing estimate, % of what is paid to the exchange (default: 0.2)
//   HEDGE_LOG          one JSON line per swap              (default: ~/.local/state/bridge-watch/hedge-sim.jsonl)
//   HEDGE_BOOK_LOG     the book every 15 minutes           (default: ~/.local/state/bridge-watch/hedge-book.jsonl)
//   HEDGE_TZ           day of the daily summary            (default: Europe/Madrid)
//   HEDGE_SUMMARY_HOUR hour of the daily summary           (default: 21)
//   HEDGE_BUTTONS      1 adds the decision buttons to the swap message (phase 2; default: off)
'use strict';
const fs = require('fs');
const path = require('path');

const env = process.env;
const API = env.HEDGE_API || 'https://exchange.pyblock.xyz/api/exchange_swap.php';
const ROUTE_PCT = env.HEDGE_ROUTE_PCT !== undefined ? Number(env.HEDGE_ROUTE_PCT) : 0.2;
const STATE_DIR = path.join(env.HOME || '.', '.local/state/bridge-watch');
const LOG = env.HEDGE_LOG || path.join(STATE_DIR, 'hedge-sim.jsonl');
const BOOK_LOG = env.HEDGE_BOOK_LOG || path.join(STATE_DIR, 'hedge-book.jsonl');
const TZ = env.HEDGE_TZ || 'Europe/Madrid';
const SUMMARY_HOUR = Number(env.HEDGE_SUMMARY_HOUR || 21);
const ON = env.HEDGE_SIM !== '0';
const BUTTONS = env.HEDGE_BUTTONS === '1';
const BUTTON_TTL_S = 300;

// ---- the plan (pure) ----

// Where liquidity for one exchange side can come from, best price first. For sell_xbt we receive
// BTC (higher is better: makers' bids, then the desk's sell rate); for buy_xbt we pay BTC (lower
// is better: makers' asks, then the desk's buy rate). Each source: price (BTC per XBT, what the
// taker gets or pays), total (XBT sats available), perSwap (largest single swap), fee (taker's
// commission as a fraction, already inside the price; for reporting).
function sources(side, info, book) {
  const out = [];
  const min = Number(info && info.min_xbt) || 0;
  const max = Number(info && info.max_xbt) || Infinity;
  if (info && info.ok && info.rates) {
    const price = Number(info.rates[side]);
    const mkt = Number(side === 'sell_xbt' ? info.rates.mkt_sell : info.rates.mkt_buy) || price;
    const now = info.max_now_xbt ? Number(info.max_now_xbt[side]) : max;
    const avail = info.avail_xbt ? Number(info.avail_xbt[side]) : now;
    if (price > 0 && avail > 0 && now > 0) {
      out.push({ src: 'desk', price, mkt, total: avail, perSwap: Math.min(max, now), min,
        fee: side === 'sell_xbt' ? 1 - price / mkt : price / mkt - 1 });
    }
  }
  if (book && book.ok && book.on) {
    const levels = side === 'sell_xbt' ? book.bids : book.asks;
    for (const l of levels || []) {
      const makers = Array.isArray(l.makers) ? l.makers : [];
      // a level of only new makers is capped per swap at their new-maker limit
      const cap = makers.length && makers.every(m => m.new && m.max_xbt > 0) ? Math.max(...makers.map(m => m.max_xbt)) : max;
      if (Number(l.price) > 0 && Number(l.xbt) > 0) {
        out.push({ src: 'maker' + (makers[0] ? ':' + makers[0].id : ''), price: Number(l.price), mkt: null,
          total: Number(l.xbt), perSwap: Math.min(max, cap), min, fee: 0 });
      }
    }
  }
  out.sort((a, b) => side === 'sell_xbt' ? b.price - a.price : a.price - b.price);
  return out;
}

// The exchange swaps that bring back `target` sats of the coin paid out: for sell_xbt, BTC
// received (we pay XBT); for buy_xbt, XBT received (we pay BTC). Amounts on the exchange are XBT
// sats; each swap is between the exchange's min and the source's per-swap max. A last piece under
// the minimum is folded into the swap before it when that fits, else it is taken at the minimum
// (a little over-hedged), else left unhedged.
function planHedge({ side, target, srcs, routePct = ROUTE_PCT }) {
  const swaps = [];
  let got = 0;
  const xbtFor = (rest, price) => side === 'sell_xbt' ? Math.ceil(rest / price) : rest;
  const gets = (x, price) => side === 'sell_xbt' ? Math.floor(x * price) : x;
  const pays = (x, price) => side === 'sell_xbt' ? x : Math.ceil(x * price);
  for (const s of srcs) {
    let left = s.total;
    while (got < target && left > 0) {
      let x = Math.min(xbtFor(target - got, s.price), s.perSwap, left);
      if (x < s.min) {
        if (s.min > left || s.min > s.perSwap) break;
        // move part of the swap before into this one, so both stay at or over the minimum
        const prev = swaps[swaps.length - 1], move = s.min - x;
        if (prev && prev.src === s.src && prev.xbt - move >= s.min) {
          prev.xbt -= move; got -= prev.get; prev.get = gets(prev.xbt, s.price); got += prev.get;
          prev.pay = pays(prev.xbt, s.price); prev.fee = Math.round(prev.pay * s.fee); left += move;
          x = Math.min(xbtFor(target - got, s.price), s.perSwap, left);
          if (x < s.min) x = s.min;
        } else x = s.min;
      }
      const w = { src: s.src, xbt: x, price: s.price, get: gets(x, s.price), pay: pays(x, s.price) };
      w.fee = Math.round(w.pay * s.fee);
      swaps.push(w); got += w.get; left -= x;
    }
    if (got >= target) break;
  }
  const paid = swaps.reduce((a, w) => a + w.pay, 0);
  const fees = swaps.reduce((a, w) => a + w.fee, 0);
  const route = Math.ceil(paid * routePct / 100);
  const xbt = swaps.reduce((a, w) => a + w.xbt, 0);
  return {
    side, target, swaps, n: swaps.length, got, paid, exchangeFee: fees, route,
    price: xbt ? (side === 'sell_xbt' ? got : paid) / xbt : null,
    full: got >= target, frac: target > 0 ? Math.min(1, got / target) : 0,
  };
}

// A settled bridge swap against its hedge. received/paidOut in sats of each coin; the bridge's fee
// is what it earned in the coin it was paid in. The net is in that coin too: what came in, less
// what the hedge paid out (and its routing), plus any excess the hedge brought back, valued at its
// price. A partial hedge is compared with the same share of the swap.
function compare({ dir, received, paidOut, bridgeFee, plan }) {
  const excess = Math.max(0, plan.got - plan.target);
  // the excess, back in the coin paid to the exchange
  const excessValue = !excess || !plan.price ? 0 : (plan.side === 'sell_xbt' ? excess / plan.price : excess * plan.price);
  const base = received * plan.frac;
  const net = Math.round(base - plan.paid - plan.route + excessValue);
  return {
    dir, received, paidOut, bridgeFee: Math.round(bridgeFee),
    bridgePct: received ? bridgeFee / received * 100 : 0,
    net, netPct: base ? net / base * 100 : 0, hedgeable: plan.full,
  };
}

// ---- the exchange (read only) ----

async function getJson(a) {
  const r = await fetch(`${API}?a=${a}`, { signal: AbortSignal.timeout(8_000), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`exchange ${a}: HTTP ${r.status}`);
  return r.json();
}
async function snapshotBook() {
  const [info, book] = await Promise.all([getJson('info'), getJson('book').catch(() => null)]);
  return { ts: Date.now(), info, book };
}

const append = (file, o) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(o) + '\n', { mode: 0o600 });
};

// ---- per swap ----

// r: the journal record of a settled swap; dir: toSHA256 | toBLAKE2b.
async function simulate(r, dir, snap) {
  const inc = Math.round(Number(r.incoming_msat) / 1000), out = Math.round(Number(r.outgoing_msat) / 1000);
  const rate = Number(r.rate);
  const bridgeFee = rate > 0 ? inc - out / rate : 0;
  const side = dir === 'toSHA256' ? 'sell_xbt' : 'buy_xbt';
  snap = snap || await snapshotBook();
  const srcs = sources(side, snap.info, snap.book);
  const plan = planHedge({ side, target: out, srcs });
  const res = compare({ dir, received: inc, paidOut: out, bridgeFee, plan });
  const id = `${String(r.hash).slice(0, 12)}${String(r.created || '').replace(/\D/g, '').slice(-6)}`;
  return {
    ts: Date.now(), id, hash: String(r.hash).slice(0, 16), settled: r.updated || r.created, ...res,
    side, n: plan.n, got: plan.got, paidExchange: plan.paid, exchangeFee: plan.exchangeFee, route: plan.route,
    routePct: ROUTE_PCT, price: plan.price, frac: plan.frac, swaps: plan.swaps,
    desk: snap.info && snap.info.rates ? { buy: snap.info.rates.buy_xbt, sell: snap.info.rates.sell_xbt,
      mkt_buy: snap.info.rates.mkt_buy, mkt_sell: snap.info.rates.mkt_sell, min: snap.info.min_xbt, max: snap.info.max_xbt,
      max_now: snap.info.max_now_xbt, avail: snap.info.avail_xbt } : null,
    makers: snap.book && snap.book.ok ? { on: !!snap.book.on, asks: (snap.book.asks || []).length, bids: (snap.book.bids || []).length } : null,
    expires: Math.floor(Date.now() / 1000) + BUTTON_TTL_S,
  };
}

// ---- words ----
const nf = (v, lang) => Math.round(v).toLocaleString(lang === 'es' ? 'es-ES' : 'en-US', { useGrouping: 'always' });
const pctf = (v, lang) => (v >= 0 ? '+' : '') + v.toLocaleString(lang === 'es' ? 'es-ES' : 'en-US', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
// unit: the units of the coin the bridge was paid in
function line(s, lang, unit) {
  if (lang === 'es') {
    if (!s.hedgeable) return `🧮 Sin liquidez suficiente en PyBLØCK para cubrirlo` +
      (s.frac > 0 ? ` (solo el ${nf(s.frac * 100, lang)} %, ${s.n} cambios, margen neto ≈ ${pctf(s.netPct, lang)} %)` : '');
    return `🧮 Cobertura simulada: ${s.n} ${s.n === 1 ? 'cambio' : 'cambios'} en PyBLØCK, margen neto ≈ ${pctf(s.netPct, lang)} % (${s.net >= 0 ? '+' : ''}${nf(s.net, lang)} ${unit})`;
  }
  if (!s.hedgeable) return `🧮 Not enough liquidity on PyBLØCK to hedge it` +
    (s.frac > 0 ? ` (only ${nf(s.frac * 100, lang)} %, ${s.n} swaps, net ≈ ${pctf(s.netPct, lang)} %)` : '');
  return `🧮 Simulated hedge: ${s.n} swap(s) on PyBLØCK, net margin ≈ ${pctf(s.netPct, lang)} % (${s.net >= 0 ? '+' : ''}${nf(s.net, lang)} ${unit})`;
}
const failLine = lang => lang === 'es' ? '🧮 Cobertura simulada: no he podido leer PyBLØCK' : '🧮 Simulated hedge: could not read PyBLØCK';

// Phase 2: the decision buttons, valid BUTTON_TTL_S. callback_data must stay under 64 bytes.
function buttons(s, lang) {
  if (!BUTTONS) return null;
  const es = lang === 'es';
  const row = [[es ? '✅ Cubrir todo' : '✅ Hedge all', 'all']];
  if (s.n > 1 || s.hedgeable) row.push([es ? '½ Cubrir la mitad' : '½ Hedge half', 'half']);
  row.push([es ? '❌ Ignorar' : '❌ Ignore', 'no']);
  return { inline_keyboard: [row.map(([text, a]) => ({ text, callback_data: `h:${s.id}:${a}` }))] };
}

// ---- daily summary ----
const dayOf = (t, tz = TZ) => new Date(t).toLocaleDateString('sv-SE', { timeZone: tz });
const hourOf = (t, tz = TZ) => Number(new Date(t).toLocaleString('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));
function readLog(file = LOG) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
}
// units: { toSHA256: units of the bridge's own coin, toBLAKE2b: SHA-256 units }
function summary(day, rows, lang, units) {
  const today = rows.filter(r => !r.sim && r.ts && dayOf(r.ts) === day && !r.error);
  const ok = today.filter(r => r.hedgeable).length;
  const parts = [];
  for (const d of ['toSHA256', 'toBLAKE2b']) {
    const rs = today.filter(r => r.dir === d && r.hedgeable);
    if (!rs.length) continue;
    const net = rs.reduce((a, r) => a + r.net, 0), base = rs.reduce((a, r) => a + r.received, 0);
    parts.push(`${net >= 0 ? '+' : ''}${nf(net, lang)} ${units[d]} (${pctf(base ? net / base * 100 : 0, lang)} %)`);
  }
  if (lang === 'es') {
    return `🧮 Cobertura simulada de hoy: ${today.length} ${today.length === 1 ? 'cambio' : 'cambios'}, ${ok} cubribles en PyBLØCK` +
      (parts.length ? `; neto ${parts.join(' y ')}` : '') + '.';
  }
  return `🧮 Today's simulated hedge: ${today.length} swap(s), ${ok} hedgeable on PyBLØCK` + (parts.length ? `; net ${parts.join(' and ')}` : '') + '.';
}
// Once a day from SUMMARY_HOUR; st.hedgeDay remembers the day told (set to today on the first run,
// so a restart after the hour does not tell a day that had no simulation).
function summaryDue(st, now = Date.now()) {
  const day = dayOf(now);
  if (!st.hedgeDay) { st.hedgeDay = day; return null; }
  if (st.hedgeDay === day || hourOf(now) < SUMMARY_HOUR) return null;
  return day;
}

module.exports = { ON, LOG, BOOK_LOG, ROUTE_PCT, sources, planHedge, compare, snapshotBook, simulate, append, line, failLine, buttons, summary, summaryDue, readLog, dayOf };
