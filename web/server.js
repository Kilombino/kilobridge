// Kilobridge web: a page where anyone pastes (or scans) a Lightning invoice of
// either chain and pays it with the other chain's coins through a Lightning
// Fork bridge. The invoice says which way: one with option_blake2b (feature bit
// 512/513) is a BLAKE2b-chain invoice, paid with SHA-256 coins (toBLAKE2b);
// any other mainnet invoice is a SHA-256 one, paid with BLAKE2b coins (toSHA256).
//
// The server holds one participant code of the bridge (info, quote and the
// state of its own swaps; nothing else) and never touches funds: the payer pays
// a hold invoice with the same payment hash, which the bridge can only collect
// by paying the invoice. On top of the bridge's own limits it enforces, per
// direction, the daily cap and a reserve of outbound from what the watcher publishes, a
// per-visitor rate limit, and a guard against re-quoting an invoice while an
// earlier hold invoice's expiry timer could still cancel the new one
// (paulscode/lightning-fork-bridge#2). It talks to lnd only after checking its
// certificate against the code, offers a hold invoice only if the bridge's
// node on the payer's chain signed it, and hands the preimage only to whoever got the quote.
'use strict';
const http = require('http');
const https = require('https');
const tls = require('tls');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { decode } = require('./bolt11');
const lnurl = require('./lnurl');
const lspRelay = require('./lsp-relay');

const PORT = Number(process.env.PORT || 3250);         // Cloudflare's tunnel
const TOR_PORT = Number(process.env.TOR_PORT || 3251); // the onion: headers are not trusted
// The participant code, as `lncli bridge code` prints it (lfbridge:…) or decoded to JSON.
// The bridge limits unpaid quotes per code, so the onion (where Kilowallet asks) can have a
// code of its own (BRIDGE_CODE_FILE_TOR): someone filling one side's limits does not close
// the other.
function readCode(file) {
  const raw = fs.readFileSync(file, 'utf8').trim();
  const m = /lfbridge:([A-Za-z0-9_-]+)/.exec(raw);
  const c = JSON.parse(m ? Buffer.from(m[1], 'base64url').toString('utf8') : raw);
  // The web reaches the bridge's REST port directly (not over Tor), so the code must pin its certificate.
  if (c.v !== 1 || !c.url || !c.macaroon || !c.cert) {
    throw new Error('need a version 1 bridge code with url, macaroon and cert (make it with --url https://127.0.0.1:<rest port> --cert <sha256>)');
  }
  return c;
}
const CODE = readCode(process.env.BRIDGE_CODE_FILE);
const CODE_TOR = process.env.BRIDGE_CODE_FILE_TOR ? readCode(process.env.BRIDGE_CODE_FILE_TOR) : CODE;
if (CODE_TOR.url !== CODE.url || CODE_TOR.cert !== CODE.cert || (CODE_TOR.node || '') !== (CODE.node || '')) {
  throw new Error('both bridge codes must be for the same bridge (url, cert and node)');
}
const codeFor = who => (who === 'tor' ? CODE_TOR : CODE);
const LIMITS = process.env.LIMITS_FILE || '/srv/bridge-limits/limits.json';
// Market prices the watcher publishes next to the limits (this server has no internet).
const PRICES = process.env.PRICES_FILE || path.join(path.dirname(LIMITS), 'prices.json');
const CHART = process.env.CHART_FILE || path.join(path.dirname(LIMITS), 'chart.json');
const STATE_DIR = process.env.STATE_DIRECTORY || path.join(__dirname, 'state');
const REQUOTES = path.join(STATE_DIR, 'requotes.json');
const LIVE = path.join(STATE_DIR, 'live.json');
const NODE = String(CODE.node || '').toLowerCase(); // the bridge's node: hold invoices must be signed by it
// Its SHA-256 node, which issues the hold invoices of toBLAKE2b. Without it that direction is
// not offered: a hold invoice whose signer cannot be checked is never shown.
const SHA_NODE = String(process.env.SHA_NODE || '').toLowerCase();
if (SHA_NODE && !/^0[23][0-9a-f]{64}$/.test(SHA_NODE)) throw new Error('SHA_NODE must be a node public key');
const DIRS = ['toSHA256', 'toBLAKE2b'];
const PUBLIC = path.join(__dirname, 'public');

// What the page calls things: the operator and the two sides. The defaults are neutral.
const LABELS = {
  op: process.env.OPERATOR || 'the operator',
  chain: process.env.SHA_CHAIN || 'SHA-256',          // the chain the bridge pays on
  sha: process.env.SHA_UNIT || 'sats SHA-256',        // its units
  own: process.env.OWN_UNIT || 'sats',                // the units the bridge is paid in
  coin: process.env.OWN_COIN || 'BTC',                // the coin the bridge is paid in
  price: process.env.PRICE_UNIT || 'SHA-256 per coin',
  shaCoin: process.env.SHA_COIN || 'SHA-256 coin',   // the coin of the chain the bridge pays on
};

const HOLD_EXPIRY_S = 600;     // what the bridge gives its hold invoices
const GUARD_S = 150;           // a quote lives 120 s; keep the old timer clear of it
const LIMITS_MAX_AGE = 120_000;

// --- the bridge, through the participant code -------------------------------

