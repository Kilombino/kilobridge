// bridge-watch: tells the bridge's operator on Telegram about every swap the
// bridge finishes, and raises alerts when the bridge needs them: a swap waiting
// on the operator, a lost swap, the SHA-256 side short of outbound (below the
// reserve kept for other uses of that node), the bridge down, or the day's
// volume past its cap. It also publishes what the web front end needs to
// enforce the cap and the reserve (LIMITS_FILE), so the web needs no access to
// the node.
//
// Configuration (environment):
//   TELEGRAM_TOKEN   bot token                       (required; or TELEGRAM_TOKEN_FILE,
//                    or a systemd credential named telegram-token)
//   TELEGRAM_CHAT    chat id to tell                 (required)
//   LND_REST         the bridge's lnd REST address, e.g. https://127.0.0.1:8080. With it,
//   LND_MACAROON     a read-only macaroon (offchain:read is all this needs) and
//   LND_TLS_CERT     lnd's tls.cert, the node is read over REST with only that macaroon.
//                    Without them, lncli inside the container (with its admin macaroon).
//   LND_CONTAINER    the bridge's lnd container      (default: lnd)
//   LND_NETWORK      lncli --network                 (default: mainnet)
//   JOURNAL          swap journal inside the container
//                    (default: /root/.lnd/data/chain/bitcoin/mainnet/bridge/swaps.journal)
//   STATE_FILE       where this keeps what it told   (default: ~/.config/bridge-watch/state.json)
//   LIMITS_FILE      published for the web           (default: /srv/bridge-limits/limits.json)
//   RESERVE_SAT      SHA-256 outbound kept for other uses of that node (default: 0)
//   DAILY_CAP_SAT    SHA-256 sats the bridge may pay out a day (default: 1000000)
//   RESERVE_OWN_SAT  for the reverse direction (toBLAKE2b): this node's outbound kept for
//                    its other uses (default: 0)
//   DAILY_CAP_OWN_SAT  this chain's sats the reverse direction may pay out a day (default: 0,
//                    which keeps it closed on the web)
//   TIMEZONE         the day boundary                (default: UTC)
//   WATCH_SPLICES    tell about channel resizes (splices) of this node too (default: 1; 0 = off)
//   HEDGE_*          the simulated hedge of each swap on PyBLØCK Exchange: see hedge.js
'use strict';
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { decode } = require('../web/bolt11');
const hedge = require('./hedge');

const env = process.env;
const https = require('https');
const CHAT = env.TELEGRAM_CHAT;
const readSecret = f => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
const TOKEN = env.TELEGRAM_TOKEN ||
  (env.TELEGRAM_TOKEN_FILE ? readSecret(env.TELEGRAM_TOKEN_FILE) : '') ||
  (env.CREDENTIALS_DIRECTORY ? readSecret(path.join(env.CREDENTIALS_DIRECTORY, 'telegram-token')) : '');
const CONTAINER = env.LND_CONTAINER || 'lnd';
const NETWORK = env.LND_NETWORK || 'mainnet';
const JOURNAL = env.JOURNAL || '/root/.lnd/data/chain/bitcoin/mainnet/bridge/swaps.journal';
const STATE = env.STATE_FILE || path.join(env.HOME, '.config/bridge-watch/state.json');
const RESERVE_MSAT = Number(env.RESERVE_SAT || 0) * 1000;
const DAILY_CAP_MSAT = Number(env.DAILY_CAP_SAT || 1_000_000) * 1000;
const RESERVE_OWN_MSAT = Number(env.RESERVE_OWN_SAT || 0) * 1000;
const DAILY_CAP_OWN_MSAT = Number(env.DAILY_CAP_OWN_SAT || 0) * 1000;
const TZ = env.TIMEZONE || 'UTC';
// Words: the language of the messages and what the two sides are called.
const LANG = env.LANG_MESSAGES === 'es' ? 'es' : 'en';
const CHAIN = env.SHA_CHAIN || 'SHA-256';          // the chain the bridge pays on
const SHA = env.SHA_UNIT || 'sats SHA-256';        // its units
const OWN = env.OWN_UNIT || 'sats';                // the units the bridge is paid in
const PRICE = env.PRICE_UNIT || 'SHA-256 per coin';
// USDT value of each swap, from NonKYC's last prices: the market tickers of the two coins.
const USDT_OWN = env.USDT_TICKER_OWN || '';         // e.g. XBT_USDT; empty = no USDT line
const USDT_SHA = env.USDT_TICKER_SHA || 'BTC_USDT';
const OWN_COIN = env.OWN_COIN || 'coin';            // names for those prices
const SHA_COIN = env.SHA_COIN || 'SHA-256 coin';

