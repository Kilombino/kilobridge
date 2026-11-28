'use strict';
// What the page's server passes between visitors and the kilo-lsp (inbound channels): only
// known fields, in known shapes. Kept apart from server.js so it can be tested.

// A Bitcoin-format mainnet address, by its shape (the LSP checks the checksum).
const ADDRESS = /^(bc1[02-9ac-hj-np-z]{8,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/;

function infoReply(d, name) {
  const oc = d.payments && d.payments.onchain;
  return {
    name, pubkey: d.pubkey, uris: (d.uris || []).slice(0, 6), minSats: d.minSats, maxSats: d.maxSats,
    stepSats: d.stepSats, feePerMillion: d.feePerMillion, availableSats: d.availableSats, minDays: d.minDays,
    private: d.private, quoteSeconds: d.quoteSeconds,
    publicChannels: d.publicChannels === true,
    payments: {
      lightning: true,
      onchain: oc ? { confirmations: Number(oc.confirmations) || 3, windowSeconds: Number(oc.windowSeconds) || 3600 } : false,
    },
  };
}

// The visitor's request. `public` and `payment` are only passed when given, so the LSP's
// defaults (private, Lightning) apply otherwise.
function quoteBody(b) {
  const body = { pubkey: String(b.pubkey || '').trim().toLowerCase(), sats: Number(b.sats), host: String(b.host || '').trim().slice(0, 120) };
  if (typeof b.public === 'boolean') body.public = b.public;
  if (b.payment === 'onchain') {
    body.payment = 'onchain';
    body.refundAddress = String(b.refundAddress || '').trim().slice(0, 100);
  }
  return body;
}

// The fee the LSP announced for a channel of `sats` (feePerMillion from /v1/info).
function feeOk(d, expect) {
  const fpm = expect && expect.feePerMillion;
  if (!Number.isInteger(fpm) || fpm <= 0) return false;                     // info not read yet: nothing to check against
  if (!Number.isInteger(d.sats) || d.sats <= 0 || d.sats % 1_000_000) return false;
  if (expect.sats != null && d.sats !== expect.sats) return false;          // the size the visitor asked for
  return Number.isInteger(d.fee) && d.fee === (d.sats * fpm) / 1e6;
}

// The LSP's answer, checked before the visitor sees it: the fee must be the announced one for
// the size asked (sats × feePerMillion / 10⁶); a Lightning hold invoice must be the LSP node's
// and for that fee; an on-chain order must name an address and exactly that fee.
// expect: { feePerMillion (from the LSP's info), sats (asked) }.
function quoteReply(d, lspNode, decode, expect) {
  if (!feeOk(d, expect)) return [502, { error: d.method === 'onchain' ? 'bad_onchain' : 'bad_hold' }];
  if (d.method === 'onchain') {
    if (typeof d.address !== 'string' || !ADDRESS.test(d.address) || !Number.isInteger(d.amount) || d.amount !== d.fee || d.amount <= 0) return [502, { error: 'bad_onchain' }];
    return [200, { id: d.id, method: 'onchain', address: d.address, amount: d.amount, fee: d.fee, sats: d.sats, public: d.public === true,
      expires: d.expires, confirmations: d.confirmations, minDays: d.minDays }];
  }
  let inv;
  try { inv = decode(d.invoice); } catch { return [502, { error: 'bad_hold' }]; }
  if (!lspNode || inv.payee !== lspNode || inv.msat !== BigInt(d.fee) * 1000n) return [502, { error: 'bad_hold' }];
  return [200, { id: d.id, method: 'lightning', invoice: d.invoice, fee: d.fee, sats: d.sats, public: d.public === true, expires: d.expires, minDays: d.minDays }];
}

function orderReply(d) {
  const r = { status: d.status, sats: d.sats, fee: d.fee, expires: d.expires, fundingTxid: d.fundingTxid, reason: d.reason, minUntil: d.minUntil,
    public: d.public === true, method: d.method === 'onchain' ? 'onchain' : 'lightning' };
  if (r.method === 'onchain') {
    Object.assign(r, { address: d.address, amount: d.amount, confirmations: d.confirmations, confirmationsNeeded: d.confirmationsNeeded, paymentTxid: d.paymentTxid });
  }
  return r;
}

// CORS for the inbound channel calls: the reads (GET info, order) are open like the rest of the
// API ('default'); anything that acts (POST quote) is for the page itself, same origin only:
// its preflight allows GET only ('get-only') and its answer carries no CORS headers ('none').
function lspCors(method, url) {
  if (!String(url).startsWith('/api/lsp/') || method === 'GET' || method === 'HEAD') return 'default';
  return method === 'OPTIONS' ? 'get-only' : 'none';
}

module.exports = { infoReply, quoteBody, quoteReply, orderReply, lspCors, ADDRESS };