const url = new URL(CODE.url);
const pin = CODE.cert.replace(/:/g, '').toLowerCase();
// lnd's certificate is self-signed, so Node's own verification always fails and, with
// rejectUnauthorized off, a checkServerIdentity callback would never run. The pin is checked
// here instead, once the handshake is done and before http gets the socket: nothing of the
// request (the macaroon header) is written to a server that does not match.
class PinnedAgent extends https.Agent {
  createConnection(options, done) {
    const sock = tls.connect({ host: options.host, port: options.port, servername: undefined, rejectUnauthorized: false });
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      sock.removeListener('error', finish);
      if (err) { sock.destroy(); done(err); } else done(null, sock);
    };
    sock.once('secureConnect', () => {
      const cert = sock.getPeerCertificate(false);
      const fp = cert && cert.raw ? crypto.createHash('sha256').update(cert.raw).digest('hex') : '';
      finish(fp === pin ? null : new Error('unavailable: bridge certificate does not match the code'));
    });
    sock.once('error', finish);
  }
}
const agent = new PinnedAgent({ keepAlive: true });

function bridge(method, p, body, code = CODE) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({
      host: url.hostname, port: url.port, path: p, method, agent, timeout: 20_000,
      headers: { 'Grpc-Metadata-macaroon': code.macaroon, ...(data ? { 'content-type': 'application/json' } : {}) },
    }, res => {
      let buf = '';
      res.on('data', c => { buf += c; if (buf.length > 1 << 20) req.destroy(); });
      res.on('end', () => {
        let j;
        try { j = JSON.parse(buf); } catch { return reject(new Error('unavailable: unreadable answer')); }
        if (res.statusCode >= 400 || j.code) return reject(new Error(j.message || 'unavailable: error'));
        resolve(j);
      });
    });
    req.on('timeout', () => req.destroy(new Error('unavailable: the bridge did not answer')));
    req.on('error', e => reject(e.message.includes(':') && /^[a-z_]+:/.test(e.message) ? e : new Error('unavailable: ' + e.message)));
    if (data) req.write(data);
    req.end();
  });
}

// --- a route to the payee, before quoting (toBLAKE2b) -----------------------
// 18 Dec 2026: a toBLAKE2b swap whose payee cannot receive the amount (its channels are smaller)
// was paid by the user and then refunded. With ROUTE_MACAROON_FILE (a macaroon for only
// /lnrpc.Lightning/QueryRoutes and GetChanInfo on the bridge's node, same REST address and pinned certificate),
// the graph is asked first: only lnd's own "unable to find a path" refuses; any other error or
// a slow answer lets the quote go on as before. Graph only (no mission control, no probe), so
// it takes milliseconds. A route hint over a private channel counts as a way in.
const ROUTE_MAC = (() => {
  try { return process.env.ROUTE_MACAROON_FILE ? fs.readFileSync(process.env.ROUTE_MACAROON_FILE, 'utf8').trim() : ''; } catch { return ''; }
})();
// GET on the bridge's REST with the route macaroon: [status, body], or null on no answer.
function graphGet(q) {
  return new Promise((resolve) => {
    const req = https.request({ host: url.hostname, port: url.port, path: q, method: 'GET', agent, timeout: 5_000,
      headers: { 'Grpc-Metadata-macaroon': ROUTE_MAC } }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; if (buf.length > 1 << 20) req.destroy(); });
      res.on('end', () => { let j = {}; try { j = JSON.parse(buf); } catch {} resolve([res.statusCode, j]); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    req.end();
  });
}
// 'ok' a path, 'none' lnd's own "unable to find a path", 'unknown' anything else
async function queryRoute(pub, sat, cltv) {
  const r = await graphGet(`/v1/graph/routes/${pub}/${sat}?use_mission_control=false&final_cltv_delta=${cltv}`);
  if (!r) return 'unknown';
  if (r[0] < 400 && Array.isArray(r[1].routes) && r[1].routes.length) return 'ok';
  return /unable to find a path/i.test(String(r[1].message || '')) ? 'none' : 'unknown';
}
// true when the channel is in our graph (public), false when lnd does not know it, null otherwise
async function chanPublic(id) {
  const r = await graphGet(`/v1/graph/edge/${id}`);
  if (!r) return null;
  if (r[0] < 400 && r[1].channel_id) return true;
  return /edge not found|not found/i.test(String(r[1].message || '')) ? false : null;
}
async function routeFor(inv, dir) {
  if (dir !== 'toBLAKE2b' || !ROUTE_MAC || !inv.payee || inv.payee === NODE) return true;
  const sat = Math.ceil(Number(inv.msat) / 1000);
  const cltv = Math.min(Math.max(Number(inv.minCltv) || 18, 18), 2016);
  const direct = await queryRoute(inv.payee, sat, cltv);
  if (direct !== 'none') return true;               // a path, or no clear answer: do not refuse
  // No path in the graph. A route hint over a PRIVATE channel (not in our graph) may still reach
  // the payee: then a path to that hint's node is enough. Hints over public channels add nothing
  // the graph did not already try.
  for (const h of inv.hintNodes || []) {
    if (!/^0[23][0-9a-f]{64}$/.test(h.node) || !/^[0-9]{1,20}$/.test(h.chan)) return true;
    const pub = await chanPublic(h.chan);
    if (pub === true) continue;
    if (pub === null || h.node === NODE) return true;
    if ((await queryRoute(h.node, sat, cltv)) !== 'none') return true;
  }
  return false;
}

const refusal = e => {
  const m = /^([a-z_]+): /.exec(e.message || '');
  return m ? m[1] : 'unavailable';
};

// --- limits that the bridge does not know about ----------------------------

// Anything missing, stale or of the wrong type closes the page: a check that cannot be made
// is not passed.
const isMsat = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
// The watcher publishes toSHA256's numbers at the top (SHA-256 msat) and toBLAKE2b's under
// to_blake2b (BLAKE2b msat): what was paid out today, the cap, outbound, reserve, pending.
function limits(dir = 'toSHA256') {
  let l;
  try { l = JSON.parse(fs.readFileSync(LIMITS, 'utf8')); } catch { return { ok: false, why: 'unavailable' }; }
  if (!l || typeof l !== 'object' || !isMsat(l.updated) || Date.now() - l.updated > LIMITS_MAX_AGE || l.healthy !== true) {
    return { ok: false, why: 'unavailable' };
  }
  if (dir === 'toBLAKE2b') {
    if (!l.to_blake2b || typeof l.to_blake2b !== 'object') return { ok: false, why: 'unavailable' };
    l = l.to_blake2b;
  }
  if (![l.today_msat, l.daily_cap_msat, l.outbound_msat, l.reserve_msat].every(isMsat)) return { ok: false, why: 'unavailable' };
  const pending = l.pending && typeof l.pending === 'object' ? l.pending : {};
  if (!Object.values(pending).every(isMsat)) return { ok: false, why: 'unavailable' };
  return { ok: true, ...l, pending };
}

// Quotes of ours still able to be paid or in progress, so a burst of quotes
// cannot overrun the caps between two readings of the node. Kept on disk, so a
// restart does not forget them; the watcher adds every swap the bridge has
// funded and not finished (pending), however long it takes.
// A quote holds its place until it can no longer be paid; once paid, the watcher's pending
// takes over. Each quote also has a token, kept for an hour: whoever got the quote shows it
// to read the preimage (proof of payment) at the end.
const live = new Map();   // hash -> { out, until, dir }
const tokens = new Map(); // hash -> { token, until }
const TOKEN_MS = 3_600_000;
try {
  const j = JSON.parse(fs.readFileSync(LIVE, 'utf8'));
  for (const [h, q] of Object.entries(j.live || {})) {
    if (/^[0-9a-f]{64}$/.test(h) && isMsat(q.out) && isMsat(q.until)) live.set(h, { out: q.out, until: q.until, dir: q.dir === 'toBLAKE2b' ? q.dir : 'toSHA256' });
  }
  for (const [h, q] of Object.entries(j.tokens || {})) {
    if (/^[0-9a-f]{64}$/.test(h) && /^[0-9a-f]{32}$/.test(q.token) && isMsat(q.until)) tokens.set(h, { token: q.token, until: q.until });
  }
} catch {}
function saveLive() {
  const now = Date.now();
  for (const [h, q] of live) if (q.until < now) live.delete(h);
  for (const [h, q] of tokens) if (q.until < now) tokens.delete(h);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(LIVE + '.tmp', JSON.stringify({ live: Object.fromEntries(live), tokens: Object.fromEntries(tokens) }), { mode: 0o600 });
    fs.renameSync(LIVE + '.tmp', LIVE);
  } catch (e) { console.error('saving live quotes:', e.message); }
}
function pendingMsat(l, dir) {
  const now = Date.now();
  const sum = { ...l.pending };
  for (const [h, q] of live) {
    if (q.until < now) live.delete(h); else if (q.dir === dir) sum[h] = Math.max(sum[h] || 0, q.out);
  }
  return Object.values(sum).reduce((a, b) => a + b, 0);
}