const M = {
  en: {
    settled: (o, i, f, sp, r) => ['✅ Swap done on your bridge', `You paid ${o} ${SHA} and received ${i} ${OWN}.`,
      `Your fee: ~${f} ${OWN} (${sp} %).`, `Price: ${r} ${PRICE}.`],
    usdt: (got, own, sha) => `You got ${OWN_COIN} at ${got} (market ${own}); ${SHA_COIN} was at ${sha}.`,
    settledB: (o, i, f, sp, r) => ['✅ Reverse swap done on your bridge', `You paid ${o} ${OWN} and received ${i} ${SHA}.`,
      `Your fee: ~${f} ${SHA} (${sp} %).`, `Price: ${r} ${PRICE}.`],
    usdtB: (got, own, sha) => `You sold ${OWN_COIN} at ${got} (market ${own}); ${SHA_COIN} was at ${sha}.`,
    failedB: (o, i) => ['↩️ Reverse swap failed, refunded', `The ${OWN_COIN} invoice of ${o} ${OWN} could not be paid; the payer's ${i} ${SHA} went back. You lose nothing.`],
    abortedB: (o, i) => ['↩️ Reverse swap called off before paying', `The price moved against you (${o} ${OWN}); the payer's ${i} ${SHA} went back. You lose nothing.`],
    lostB: (o, i) => ['🚨 Reverse swap LOST', `${o} ${OWN} were paid but the ${i} ${SHA} could not be collected.`, 'Look at `lncli bridge status` now.'],
    capB: (pct, t, c) => `${pct === 1 ? '⛔ Daily cap of the reverse direction reached' : '⚠️ 80 % of the reverse direction\'s daily cap'}: ${t} of ${c} ${OWN} paid out today.`,
    lowB: (o, r) => `🟠 This node's outbound is down to ${o} ${OWN}, under the ${r} reserve. The web stops quoting the reverse direction until it is back.`,
    okB: (o) => `🟢 This node's outbound is above the reserve again (${o} ${OWN}).`,
    closedB: (code, why) => `⏸️ The reverse direction (paying ${OWN_COIN} invoices) is not quoting (${code}): ${why}.`,
    openB: '▶️ The reverse direction is quoting again.',
    failed: (o, i) => ['↩️ Swap failed, refunded', `The ${CHAIN} invoice of ${o} ${SHA} could not be paid; the payer's ${i} ${OWN} went back. You lose nothing.`],
    aborted: (o, i) => ['↩️ Swap called off before paying', `The price moved against you (${o} ${SHA}); the payer's ${i} ${OWN} went back. You lose nothing.`],
    lost: (o, i) => ['🚨 Swap LOST', `${o} ${SHA} were paid but the ${i} ${OWN} could not be collected.`, 'Look at `lncli bridge status` now.'],
    cap: (pct, t, c) => `${pct === 1 ? '⛔ Daily cap reached' : '⚠️ 80 % of the daily cap'}: ${t} of ${c} ${SHA} paid out today.`,
    down: (why) => `🔴 The bridge cannot serve: ${why}.`, up: '🟢 The bridge is serving again.',
    closed: (code, why) => `⏸️ The bridge is not quoting (${code}): ${why}.${code === 'chain_unmeasured' ? ' It reopens by itself once enough blocks of the new difficulty epoch have been seen.' : ''}`,
    open: '▶️ The bridge is quoting again.',
    ops: (n) => `🛠️ ${n} swap(s) need you: lncli bridge status`,
    low: (o, r) => `🟠 The ${CHAIN} node's outbound is down to ${o} ${SHA}, under the ${r} reserve. The web stops quoting until it is back.`,
    ok: (o) => `🟢 The ${CHAIN} node's outbound is above the reserve again (${o} ${SHA}).`,
    test: '🧪 Bridge watcher test: from now on you hear about every swap here.', off: 'disabled',
    you: 'you', peer: 'the peer', kw: 'Kilowallet', privCh: 'private channel', privNode: 'private node',
    spStart: (a, who, l, r, cap, fee, our) => ['🔀 Channel resize started', `Channel with ${a}, started by ${who}.`,
      `Change to your balance ${l}, to the peer's ${r} ${OWN}. New capacity: ${cap} ${OWN}.`, `Fee: ${fee} ${OWN} (${our} yours).`],
    spOnChainShort: (n) => `⛓️ Already on chain; it counts after ${n} confirmations.`,
    spOnChain: (a, n) => `⛓️ The resize of the channel with ${a} is on chain; it counts after ${n} confirmations.`,
    spLocked: (a, l, r, nl, nr, cap) => ['✅ Channel resized', `Channel with ${a}: your balance changed ${l}, the peer's ${r} ${OWN}.`,
      `Now: yours ${nl}, the peer's ${nr} ${OWN}; capacity ${cap} ${OWN}.`],
    spEnded: (a, how, why) => ['⚠️ Channel resize did not go through', `Channel with ${a}: ${how}${why ? ` (${why})` : ''}. The channel keeps working at its old size.`],
    spHow: { aborted: 'called off', dead: 'one of its coins was spent elsewhere' }, spPeerSaid: 'the peer says',
    spRejected: (a, why) => `🟠 The resize transaction of the channel with ${a} was rejected by the node: ${why}. Look at it: lncli listchannels`,
    spUnknown: (a) => `🚨 The funding output of the channel with ${a} was spent by a transaction this node doesn't recognise. Its link is down; look at it now.`,
    clWaiting: (a, cap, mine) => `🟠 The channel with ${a} is closing (capacity ${cap}, yours ${mine} ${OWN}); the closing transaction is not confirmed yet.`,
    clForce: (a, cap, mine, h, left) => `🔴 Force close of the channel with ${a} (capacity ${cap} ${OWN}). Your ${mine} ${OWN} come back to your on-chain wallet at block ${h} (${left} blocks from now); nothing to do.`,
    clDone: (a, how, who, mine) => `⚫ Channel with ${a} closed: ${how}${who ? `, started by ${who}` : ''}. ${mine} ${OWN} came back to you.`,
    clHow: { COOPERATIVE_CLOSE: 'cooperative', LOCAL_FORCE_CLOSE: 'force close by this node', REMOTE_FORCE_CLOSE: 'force close by the peer', BREACH_CLOSE: 'BREACH (the peer published an old state)', FUNDING_CANCELED: 'opening canceled', ABANDONED: 'abandoned' },
    clWho: { INITIATOR_LOCAL: 'you', INITIATOR_REMOTE: 'the peer', INITIATOR_BOTH: 'both' },
  },
  es: {
    settled: (o, i, f, sp, r) => ['✅ Cambio hecho en tu bridge', `Pagaste ${o} ${SHA} y te han llegado ${i} ${OWN}.`,
      `Tu comisión: ~${f} ${OWN} (${sp} %).`, `Precio: ${r} ${PRICE}.`],
    usdt: (got, own, sha) => `Conseguiste ${OWN_COIN} a ${got} (mercado ${own}); ${SHA_COIN} estaba a ${sha}.`,
    settledB: (o, i, f, sp, r) => ['✅ Cambio inverso hecho en tu bridge', `Pagaste ${o} ${OWN} y te han llegado ${i} ${SHA}.`,
      `Tu comisión: ~${f} ${SHA} (${sp} %).`, `Precio: ${r} ${PRICE}.`],
    usdtB: (got, own, sha) => `Vendiste ${OWN_COIN} a ${got} (mercado ${own}); ${SHA_COIN} estaba a ${sha}.`,
    failedB: (o, i) => ['↩️ Cambio inverso fallido, devuelto', `No se pudo pagar la factura ${OWN_COIN} de ${o} ${OWN}; los ${i} ${SHA} han vuelto a quien pagó. No pierdes nada.`],
    abortedB: (o, i) => ['↩️ Cambio inverso anulado antes de pagar', `El precio se movió en tu contra (${o} ${OWN}); los ${i} ${SHA} han vuelto a quien pagó. No pierdes nada.`],
    lostB: (o, i) => ['🚨 Swap inverso PERDIDO', `Se pagaron ${o} ${OWN} pero no se pudo cobrar la otra parte (${i} ${SHA}).`, 'Mira `lncli bridge status` cuanto antes.'],
    capB: (pct, t, c) => `${pct === 1 ? '⛔ Tope diario del sentido inverso alcanzado' : '⚠️ 80 % del tope diario del sentido inverso'}: hoy van ${t} de ${c} ${OWN} pagados.`,
    lowB: (o, r) => `🟠 La salida de tu nodo ${OWN_COIN} ha bajado a ${o} ${OWN}, por debajo de la reserva de ${r}. La web deja de cotizar el sentido inverso hasta que se reponga.`,
    okB: (o) => `🟢 La salida de tu nodo ${OWN_COIN} vuelve a estar por encima de la reserva (${o} ${OWN}).`,
    closedB: (code, why) => `⏸️ El sentido inverso (pagar facturas ${OWN_COIN}) no está cotizando (${code}): ${why}.`,
    openB: '▶️ El sentido inverso vuelve a cotizar.',
    failed: (o, i) => ['↩️ Cambio fallido, devuelto', `No se pudo pagar la factura ${CHAIN} de ${o} ${SHA}; los ${i} ${OWN} han vuelto a quien pagó. No pierdes nada.`],
    aborted: (o, i) => ['↩️ Cambio anulado antes de pagar', `El precio se movió en tu contra (${o} ${SHA}); los ${i} ${OWN} han vuelto a quien pagó. No pierdes nada.`],
    lost: (o, i) => ['🚨 Swap PERDIDO', `Se pagaron ${o} ${SHA} pero no se pudo cobrar la otra parte (${i} ${OWN}).`, 'Mira `lncli bridge status` cuanto antes.'],
    cap: (pct, t, c) => `${pct === 1 ? '⛔ Tope diario alcanzado' : '⚠️ 80 % del tope diario'}: hoy van ${t} de ${c} ${SHA} pagados por el bridge.`,
    down: (why) => `🔴 El bridge no puede dar servicio: ${why}.`, up: '🟢 El bridge vuelve a dar servicio.',
    closed: (code, why) => `⏸️ El bridge no está cotizando (${code}): ${why}.${code === 'chain_unmeasured' ? ' Vuelve solo cuando haya visto bastantes bloques de la época de dificultad nueva.' : ''}`,
    open: '▶️ El bridge vuelve a cotizar.',
    ops: (n) => `🛠️ ${n} swap(s) necesitan que mires: lncli bridge status`,
    low: (o, r) => `🟠 La salida del nodo ${CHAIN} ha bajado a ${o} ${SHA}, por debajo de la reserva de ${r}. La web deja de cotizar hasta que se reponga.`,
    ok: (o) => `🟢 La salida del nodo ${CHAIN} vuelve a estar por encima de la reserva (${o} ${SHA}).`,
    test: '🧪 Prueba del vigilante del bridge: a partir de ahora te aviso aquí de cada cambio.', off: 'desactivado',
    you: 'ti', peer: 'el otro nodo', kw: 'Kilowallet', privCh: 'canal privado', privNode: 'nodo privado',
    spStart: (a, who, l, r, cap, fee, our) => ['🔀 Redimensionado de canal empezado', `Canal con ${a}, empezado por ${who}.`,
      `Cambio en tu saldo ${l}, en el del otro ${r} ${OWN}. Capacidad nueva: ${cap} ${OWN}.`, `Comisión: ${fee} ${OWN} (${our} tuyos).`],
    spOnChainShort: (n) => `⛓️ Ya está en cadena; cuenta a las ${n} confirmaciones.`,
    spOnChain: (a, n) => `⛓️ El redimensionado del canal con ${a} ya está en cadena; cuenta a las ${n} confirmaciones.`,
    spLocked: (a, l, r, nl, nr, cap) => ['✅ Canal redimensionado', `Canal con ${a}: tu saldo cambia ${l}, el del otro ${r} ${OWN}.`,
      `Ahora: tu saldo ${nl}, el del otro ${nr} ${OWN}; capacidad ${cap} ${OWN}.`],
    spEnded: (a, how, why) => ['⚠️ El redimensionado del canal no ha salido', `Canal con ${a}: ${how}${why ? ` (${why})` : ''}. El canal sigue funcionando con su tamaño de antes.`],
    spHow: { aborted: 'se ha cancelado', dead: 'una de sus monedas se gastó en otra transacción' }, spPeerSaid: 'el otro nodo dice',
    spRejected: (a, why) => `🟠 El nodo ha rechazado la transacción del redimensionado del canal con ${a}: ${why}. Míralo: lncli listchannels`,
    spUnknown: (a) => `🚨 La salida de financiación del canal con ${a} se ha gastado con una transacción que el nodo no reconoce. Su enlace está caído: míralo ya.`,
    clWaiting: (a, cap, mine) => `🟠 Se está cerrando el canal con ${a} (capacidad ${cap}, tuyos ${mine} ${OWN}); la transacción de cierre aún no confirma.`,
    clForce: (a, cap, mine, h, left) => `🔴 Cierre forzoso del canal con ${a} (capacidad ${cap} ${OWN}). Tus ${mine} ${OWN} vuelven a tu monedero on-chain en el bloque ${h} (faltan ${left} bloques); no hay que hacer nada.`,
    clDone: (a, how, who, mine) => `⚫ Canal con ${a} cerrado: ${how}${who ? `, lo inició ${who}` : ''}. Te han vuelto ${mine} ${OWN}.`,
    clHow: { COOPERATIVE_CLOSE: 'cooperativo', LOCAL_FORCE_CLOSE: 'forzoso por tu nodo', REMOTE_FORCE_CLOSE: 'forzoso por el otro', BREACH_CLOSE: 'TRAMPA (el otro publicó un estado viejo)', FUNDING_CANCELED: 'apertura cancelada', ABANDONED: 'abandonado' },
    clWho: { INITIATOR_LOCAL: 'tú', INITIATOR_REMOTE: 'el otro', INITIATOR_BOTH: 'los dos' },
  },
}[LANG];
const EVERY_MS = 20_000;
const SPLICES = env.WATCH_SPLICES !== '0';
// Names for peers that announce none (private phones): {pubkey: "name"}, kept by the operator.
const PEER_NAMES = env.PEER_NAMES_FILE || path.join(env.HOME, '.config/bridge-watch/peer-names.json');
// Kilowallet nodes this node knows: those that ever bought inbound from kilo-lsp (its state and backups).
const LSP_DIR = env.KILO_LSP_DIR || path.join(env.HOME, '.config/kilo-lsp');
function peerNames() { try { return JSON.parse(fs.readFileSync(PEER_NAMES, 'utf8')); } catch { return {}; } }
let kwCache = { at: 0, set: new Set() };
function kilowallets() {
  if (Date.now() - kwCache.at < 600_000) return kwCache.set;
  const set = new Set();
  try {
    for (const f of fs.readdirSync(LSP_DIR).filter(f => f.startsWith('state.json'))) {
      const m = fs.readFileSync(path.join(LSP_DIR, f), 'utf8').match(/"pubkey":\s*"(0[23][0-9a-f]{64})"/g) || [];
      for (const x of m) set.add(x.slice(-67, -1));
    }
  } catch {}
  kwCache = { at: Date.now(), set };
  return set;
}
const SPLICE_EVERY = 3; // ticks: once a minute
// What the web page needs to enforce the caps, without access to the node.
const LIMITS = env.LIMITS_FILE || '/srv/bridge-limits/limits.json';
// Market prices for the page (it has no internet of its own), next to the limits.
const PRICES = env.PRICES_FILE || path.join(path.dirname(LIMITS), 'prices.json');