// The payout's msat are in the units of the chain it is paid on, as are that direction's limits.
function capCheck(outMsat, dir) {
  const l = limits(dir);
  if (!l.ok) return 'unavailable';
  const pending = pendingMsat(l, dir);
  if (l.today_msat + pending + outMsat > l.daily_cap_msat) return 'daily_cap';
  if (l.outbound_msat - pending - outMsat < l.reserve_msat) return 'no_liquidity';
  return null;
}

// --- re-quote guard (lightning-fork-bridge#2) -------------------------------

let requotes = {};
try { requotes = JSON.parse(fs.readFileSync(REQUOTES, 'utf8')); } catch {}
function saveRequotes() {
  const now = Date.now() / 1000;
  for (const h of Object.keys(requotes)) {
    requotes[h] = requotes[h].filter(t => t + HOLD_EXPIRY_S + 60 > now);
    if (!requotes[h].length) delete requotes[h];
  }
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(REQUOTES + '.tmp', JSON.stringify(requotes), { mode: 0o600 });
    fs.renameSync(REQUOTES + '.tmp', REQUOTES);
  } catch (e) { console.error('saving re-quote guard:', e.message); }
}
// Seconds to wait before this hash may be quoted again, or 0.
function requoteWait(hash) {
  const now = Date.now() / 1000;
  let wait = 0;
  for (const t of requotes[hash] || []) {
    const fires = t + HOLD_EXPIRY_S;
    if (fires > now && fires < now + GUARD_S) wait = Math.max(wait, Math.ceil(fires - now) + 2);
  }
  return wait;
}

// --- visitors ---------------------------------------------------------------

// Behind Cloudflare the visitor is in CF-Connecting-IP. Over Tor everyone
// shares one bucket, and a header is not believed there: anyone could send one.
// An IPv6 visitor is their /64: one machine usually has the whole of it.
function visitor(req) {
  if (req.socket.localPort === TOR_PORT) return 'tor';
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf !== 'string' || cf.length >= 64) return 'no-ip';
  if (!cf.includes(':')) return cf;
  const [head, tail = ''] = cf.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = cf.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full.slice(0, 4).map(x => x.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

const buckets = new Map();
const MAX_BUCKETS = 50_000;
function allow(key, max, windowMs) {
  const now = Date.now();
  if (!buckets.has(key) && buckets.size >= MAX_BUCKETS) return false;
  const b = (buckets.get(key) || []).filter(t => t > now - windowMs);
  if (b.length >= max) { buckets.set(key, b); return false; }
  b.push(now);
  buckets.set(key, b);
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (!b.some(t => t > now - 3_600_000)) buckets.delete(k);
}, 600_000).unref();

// --- proof of work ----------------------------------------------------------

// A quote costs the bridge a hold invoice and a minute of reserved liquidity, and is free to
// ask for. So each quote has to carry a little work: the client fetches a challenge (signed
// here, so nothing is stored until it is used) and finds a nonce such that
// SHA-256("<challenge>:<payment hash>:<nonce>") starts with POW_BITS zero bits: about a second
// on a phone or in a browser. A challenge lives two minutes and is good for one quote.
const POW_BITS = Number(process.env.POW_BITS || 18);
const POW_TTL_S = 120;
const POW_KEY = crypto.randomBytes(32); // a restart only makes outstanding challenges ask again
const powUsed = new Map(); // challenge -> expiry (ms)
const powMac = body => crypto.createHmac('sha256', POW_KEY).update(body).digest('hex').slice(0, 32);
function powChallenge() {
  const body = `1.${Math.floor(Date.now() / 1000)}.${POW_BITS}.${crypto.randomBytes(12).toString('hex')}`;
  return { challenge: `${body}.${powMac(body)}`, bits: POW_BITS, ttl_s: POW_TTL_S };
}
const leadingZeroBits = buf => {
  let n = 0;
  for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; }
  return n;
};
// 'ok', or why the work does not count.
function powCheck(pow, hash) {
  if (!pow || typeof pow !== 'object') return 'missing';
  const { challenge, nonce } = pow;
  if (typeof challenge !== 'string' || challenge.length > 200 || typeof nonce !== 'string' || !/^[0-9a-z]{1,32}$/.test(nonce)) return 'invalid';
  const i = challenge.lastIndexOf('.');
  const body = challenge.slice(0, i), mac = challenge.slice(i + 1);
  if (i < 0 || mac.length !== 32 || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(powMac(body)))) return 'invalid';
  const [v, ts, bits] = body.split('.');
  if (v !== '1' || Number(bits) < POW_BITS) return 'invalid';
  const now = Date.now();
  if (now / 1000 - Number(ts) > POW_TTL_S) return 'expired';
  for (const [c, t] of powUsed) if (t < now) powUsed.delete(c);
  if (powUsed.has(challenge)) return 'used';
  const digest = crypto.createHash('sha256').update(`${challenge}:${hash}:${nonce}`).digest();
  if (leadingZeroBits(digest) < Number(bits)) return 'invalid';
  powUsed.set(challenge, Number(ts) * 1000 + POW_TTL_S * 1000);
  return 'ok';
}

// --- the API ----------------------------------------------------------------

function checkInvoice(text) {
  let inv;
  try { inv = decode(text); } catch (e) { return { err: e.message === 'checksum' ? 'checksum' : 'invalid_invoice' }; }
  if (inv.network !== 'bc') return { err: 'wrong_network' };
  if (inv.msat === null) return { err: 'no_amount' };
  if (inv.expiresAt < Date.now() / 1000 + 300) return { err: 'expires_soon' };
  const dir = inv.blake2b ? 'toBLAKE2b' : 'toSHA256';
  if (dir === 'toBLAKE2b' && !SHA_NODE) return { err: 'no_direction' };
  return { inv, dir };
}

// The bridge's directions by name.
async function infoAll() {
  const i = await bridge('GET', '/v2/bridge/info');
  const out = {};
  for (const d of i.directions || []) if (DIRS.includes(d.name)) out[d.name] = d;
  if (!SHA_NODE) delete out.toBLAKE2b;
  return out;
}
async function info(dir = 'toSHA256') {
  const d = (await infoAll())[dir];
  if (!d) throw new Error('no_direction: closed');
  return d;
}
// What the payer pays, before the quote. Each direction's rate is what it pays out per coin
// paid in (SHA-256 per BLAKE2b for toSHA256, BLAKE2b per SHA-256 for toBLAKE2b).
const estimate = (outMsat, d) => Math.ceil(outMsat / d.rate * (1 + d.spread) / 1000);

async function apiCheck(body, who) {
  if (!allow('check:' + who, who === 'tor' ? 90 : 30, 60_000)) return [429, { error: 'limit' }];
  const { inv, dir, err } = checkInvoice(body.invoice);
  if (err) return [400, { error: err }];
  const d = await info(dir);
  if (!d.open) return [400, { error: d.refusal_code || 'unavailable', dir }];
  const out = Number(inv.msat);
  if (out < Number(d.min_msat)) return [400, { error: 'too_small', min_sat: Math.ceil(Number(d.min_msat) / 1000), dir }];
  if (out > Number(d.max_msat)) return [400, { error: 'too_large', max_sat: Math.floor(Number(d.max_msat) / 1000), dir }];
  const cap = capCheck(out, dir);
  if (cap) return [400, { error: cap, dir }];
  if (!(await routeFor(inv, dir))) return [400, { error: 'no_route', dir, sat: out / 1000 }];
  return [200, {
    dir, sat: out / 1000,
    estimate_sat: estimate(out, d),
    rate: d.rate, spread: d.spread, wait_s: requoteWait(inv.hash), hash: inv.hash,
  }];
}