if (!TOKEN || !CHAT) { console.error('TELEGRAM_TOKEN and TELEGRAM_CHAT are required'); process.exit(1); }

function sh(args) {
  return new Promise((ok, ko) => execFile('docker', args, { maxBuffer: 64 << 20, timeout: 30_000 },
    (e, out, err) => e ? ko(new Error((err || e.message).trim())) : ok(out)));
}
const lncliExec = (...a) => sh(['exec', CONTAINER, 'lncli', '--network', NETWORK, ...a]).then(JSON.parse);

// Over REST with a read-only macaroon, when configured: the three things this reads.
const REST = env.LND_REST ? new URL(env.LND_REST) : null;
const restAgent = REST && new https.Agent({ ca: fs.readFileSync(env.LND_TLS_CERT), keepAlive: true });
const restMac = REST && fs.readFileSync(env.LND_MACAROON).toString('hex');
function rest(p) {
  return new Promise((ok, ko) => {
    const req = https.request({ host: REST.hostname, port: REST.port, path: p, agent: restAgent, timeout: 30_000,
      headers: { 'Grpc-Metadata-macaroon': restMac } }, res => {
      let buf = '';
      res.on('data', c => { buf += c; if (buf.length > 64 << 20) req.destroy(new Error('answer too big')); });
      res.on('end', () => {
        let j;
        try { j = JSON.parse(buf); } catch { return ko(new Error(`lnd ${res.statusCode}: unreadable answer`)); }
        if (res.statusCode >= 400) return ko(new Error(j.message || `lnd ${res.statusCode}`));
        ok(j);
      });
    });
    req.on('timeout', () => req.destroy(new Error('lnd did not answer')));
    req.on('error', ko);
    req.end();
  });
}
const PATHS = { 'bridge status': '/v2/bridge/status', 'bridge info': '/v2/bridge/info', listchannels: '/v1/channels?peer_alias_lookup=true',
  pendingchannels: '/v1/channels/pending', closedchannels: '/v1/channels/closed' };
const lncli = (...a) => REST ? rest(PATHS[a.join(' ')]) : lncliExec(...a);

async function tell(text, replyMarkup) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: CHAT, text, disable_web_page_preview: true, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) }),
  });
  if (!r.ok) throw new Error(`telegram ${r.status} ${await r.text()}`);
}

const sats = msat => Math.round(Number(msat) / 1000).toLocaleString(LANG === 'es' ? 'es-ES' : 'en-US', { useGrouping: 'always' });
const dayOf = d => new Date(d).toLocaleDateString('sv-SE', { timeZone: TZ });

function load() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return null; }
}
function save(s) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(STATE + '.tmp', JSON.stringify(s), { mode: 0o600 });
  fs.renameSync(STATE + '.tmp', STATE);
}

// Every line is "<checksum> {record}"; the newest record of a swap wins. The
// same invoice quoted twice shares a hash, so a swap is its hash plus when it
// was created.
async function swaps() {
  const text = await sh(['exec', CONTAINER, 'cat', JOURNAL]);
  const last = new Map();
  for (const line of text.split('\n')) {
    const i = line.indexOf('{');
    if (i < 0) continue;
    let r;
    try { r = JSON.parse(line.slice(i)); } catch { continue; }
    if (!r.hash || !r.state) continue;
    const key = `${r.hash}@${r.created || ''}`;
    last.set(key, { ...(last.get(key) || {}), ...r });
  }
  return last;
}