async function apiQuote(body, who) {
  const { inv, dir, err } = checkInvoice(body.invoice);
  if (err) return [400, { error: err }];
  const wait = requoteWait(inv.hash);
  if (wait) return [409, { error: 'wait', wait_s: wait }];
  // The work comes first, so nothing below is spent on a quote without it. The page always
  // sends it. Over Tor, wallets from before the proof of work still quote, from a small bucket
  // of their own; with the work, Tor has a wider one, kept apart from the clearnet total.
  const pow = powCheck(body.pow, inv.hash);
  if (pow !== 'ok' && pow !== 'missing') return [400, { error: 'pow_' + pow }];
  if (pow === 'missing' && who !== 'tor') return [400, { error: 'pow_missing' }];
  const ok = who !== 'tor' ? allow('quote:' + who, 6, 600_000) && allow('quote:clearnet', 40, 600_000)
    : pow === 'ok' ? allow('quote:tor', 30, 600_000) : allow('quote:tor-nowork', 10, 600_000);
  if (!ok) return [429, { error: 'limit' }];
  const out = Number(inv.msat);
  if (!(await routeFor(inv, dir))) return [400, { error: 'no_route', dir, sat: out / 1000 }];
  // Reserve before asking the bridge, so quotes arriving together all count against the caps.
  const cap = capCheck(out, dir);
  if (cap) return [400, { error: cap, dir }];
  const before = live.get(inv.hash);
  live.set(inv.hash, { out, until: Date.now() + 5 * 60_000, dir });
  const drop = () => { if (before) live.set(inv.hash, before); else live.delete(inv.hash); saveLive(); };

  let q;
  try { q = await bridge('POST', '/v2/bridge/quote', { invoice: body.invoice.trim().replace(/^lightning:/i, '') }, codeFor(who)); } catch (e) {
    drop();
    return [400, { error: refusal(e) }];
  }
  (requotes[inv.hash] ||= []).push(Math.floor(Date.now() / 1000));
  saveRequotes();

  // Check the hold invoice the way the payer API asks a payer to, its signer included.
  let hold;
  try { hold = decode(q.hold_invoice); } catch { drop(); return [502, { error: 'bad_hold' }]; }
  const hashHex = Buffer.from(q.hash, 'base64').toString('hex');
  // The hold invoice is on the payer's chain: BLAKE2b and signed by the bridge's node for
  // toSHA256, SHA-256 (no option_blake2b) and signed by its SHA-256 node for toBLAKE2b.
  const toB = dir === 'toBLAKE2b';
  const signer = toB ? SHA_NODE : NODE;
  if (hold.hash !== inv.hash || hashHex !== inv.hash || hold.blake2b === toB || hold.network !== 'bc' ||
      (q.direction && q.direction !== dir) ||
      hold.msat === null || hold.msat !== BigInt(q.incoming_msat) || Number(q.outgoing_msat) !== out ||
      ((signer || toB) && hold.payee !== signer)) {
    console.error('hold invoice did not match the quote; not offering it');
    drop();
    return [502, { error: 'bad_hold' }];
  }
  // Until the quote can no longer be paid, plus a minute for the watcher to see it funded.
  live.set(inv.hash, { out, until: Math.max(Number(q.expires_at) * 1000, Date.now()) + 60_000, dir });
  const token = crypto.randomBytes(16).toString('hex');
  tokens.set(inv.hash, { token, until: Date.now() + TOKEN_MS });
  saveLive();
  return [200, {
    dir, hold_invoice: q.hold_invoice, hash: inv.hash, sat: out / 1000,
    pay_sat: Math.ceil(Number(q.incoming_msat) / 1000), rate: q.rate, spread: q.spread,
    expires_at: Number(q.expires_at), node: hold.payee, cltv: hold.minCltv, token,
  }];
}

// The state of a swap is answered to anyone with the hash (Kilowallet follows its own payment
// this way); the preimage only to whoever got the quote, with its token.
async function apiSwap(hash, token, who) {
  if (!/^[0-9a-f]{64}$/.test(hash)) return [400, { error: 'invalid_request' }];
  if (!allow('swap:' + who, 120, 60_000)) return [429, { error: 'limit' }];
  let s;
  // Each code sees only its own swaps: ask with this side's code first, then the other's.
  const req = { hash: Buffer.from(hash, 'hex').toString('base64') };
  try { s = await bridge('POST', '/v2/bridge/swap', req, codeFor(who)); } catch (e) {
    if (CODE_TOR === CODE) return [404, { error: refusal(e) }];
    try { s = await bridge('POST', '/v2/bridge/swap', req, who === 'tor' ? CODE : CODE_TOR); } catch { return [404, { error: refusal(e) }]; }
  }
  const t = tokens.get(hash);
  const owner = !!(t && t.until > Date.now() && typeof token === 'string' && token.length === t.token.length &&
    crypto.timingSafeEqual(Buffer.from(token), Buffer.from(t.token)));
  if (['settled', 'failed', 'aborted', 'expired', 'lost'].includes(s.state) && live.delete(hash)) saveLive();
  return [200, {
    state: s.state,
    preimage: owner && s.preimage ? Buffer.from(s.preimage, 'base64').toString('hex') : '',
  }];
}