// NonKYC renamed BTCB2 to XBT on 1 Dec 2026 (same market); the old symbol stays as a last
// resort in case they revert (meanwhile it answers {} or 400).
const nonkycSymbols = (sym) => [...new Set([sym, sym.replace(/^XBT([_/])/, 'BTCB2$1')])];

async function lastUsdt(ticker) {
  for (const t of nonkycSymbols(ticker)) {
    try {
      const r = await fetch(`https://api.nonkyc.io/api/v2/ticker/${t}`, { signal: AbortSignal.timeout(10_000) });
      const p = Number((await r.json()).last_price);
      if (p > 0) return p;
    } catch (e) { /* next symbol */ }
  }
  throw new Error(`no price for ${ticker}`);
}

// The SHA-256 coin's price from the big markets (the median of three), since NonKYC's BTC_USDT
// book is thin and can sit a few hundred USDT off; NonKYC only if none of them answers.
async function majorBtcUsdt() {
  const get = async (url, pick) => {
    const r = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    const p = Number(pick(await r.json()));
    if (!(p > 0)) throw new Error('no price');
    return p;
  };
  const got = (await Promise.allSettled([
    get('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT', j => j.price),
    get('https://api.kraken.com/0/public/Ticker?pair=XBTUSDT', j => Object.values(j.result)[0].c[0]),
    get('https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT', j => j.data[0].last),
  ])).filter(x => x.status === 'fulfilled').map(x => x.value).sort((a, b) => a - b);
  if (!got.length) return lastUsdt(USDT_SHA);
  return got.length % 2 ? got[(got.length - 1) / 2] : (got[got.length / 2 - 1] + got[got.length / 2]) / 2;
}

const usdt = v => v.toLocaleString(LANG === 'es' ? 'es-ES' : 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' USDT';

// The USDT prices of both coins when the swap is told, and what one coin cost the payer here:
// the SHA-256 side paid out, valued at its price, over the coins received.
// The reverse direction (toBLAKE2b) sells this chain's coin: the SHA-256 side received, at its
// price, over the coins paid out.
async function usdtLine(r) {
  if (!USDT_OWN || r.state !== 'settled') return null;
  try {
    const [own, sha] = await Promise.all([lastUsdt(USDT_OWN), USDT_SHA === 'BTC_USDT' ? majorBtcUsdt() : lastUsdt(USDT_SHA)]);
    if (dirOf(r) === 'toBLAKE2b') return M.usdtB(usdt(Number(r.incoming_msat) * sha / Number(r.outgoing_msat)), usdt(own), usdt(sha));
    const got = Number(r.outgoing_msat) * sha / Number(r.incoming_msat);
    return M.usdt(usdt(got), usdt(own), usdt(sha));
  } catch { return null; }
}

// The journal does not say which way a swap went; the invoice paid out does: one with
// option_blake2b was paid on this chain.
// Decoding recovers the signer, so each invoice is decoded once.
const dirs = new Map();
function dirOf(r) {
  const inv = r.invoice || '';
  if (!dirs.has(inv)) {
    let d = 'toSHA256';
    try { if (decode(inv).blake2b) d = 'toBLAKE2b'; } catch {}
    dirs.set(inv, d);
  }
  return dirs.get(inv);
}

function swapText(r) {
  const out = Number(r.outgoing_msat), inc = Number(r.incoming_msat), rate = Number(r.rate);
  const rev = dirOf(r) === 'toBLAKE2b';
  // The rate is what the swap pays out per coin paid in (BLAKE2b per SHA-256 for the reverse
  // direction); the fee is in what came in. The price is told as SHA-256 per BLAKE2b either way.
  const fee = rate > 0 ? inc - out / rate : 0;
  const price = rev && rate > 0 ? 1 / rate : rate;
  const lines = [];
  const B = rev ? 'B' : '';
  switch (r.state) {
    case 'settled':
      lines.push(...M['settled' + B](sats(out), sats(inc), sats(fee), (Number(r.spread) * 100).toFixed(2), price.toFixed(8)));
      break;
    case 'failed': lines.push(...M['failed' + B](sats(out), sats(inc))); break;
    case 'aborted': lines.push(...M['aborted' + B](sats(out), sats(inc))); break;
    case 'lost': lines.push(...M['lost' + B](sats(out), sats(inc))); break;
    default:
      return null;
  }
  lines.push(`Hash: ${r.hash.slice(0, 16)}…`);
  return lines.join('\n');
}

async function tick(st) {
  // Swaps.
  const all = await swaps();
  const first = !st.seen;
  st.seen ||= {};
  const today = dayOf(Date.now());
  let todayMsat = 0, todayOwnMsat = 0;
  // Swaps the bridge has been paid for and not finished: they count against the cap and the
  // reserve for as long as they take (the web only holds a quote until it can be paid).
  // Each direction on its own, in the units of the chain it pays on.
  const pending = {}, pendingOwn = {};
  for (const [key, r] of all) {
    const rev = dirOf(r) === 'toBLAKE2b';
    if (r.state === 'settled' && dayOf(r.updated || r.created) === today) {
      if (rev) todayOwnMsat += Number(r.outgoing_msat); else todayMsat += Number(r.outgoing_msat);
    }
    if (['funded', 'paying', 'paid', 'failing'].includes(r.state)) {
      const p = rev ? pendingOwn : pending;
      p[r.hash] = Math.max(p[r.hash] || 0, Number(r.outgoing_msat) || 0);
    }
    const done = ['settled', 'failed', 'aborted', 'lost', 'expired'].includes(r.state);
    if (!done || st.seen[key]) continue;
    // A swap that was never funded only expired: nothing to say.
    let text = first ? null : swapText(r);
    if (text) {
      const u = await usdtLine(r);
      if (u) text = text.replace(/\nHash:/, `\n${u}\nHash:`);
      const h = r.state === 'settled' ? await hedgeOf(r) : null;
      if (h) text = text.replace(/\nHash:/, `\n${h.line}\nHash:`);
      await tell(text, h && h.buttons);
    }
    st.seen[key] = r.state;
  }

  // The day's volume.
  st.dayAlert ||= {};
  for (const pct of [1, 0.8]) {
    const k = `${today}:${pct}`;
    if (todayMsat >= DAILY_CAP_MSAT * pct && !st.dayAlert[k]) {
      await tell(M.cap(pct, sats(todayMsat), sats(DAILY_CAP_MSAT)));
      st.dayAlert[k] = true;
      break;
    }
  }
  for (const pct of [1, 0.8]) {
    const k = `${today}:B:${pct}`;
    if (DAILY_CAP_OWN_MSAT > 0 && todayOwnMsat >= DAILY_CAP_OWN_MSAT * pct && !st.dayAlert[k]) {
      await tell(M.capB(pct, sats(todayOwnMsat), sats(DAILY_CAP_OWN_MSAT)));
      st.dayAlert[k] = true;
      break;
    }
  }

  // The bridge itself.
  let s;
  try { s = await lncli('bridge', 'status'); } catch (e) { s = { enabled: false, error: e.message }; }
  const node = s.sha256_node || {};
  const healthy = s.enabled && node.state === 'ready' && node.synced_to_chain;
  st.bad = healthy ? 0 : (st.bad || 0) + 1;
  if (st.bad === 3 && !st.downTold) {
    await tell(M.down(s.error || node.detail || node.state || M.off));
    st.downTold = true;
  } else if (healthy && st.downTold) {
    await tell(M.up);
    st.downTold = false;
  }

  // Whether it quotes: the node can be ready while the bridge refuses every quote (17 Oct 2026:
  // ~17 h closed with chain_unmeasured after a difficulty epoch began). Only while healthy, so a
  // node that is down is told once, as down.
  if (healthy) {
    let dirs = [];
    try { dirs = (await lncli('bridge', 'info')).directions || []; } catch {}
    // The reverse direction only once it is offered on the web (it has a cap).
    for (const [name, B] of [['toSHA256', ''], ['toBLAKE2b', 'B']]) {
      const dir = dirs.find(d => d.name === name);
      if (!dir || (B && !DAILY_CAP_OWN_MSAT)) continue;
      const c = 'closed' + B, told = 'closedTold' + B;
      st[c] = dir.open ? 0 : (st[c] || 0) + 1;
      if (st[c] === 3 && !st[told]) {
        await tell(M['closed' + B](dir.refusal_code || '?', dir.refusal || '?'));
        st[told] = true;
      } else if (dir.open && st[told]) {
        await tell(M['open' + B]);
        st[told] = false;
      }
    }
  }

  // This node's own outbound, for the reverse direction: what its active channels can send,
  // less what each keeps as its reserve. Unread (null) closes that direction on the web.
  let ownOutMsat = null;
  if (DAILY_CAP_OWN_MSAT > 0) {
    try {
      const { channels } = await lncli('listchannels');
      ownOutMsat = channels.filter(ch => ch.active)
        .reduce((a, ch) => a + Math.max(0, Number(ch.local_balance) - Number(ch.local_constraints?.chan_reserve_sat ?? ch.local_chan_reserve_sat ?? 0)) * 1000, 0);
    } catch (e) { console.error(new Date().toISOString(), 'own outbound:', e.message); }
  }

  const ops = (s.needs_operator || []).map(x => typeof x === 'string' ? x : (x.hash || JSON.stringify(x)));
  const opsKey = ops.join(',');
  if (opsKey && opsKey !== st.opsKey) {
    await tell(`${M.ops(ops.length)}\n${ops.map(h => String(h).slice(0, 16) + '…').join('\n')}`);
  }
  st.opsKey = opsKey;

  const limits = {
    updated: Date.now(), day: today, today_msat: todayMsat, daily_cap_msat: DAILY_CAP_MSAT,
    healthy: !!healthy, outbound_msat: node.outbound_msat === undefined ? null : Number(node.outbound_msat),
    reserve_msat: RESERVE_MSAT, pending,
    to_blake2b: DAILY_CAP_OWN_MSAT > 0 ? {
      today_msat: todayOwnMsat, daily_cap_msat: DAILY_CAP_OWN_MSAT, outbound_msat: ownOutMsat,
      reserve_msat: RESERVE_OWN_MSAT, pending: pendingOwn,
    } : null,
  };
  fs.writeFileSync(LIMITS + '.tmp', JSON.stringify(limits), { mode: 0o644 });
  fs.chmodSync(LIMITS + '.tmp', 0o644); // the web runs as another user
  fs.renameSync(LIMITS + '.tmp', LIMITS);

  // Only when the balances were really read: when the SHA-256 node stalls, the bridge still says
  // "ready" but reports them as zero, with "cannot be read" in its detail (16 Oct 2026: a
  // two-minute timeout of that node raised a false "outbound 0"). The web still stops quoting
  // meanwhile: the limits file keeps the zero.
  const balancesRead = !/cannot be read/i.test(node.detail || '');
  if (healthy && balancesRead && node.outbound_msat !== undefined) {
    const outMsat = Number(node.outbound_msat);
    if (outMsat < RESERVE_MSAT && !st.lowTold) {
      await tell(M.low(sats(outMsat), sats(RESERVE_MSAT)));
      st.lowTold = true;
    } else if (outMsat >= RESERVE_MSAT * 1.05 && st.lowTold) {
      await tell(M.ok(sats(outMsat)));
      st.lowTold = false;
    }
  }
  if (ownOutMsat !== null) {
    if (ownOutMsat < RESERVE_OWN_MSAT && !st.lowToldB) {
      await tell(M.lowB(sats(ownOutMsat), sats(RESERVE_OWN_MSAT)));
      st.lowToldB = true;
    } else if (ownOutMsat >= RESERVE_OWN_MSAT * 1.05 && st.lowToldB) {
      await tell(M.okB(sats(ownOutMsat)));
      st.lowToldB = false;
    }
  }
}

// The simulated hedge of a settled swap (hedge.js): one line for the message, logged, never fatal.
const unitOf = dir => dir === 'toBLAKE2b' ? SHA : OWN; // the coin the bridge was paid in
async function hedgeOf(r, { log = true } = {}) {
  if (!hedge.ON) return null;
  const dir = dirOf(r);
  try {
    const s = await hedge.simulate(r, dir);
    if (log) hedge.append(hedge.LOG, s);
    return { sim: s, line: hedge.line(s, LANG, unitOf(dir)), buttons: hedge.buttons(s, LANG) };
  } catch (e) {
    console.error(new Date().toISOString(), 'hedge:', e.message);
    if (log) hedge.append(hedge.LOG, { ts: Date.now(), hash: String(r.hash).slice(0, 16), dir, error: e.message });
    return { line: hedge.failLine(LANG), buttons: null };
  }
}
// The exchange's book every 15 minutes, and the day's summary at the hour.
let bookAt = 0;
async function hedgeBook(force) {
  if (!hedge.ON || (!force && Date.now() - bookAt < 15 * 60_000)) return null;
  bookAt = Date.now();
  const snap = await hedge.snapshotBook();
  hedge.append(hedge.BOOK_LOG, snap);
  return snap;
}
async function hedgeSummary(st) {
  if (!hedge.ON) return;
  const day = hedge.summaryDue(st);
  if (!day) return;
  await tell(hedge.summary(day, hedge.readLog(), LANG, { toSHA256: OWN, toBLAKE2b: SHA }));
  st.hedgeDay = day;
}

// Channel resizes (splices) of this node: started, on chain, locked, or not.
// A channel is known by the outpoint it was opened with, which a resize keeps.
const signed = n => (n > 0 ? '+' : '') + Number(n).toLocaleString(LANG === 'es' ? 'es-ES' : 'en-US', { useGrouping: 'always' });
const plain = n => Number(n).toLocaleString(LANG === 'es' ? 'es-ES' : 'en-US', { useGrouping: 'always' });
async function splices(st) {
  const { channels } = await lncli('listchannels');
  const first = !st.splices;
  st.splices ||= {};
  for (const c of channels) {
    const key = c.original_channel_point || c.channel_point;
    const k = st.splices[key] ||= {};
    // The peer's name, then the start of its key; names that are only the key, or lnd's lookup error, are not names.
    const alias = (c.peer_alias || '').trim();
    const named = alias && !/^unable to lookup/.test(alias) && !c.remote_pubkey.startsWith(alias.toLowerCase());
    const pk16 = c.remote_pubkey.slice(0, 16);
    const nick = (peerNames()[c.remote_pubkey] || '').trim().slice(0, 40);
    const isKw = kilowallets().has(c.remote_pubkey);
    let who = named ? `${alias.slice(0, 40)} (${pk16})`
      : nick ? `${nick}${isKw ? ` · ${M.kw}` : ''} (${pk16})`
      : isKw ? `${M.kw} ${pk16}` : c.private ? `${M.privNode} ${pk16}` : pk16;
    if (c.private) who += `, ${M.privCh}`;
    const p = c.pending_splice;
    if (p && p.state) {
      const id = p.txid || p.new_channel_point || p.state;
      if (!first && !k.started) {
        const lines = M.spStart(who, p.initiator === 'INITIATOR_LOCAL' ? M.you : M.peer, signed(p.local_delta_sat),
          signed(p.remote_delta_sat), plain(p.new_capacity_sat), plain(p.fee_sat), plain(p.our_fee_sat));
        // Already on chain when first seen: one message, not two.
        if (p.txid && ['broadcast', 'confirmed'].includes(p.state)) {
          lines.push(M.spOnChainShort(p.lock_depth || 6), `Tx: ${p.txid}`);
          k.onChain = p.txid;
        }
        await tell(lines.join('\n'));
      }
      k.started = true;
      if (p.txid && ['broadcast', 'confirmed'].includes(p.state) && k.onChain !== p.txid) {
        if (!first) await tell(M.spOnChain(who, p.lock_depth || 6) + `\nTx: ${p.txid}`);
        k.onChain = p.txid;
      }
      if (p.relay_status === 'rejected' && k.rejected !== id) {
        if (!first) await tell(M.spRejected(who, p.relay_reason || '?'));
        k.rejected = id;
      }
    } else {
      k.started = false;
    }
    const last = c.last_splice;
    if (last && last.time && String(last.time) !== k.lastTime) {
      if (!first) {
        if (last.outcome === 'locked') {
          await tell([...M.spLocked(who, signed(last.local_delta_sat), signed(last.remote_delta_sat), plain(c.local_balance), plain(c.remote_balance), plain(c.capacity)), last.txid ? `Tx: ${last.txid}` : ''].filter(Boolean).join('\n'));
        } else {
          // The reason can come from the peer: cut, so a long one cannot break the message.
          const reason = String(last.reason || '').slice(0, 300);
          const why = reason ? (last.reason_from_peer ? `${M.spPeerSaid}: «${reason}»` : reason) : '';
          await tell(M.spEnded(who, M.spHow[last.outcome] || last.outcome, why).join('\n'));
        }
      }
      k.lastTime = String(last.time);
    }
    const unknown = c.splice_status === 'funding_spent_unknown';
    if (unknown && !k.unknownTold && !first) await tell(M.spUnknown(who));
    k.unknownTold = unknown;
  }
}

// Channel closes of this node (17 Dec 2026: a force close went by without a word): closing,
// force-closed (when the coins come back), and closed. The first run only learns what is there.
async function peerName(pub) {
  const nick = (peerNames()[pub] || '').trim().slice(0, 40);
  if (nick) return `${nick} (${pub.slice(0, 16)})`;
  try {
    const n = await (REST ? rest(`/v1/graph/node/${pub}?include_channels=false`) : lncliExec('getnodeinfo', '--pub_key', pub));
    const a = ((n.node || {}).alias || '').trim().slice(0, 40);
    if (a && !pub.startsWith(a.toLowerCase())) return `${a} (${pub.slice(0, 16)})`;
  } catch { /* the key alone */ }
  return pub.slice(0, 16);
}
async function closes(st) {
  // learn into a copy and keep it only when the whole pass went through: a failed first pass must
  // not leave an empty list behind (that told every old close as new, 17 Dec 2026)
  const first = !st.closes;
  const k = first ? {} : st.closes;
  const p = await lncli('pendingchannels');
  for (const w of p.waiting_close_channels || []) {
    const c = w.channel || {}, key = 'w:' + c.channel_point;
    if (!k[key] && !first) await tell(M.clWaiting(await peerName(c.remote_node_pub), plain(c.capacity), plain(c.local_balance)));
    k[key] = Date.now();
  }
  for (const f of p.pending_force_closing_channels || []) {
    const c = f.channel || {}, key = 'f:' + c.channel_point;
    if (!k[key] && !first) {
      const h = Number(f.maturity_height) || 0;
      await tell(M.clForce(await peerName(c.remote_node_pub), plain(c.capacity), plain(f.limbo_balance || c.local_balance), h ? plain(h) : '?', f.blocks_til_maturity != null ? plain(Math.max(0, Number(f.blocks_til_maturity))) : '?')
        + (f.closing_txid ? `\nTx: ${f.closing_txid}` : ''));
    }
    k[key] = Date.now();
  }
  for (const c of (await lncli('closedchannels')).channels || []) {
    const key = 'c:' + c.channel_point;
    if (!k[key] && !first) {
      await tell(M.clDone(await peerName(c.remote_pubkey), M.clHow[c.close_type] || c.close_type, M.clWho[c.close_initiator] || '', plain(c.settled_balance || 0))
        + (c.closing_tx_hash ? `\nTx: ${c.closing_tx_hash}` : ''));
    }
    k[key] = Date.now();
  }
  if (first) st.closes = k;
}

// The two coins' USDT prices, as the markets have them (no fee), for the page to show.
async function prices() {
  if (!USDT_OWN) return;
  const [own, sha] = await Promise.all([lastUsdt(USDT_OWN), USDT_SHA === 'BTC_USDT' ? majorBtcUsdt() : lastUsdt(USDT_SHA)]);
  const p = { updated: Date.now(), own_usdt: own, sha_usdt: sha };
  fs.writeFileSync(PRICES + '.tmp', JSON.stringify(p), { mode: 0o644 });
  fs.chmodSync(PRICES + '.tmp', 0o644);
  fs.renameSync(PRICES + '.tmp', PRICES);
}

// The page's price chart: NonKYC's hourly candles of the market the bridge prices from (its
// coin in the other chain's coin), last 48 hours, next to prices.json. Every 5 minutes.
const CHART = env.CHART_FILE || path.join(path.dirname(LIMITS), 'chart.json');
const CHART_MARKET = env.CHART_MARKET || 'XBT_BTC';
let chartAt = 0;
async function chart() {
  if (!CHART_MARKET || Date.now() - chartAt < 5 * 60_000) return;
  const to = Math.floor(Date.now() / 1000);
  let bars = [], err = 'candles: no data';
  for (const m of nonkycSymbols(CHART_MARKET)) {
    const url = `https://api.nonkyc.io/api/v2/market/candles?symbol=${encodeURIComponent(m)}&resolution=60&from=${to - 48 * 3600}&to=${to}`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) { err = `candles HTTP ${r.status}`; continue; }
      const j = await r.json();
      bars = (j.bars || []).filter(b => Number.isFinite(b.time) && b.close > 0)
        .map(b => [b.time, +b.open, +b.high, +b.low, +b.close, +b.volume || 0]).slice(-48);
    } catch (e) { err = e.message; }
    if (bars.length >= 2) break;
  }
  if (bars.length < 2) throw new Error(err);
  const c = { updated: Date.now(), market: CHART_MARKET, source: 'NonKYC', bars };
  fs.writeFileSync(CHART + '.tmp', JSON.stringify(c), { mode: 0o644 });
  fs.chmodSync(CHART + '.tmp', 0o644);
  fs.renameSync(CHART + '.tmp', CHART);
  chartAt = Date.now();
}