// --- Lightning addresses and LNURL-pay (optional) ---------------------------
// With FETCHER_URL set (fetcher.js, the one process allowed out to the internet), the
// destination can also be a Lightning address or an LNURL-pay of either chain. The first call
// reads the payRequest and asks it for an invoice of its smallest amount, to learn which chain
// it is on (option_blake2b, as for any invoice) and so the bridge's range for that direction;
// the second asks for the chosen amount. Every invoice is checked here (amount exactly as
// asked, description hash = hash of the metadata when present, a valid signature) and then
// goes through /api/check and /api/quote like a pasted one. On-chain addresses are refused.

const FETCHER_URL = (process.env.FETCHER_URL || '').replace(/\/+$/, '');
const lnurlCache = new Map(); // url -> { p, dir, until }

function fetchJson(target) {
  return new Promise((resolve, reject) => {
    const u = new URL(FETCHER_URL + '/get');
    const data = JSON.stringify({ url: target });
    const r = http.request({
      host: u.hostname, port: u.port, path: u.pathname, method: 'POST', timeout: 45_000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; if (buf.length > 200_000) r.destroy(new Error('lnurl_unreadable')); });
      res.on('end', () => {
        let j;
        try { j = JSON.parse(buf); } catch { return reject(new Error('lnurl_unreachable')); }
        if (j.error) return reject(new Error(j.error === 'blocked' ? 'lnurl_blocked' : j.error === 'insecure' ? 'lnurl_insecure' : 'lnurl_unreachable'));
        let body = null;
        try { body = JSON.parse(j.body); } catch {}
        // LNURL servers answer errors as {"status":"ERROR"} too, often with a 4xx status.
        if (body && typeof body === 'object' && (j.status < 400 || body.status === 'ERROR')) return resolve(body);
        reject(new Error(j.status === 404 ? 'lnurl_not_found' : 'lnurl_unreadable'));
      });
    });
    r.on('timeout', () => r.destroy(new Error('lnurl_unreachable')));
    r.on('error', (e) => reject(/^lnurl_/.test(e.message) ? e : new Error('lnurl_unreachable')));
    r.end(data);
  });
}

// The payRequest behind a destination and the direction its invoices take (cached 10 minutes).
async function lnurlResolve(dest) {
  const now = Date.now();
  for (const [k, v] of lnurlCache) if (v.until < now) lnurlCache.delete(k);
  const c = lnurlCache.get(dest.url);
  if (c) return c;
  const p = lnurl.payParams(await fetchJson(dest.url));
  if (p.err) return p;
  // An invoice of the smallest amount, only to see which chain it is on; it is never quoted.
  const msat = Math.ceil(p.min / 1000) * 1000;
  if (msat > p.max) return { err: 'lnurl_no_range' };
  const pr = lnurl.checkPr(await fetchJson(lnurl.callbackUrl(p.callback, msat)), msat, p.metadata);
  if (pr.err) return pr;
  if (pr.inv.network !== 'bc') return { err: 'wrong_network' };
  const dir = pr.inv.blake2b ? 'toBLAKE2b' : 'toSHA256';
  if (dir === 'toBLAKE2b' && !SHA_NODE) return { err: 'no_direction' };
  const r = { p, dir, until: now + 10 * 60_000 };
  if (lnurlCache.size < 1000) lnurlCache.set(dest.url, r);
  return r;
}

const lnurlErr = (e) => (/^lnurl_[a-z_]+$/.test(e.message || '') ? e.message : refusal(e));

async function apiLnurl(body, who) {
  if (!FETCHER_URL) return [404, { error: 'lnurl_off' }];
  const dest = lnurl.parseDest(body.dest);
  if (dest.err) return [400, { error: dest.err }];
  const tor = who === 'tor';
  const wantInvoice = body.amount_sat !== undefined;
  if (!allow((wantInvoice ? 'lnurli:' : 'lnurlr:') + who, tor ? 60 : 20, 600_000) || !allow('lnurl:all', 300, 600_000)) {
    return [429, { error: 'limit' }];
  }
  let r;
  try { r = await lnurlResolve(dest); } catch (e) { return [400, { error: lnurlErr(e) }]; }
  if (r.err) return [400, { error: r.err, ...(r.reason ? { reason: r.reason } : {}) }];
  const { p, dir } = r;
  const d = await info(dir);
  if (!d.open) return [400, { error: d.refusal_code || 'unavailable', dir }];
  // Whole sats, inside both the recipient's range and the bridge's for this direction.
  const minSat = Math.ceil(Math.max(p.min, Number(d.min_msat)) / 1000);
  const maxSat = Math.floor(Math.min(p.max, Number(d.max_msat)) / 1000);
  const about = {
    dir, kind: dest.kind, address: dest.address || '', domain: new URL(dest.url).hostname,
    description: p.description, identifier: p.identifier, comment_allowed: p.commentAllowed,
    min_sat: minSat, max_sat: maxSat,
  };
  if (minSat > maxSat) {
    return [400, { error: 'lnurl_no_range', dir, lnurl_min_sat: Math.ceil(p.min / 1000), lnurl_max_sat: Math.floor(p.max / 1000),
      bridge_min_sat: Math.ceil(Number(d.min_msat) / 1000), bridge_max_sat: Math.floor(Number(d.max_msat) / 1000) }];
  }
  if (!wantInvoice) return [200, about];

  const sat = Number(body.amount_sat);
  if (!Number.isSafeInteger(sat) || sat < minSat || sat > maxSat) return [400, { error: 'amount_range', ...about }];
  const comment = typeof body.comment === 'string' ? lnurl.cleanReason(body.comment).slice(0, 2000) : '';
  if (comment && comment.length > p.commentAllowed) return [400, { error: 'comment_too_long', comment_allowed: p.commentAllowed }];
  let pr;
  try { pr = lnurl.checkPr(await fetchJson(lnurl.callbackUrl(p.callback, sat * 1000, comment)), sat * 1000, p.metadata); } catch (e) {
    return [400, { error: lnurlErr(e) }];
  }
  if (pr.err) return [400, { error: pr.err, ...(pr.reason ? { reason: pr.reason } : {}) }];
  const ok = checkInvoice(pr.pr);
  if (ok.err) return [400, { error: ok.err }];
  if (ok.dir !== dir) { lnurlCache.delete(dest.url); return [400, { error: 'lnurl_bad_invoice' }]; }
  return [200, { ...about, invoice: pr.pr, sat, hash: ok.inv.hash }];
}