(async () => {
  const st = load() || {};
  if (process.argv[2] === '--test') { await tell(M.test); return; }
  // Local checks, nothing told: a book snapshot (logged), and the hedge of the last settled swap.
  if (process.argv[2] === '--hedge-book') { console.log(JSON.stringify(await hedgeBook(true))); return; }
  if (process.argv[2] === '--hedge-last') {
    const done = [...(await swaps()).values()].filter(r => r.state === 'settled')
      .sort((a, b) => String(a.updated || a.created).localeCompare(String(b.updated || b.created)));
    const r = done[done.length - 1];
    if (!r) { console.log('no settled swap'); return; }
    const h = await hedgeOf(r, { log: false });
    console.log(h.line); console.log(JSON.stringify(h.sim, null, 1));
    return;
  }
  let n = 0;
  for (;;) {
    try { await tick(st); save(st); } catch (e) { console.error(new Date().toISOString(), e.message); }
    const once = n++ % SPLICE_EVERY === 0; // once a minute
    if (once) {
      try { await prices(); } catch (e) { console.error(new Date().toISOString(), 'prices:', e.message); }
      try { await chart(); } catch (e) { console.error(new Date().toISOString(), 'chart:', e.message); }
      try { await hedgeBook(); } catch (e) { console.error(new Date().toISOString(), 'hedge book:', e.message); }
      try { await hedgeSummary(st); save(st); } catch (e) { console.error(new Date().toISOString(), 'hedge summary:', e.message); }
    }
    if (SPLICES && once) {
      try { await splices(st); save(st); } catch (e) { console.error(new Date().toISOString(), 'splices:', e.message); }
    }
    if (once) {
      try { await closes(st); save(st); } catch (e) { console.error(new Date().toISOString(), 'closes:', e.message); }
    }
    await new Promise(r => setTimeout(r, EVERY_MS));
  }
})();