// --- Inbound channels (optional) -------------------------------------------
// When LSP_URL points at a kilo-lsp server (the operator's inbound channel service), the page
// gets a second tab to buy a channel from the operator's node. This server only relays three
// calls to it, adds its own rate limit, and checks that the fee invoice is the LSP node's and
// for the quoted fee before showing it.

const LSP_URL = (process.env.LSP_URL || '').replace(/\/+$/, '');
const LSP_NAME = process.env.LSP_NAME || `${LABELS.op} LSP`;
let lspNode = null;
let lspFeePerMillion = null;   // from the LSP's info: every quote's fee is checked against it

function lsp(method, p, body, who) {
  return new Promise((resolve, reject) => {
    const u = new URL(LSP_URL + p);
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      host: u.hostname, port: u.port, path: u.pathname, method, timeout: 30_000,
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': who, ...(data ? { 'content-length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; if (buf.length > 65536) r.destroy(new Error('too big')); });
      res.on('end', () => { try { resolve([res.statusCode, JSON.parse(buf)]); } catch { reject(new Error('lsp_bad_reply')); } });
    });
    r.on('timeout', () => r.destroy(new Error('lsp_timeout')));
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function apiLsp(req, u, who) {
  if (req.method === 'GET' && u.pathname === '/api/lsp/info') {
    const [st, d] = await lsp('GET', '/v1/info', null, who);
    if (st !== 200 || !/^0[23][0-9a-f]{64}$/.test(d.pubkey || '')) return [503, { error: 'unavailable' }];
    lspNode = d.pubkey;
    if (Number.isInteger(d.feePerMillion) && d.feePerMillion > 0) lspFeePerMillion = d.feePerMillion;
    return [200, lspRelay.infoReply(d, LSP_NAME)];
  }
  if (req.method === 'POST' && u.pathname === '/api/lsp/quote') {
    if (!allow('lspq:' + who, who === 'tor' ? 30 : 10, 10 * 60_000)) return [429, { error: 'limit' }];
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return [415, { error: 'invalid_request' }];
    const b = await readBody(req).catch(() => null);
    if (!b) return [400, { error: 'invalid_request' }];
    // The page sends the node as pubkey@host:port and no signature: the LSP connects to it.
    // Optional: public (boolean) and payment "onchain" with a refundAddress.
    const qb = lspRelay.quoteBody(b);
    const [st, d] = await lsp('POST', '/v1/quote', qb, who);
    if (st !== 200) return [st === 429 ? 429 : st === 503 ? 503 : 400, { error: 'lsp', message: String(d.error || '').slice(0, 300) }];
    return lspRelay.quoteReply(d, lspNode, decode, { feePerMillion: lspFeePerMillion, sats: qb.sats });
  }
  const m = /^\/api\/lsp\/order\/([0-9a-f]{16})$/.exec(u.pathname);
  if (req.method === 'GET' && m) {
    if (!allow('lspo:' + who, who === 'tor' ? 240 : 60, 60_000)) return [429, { error: 'limit' }];
    const [st, d] = await lsp('GET', `/v1/order/${m[1]}`, null, who);
    if (st !== 200) return [404, { error: 'not_found' }];
    return [200, lspRelay.orderReply(d)];
  }
  return [404, { error: 'not_found' }];
}

// --- HTTP -------------------------------------------------------------------

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const HEADERS = {
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(self), microphone=(), geolocation=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};
const HSTS = 'max-age=31536000'; // Cloudflare side only: the onion is plain http

function headers(res) {
  return res.req.socket.localPort === PORT ? { ...HEADERS, 'strict-transport-security': HSTS } : HEADERS;
}

// The JSON API is public (no cookies, no credentials): any web app, e.g. a Nostr client, may call it.
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
  'cross-origin-resource-policy': 'cross-origin',
};

// The inbound channel calls that act (POST /api/lsp/…) are for this page only: no CORS, so
// another site's script cannot order channels through a visitor's browser (and its IP).
// GET /api/lsp/info and /api/lsp/order/… stay open like the rest of the API.
const CORS_LSP_PREFLIGHT = { ...CORS, 'access-control-allow-methods': 'GET, OPTIONS' };
function corsFor(req) {
  if (!req.url.startsWith('/api/')) return {};
  const p = lspRelay.lspCors(req.method, req.url);
  return p === 'none' ? {} : p === 'get-only' ? CORS_LSP_PREFLIGHT : CORS;
}

function send(res, status, obj) {
  const api = corsFor(res.req);
  res.writeHead(status, { ...headers(res), ...api, 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', c => { buf += c; if (buf.length > 4096) { req.removeAllListeners('data'); req.destroy(); reject(new Error('too big')); } });
    req.on('end', () => { try { resolve(JSON.parse(buf || '{}')); } catch { reject(new Error('bad json')); } });
  });
}

const server = http.createServer({ connectionsCheckingInterval: 2_000 }, async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const who = visitor(req);
  try {
    if (req.method === 'OPTIONS' && u.pathname.startsWith('/api/')) {
      res.writeHead(204, { ...headers(res), ...corsFor(req) });
      return res.end();
    }
    if (req.method === 'POST' && (u.pathname === '/api/check' || u.pathname === '/api/quote')) {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'invalid_request' });
      const body = await readBody(req).catch(() => null);
      if (!body || typeof body.invoice !== 'string') return send(res, 400, { error: 'invalid_request' });
      const [st, obj] = await (u.pathname === '/api/check' ? apiCheck(body, who) : apiQuote(body, who));
      return send(res, st, obj);
    }
    if (req.method === 'POST' && u.pathname === '/api/lnurl') {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'invalid_request' });
      const body = await readBody(req).catch(() => null);
      if (!body || typeof body.dest !== 'string') return send(res, 400, { error: 'invalid_request' });
      const [st, obj] = await apiLnurl(body, who);
      return send(res, st, obj);
    }
    if (req.method === 'GET' && u.pathname.startsWith('/api/swap/')) {
      const [st, obj] = await apiSwap(u.pathname.slice(10), u.searchParams.get('t'), who);
      return send(res, st, obj);
    }
    if (u.pathname.startsWith('/api/lsp/')) {
      if (!LSP_URL) return send(res, 404, { error: 'not_found' });
      const [st, obj] = await apiLsp(req, u, who).catch(() => [503, { error: 'unavailable' }]);
      return send(res, st, obj);
    }
    if (req.method === 'GET' && u.pathname === '/api/pow') {
      if (!allow('pow:' + who, who === 'tor' ? 120 : 30, 60_000)) return send(res, 429, { error: 'limit' });
      return send(res, 200, powChallenge());
    }
    if (req.method === 'GET' && u.pathname === '/api/chart') {
      // NonKYC's hourly candles for the page's chart (written by the watcher); only while fresh.
      try {
        const c = JSON.parse(fs.readFileSync(CHART, 'utf8'));
        if (isMsat(c.updated) && Date.now() - c.updated < 30 * 60_000 && Array.isArray(c.bars) && c.bars.length > 1) {
          const bars = c.bars.filter(b => Array.isArray(b) && b.length >= 5 && b.every(Number.isFinite)).slice(-48);
          return send(res, 200, { market: String(c.market || ''), source: 'NonKYC', updated: c.updated, bars });
        }
      } catch {}
      return send(res, 200, { bars: [] });
    }
    if (req.method === 'GET' && u.pathname === '/api/info') {
      const all = await infoAll().catch(() => null);
      const d = all && all.toSHA256;
      const l = limits();
      const dirs = {};
      for (const [name, x] of Object.entries(all || {})) {
        dirs[name] = { open: x.open && limits(name).ok, rate: x.rate, spread: x.spread,
          min_sat: Math.ceil(Number(x.min_msat) / 1000), max_sat: Math.floor(Number(x.max_msat) / 1000) };
      }
      // The markets' prices, without the bridge's fee; only while fresh.
      let prices = null;
      try {
        const p = JSON.parse(fs.readFileSync(PRICES, 'utf8'));
        if (isMsat(p.updated) && Date.now() - p.updated < 10 * 60_000 && p.own_usdt > 0 && p.sha_usdt > 0) {
          prices = { own_usdt: p.own_usdt, sha_usdt: p.sha_usdt, own_in_sha: p.own_usdt / p.sha_usdt, updated: p.updated };
        }
      } catch {}
      return send(res, 200, d ? {
        open: d.open && l.ok, rate: d.rate, spread: d.spread,
        min_sat: Number(d.min_msat) / 1000, max_sat: Number(d.max_msat) / 1000, labels: LABELS, prices, dirs, lnurl: !!FETCHER_URL,
      } : { open: false, labels: LABELS, prices, dirs, lnurl: !!FETCHER_URL });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method' });
    const name = u.pathname === '/' ? 'index.html' : u.pathname.slice(1);
    if (!/^[a-z0-9_-]+\.(html|js|css|svg|png|ico)$/.test(name)) return send(res, 404, { error: 'not_found' });
    const file = path.join(PUBLIC, name);
    fs.readFile(file, (e, data) => {
      if (e) return send(res, 404, { error: 'not_found' });
      res.writeHead(200, { ...headers(res), 'content-type': TYPES[path.extname(name)], 'cache-control': 'public, max-age=300' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  } catch (e) {
    console.error(req.method, u.pathname, e.message);
    send(res, 503, { error: refusal(e) });
  }
});
// Slow or idle connections are dropped quickly: over Tor nothing sits in front.
function harden(srv) {
  srv.headersTimeout = 10_000;
  srv.requestTimeout = 30_000;
  srv.keepAliveTimeout = 5_000;
  srv.maxHeadersCount = 50;
  srv.maxConnections = 300;
  return srv;
}
harden(server).listen(PORT, '127.0.0.1', () => console.log(`bridge-web on 127.0.0.1:${PORT}`));
harden(http.createServer({ connectionsCheckingInterval: 2_000 }, server.listeners('request')[0]))
  .listen(TOR_PORT, '127.0.0.1', () => console.log(`bridge-web (onion) on 127.0.0.1:${TOR_PORT}`));
