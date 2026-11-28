'use strict';
// node --test web/lsp-relay.test.js
const test = require('node:test');
const assert = require('node:assert');
const { infoReply, quoteBody, quoteReply, orderReply, lspCors } = require('./lsp-relay');

const NODE = '03' + '1'.repeat(64);
test('quoteBody passes public only when it is a boolean, and on-chain with its refund address', () => {
  assert.deepStrictEqual(quoteBody({ pubkey: ' 02AB ', sats: '1000000', host: 'x.onion:9735' }), { pubkey: '02ab', sats: 1000000, host: 'x.onion:9735' });
  assert.strictEqual(quoteBody({ public: true }).public, true);
  assert.strictEqual(quoteBody({ public: false }).public, false);
  assert.ok(!('public' in quoteBody({ public: 'true' })));
  const oc = quoteBody({ payment: 'onchain', refundAddress: ' bc1qxyz ' });
  assert.strictEqual(oc.payment, 'onchain'); assert.strictEqual(oc.refundAddress, 'bc1qxyz');
  assert.ok(!('payment' in quoteBody({ payment: 'lightning', refundAddress: 'bc1q' })));
  assert.ok(!('refundAddress' in quoteBody({ refundAddress: 'bc1q' })));
});
test('infoReply carries public support and the on-chain option', () => {
  const i = infoReply({ pubkey: NODE, private: true, publicChannels: true, payments: { lightning: true, onchain: { confirmations: 3, windowSeconds: 3600, x: 1 } } }, 'K');
  assert.strictEqual(i.publicChannels, true);
  assert.deepStrictEqual(i.payments, { lightning: true, onchain: { confirmations: 3, windowSeconds: 3600 } });
  assert.strictEqual(infoReply({ pubkey: NODE }, 'K').payments.onchain, false);   // an older LSP
  assert.strictEqual(infoReply({ pubkey: NODE }, 'K').publicChannels, false);
});
const EXP = { feePerMillion: 5000, sats: 1_000_000 };
test('quoteReply: Lightning invoice must be the LSP node\'s and for the fee', () => {
  const dec = () => ({ payee: NODE, msat: 5000n * 1000n });
  assert.strictEqual(quoteReply({ id: 'a', invoice: 'lnbc', fee: 5000, sats: 1e6, public: true }, NODE, dec, EXP)[1].public, true);
  assert.strictEqual(quoteReply({ id: 'a', invoice: 'lnbc', fee: 5001, sats: 1e6 }, NODE, dec, EXP)[0], 502);
  assert.strictEqual(quoteReply({ id: 'a', invoice: 'lnbc', fee: 5000, sats: 1e6 }, '02' + '2'.repeat(64), dec, EXP)[0], 502);
});
test('quoteReply: on-chain must name an address and exactly the fee', () => {
  const ok = { id: 'a', method: 'onchain', address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', amount: 5000, fee: 5000, sats: 1e6, expires: 1 };
  assert.strictEqual(quoteReply(ok, NODE, () => { throw new Error('not used'); }, EXP)[0], 200);
  assert.strictEqual(quoteReply({ ...ok, amount: 5001 }, NODE, null, EXP)[0], 502);
  assert.strictEqual(quoteReply({ ...ok, address: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx' }, NODE, null, EXP)[0], 502);
  assert.strictEqual(quoteReply({ ...ok, address: '<script>' }, NODE, null, EXP)[0], 502);
});
test('quoteReply: the fee must be sats × feePerMillion / 10^6 of the size asked, for either payment', () => {
  const oc = { id: 'a', method: 'onchain', address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', expires: 1 };
  const no = () => { throw new Error('not used'); };
  // amount == fee but both inflated: refused
  assert.deepStrictEqual(quoteReply({ ...oc, amount: 50_000, fee: 50_000, sats: 1e6 }, NODE, no, EXP), [502, { error: 'bad_onchain' }]);
  assert.strictEqual(quoteReply({ ...oc, amount: 10_000, fee: 10_000, sats: 2e6 }, NODE, no, { feePerMillion: 5000, sats: 2e6 })[0], 200);
  // a different size than the one asked
  assert.strictEqual(quoteReply({ ...oc, amount: 10_000, fee: 10_000, sats: 2e6 }, NODE, no, EXP)[0], 502);
  // info never read (no fee to check against): refused rather than shown unchecked
  assert.strictEqual(quoteReply({ ...oc, amount: 5000, fee: 5000, sats: 1e6 }, NODE, no, { sats: 1e6 })[0], 502);
  assert.strictEqual(quoteReply({ ...oc, amount: 5000, fee: 5000, sats: 1e6 }, NODE, no)[0], 502);
  assert.strictEqual(quoteReply({ ...oc, amount: 5000, fee: 5000, sats: 1.5e6 }, NODE, no, { feePerMillion: 5000 })[0], 502);
  // Lightning: an invoice matching an inflated fee is refused too
  const dec = () => ({ payee: NODE, msat: 9000n * 1000n });
  assert.deepStrictEqual(quoteReply({ id: 'a', invoice: 'lnbc', fee: 9000, sats: 1e6 }, NODE, dec, EXP), [502, { error: 'bad_hold' }]);
});
test('CORS: POST /api/lsp/* is same-origin only; GET reads stay open', () => {
  assert.strictEqual(lspCors('POST', '/api/lsp/quote'), 'none');
  assert.strictEqual(lspCors('OPTIONS', '/api/lsp/quote'), 'get-only');
  assert.strictEqual(lspCors('GET', '/api/lsp/info'), 'default');
  assert.strictEqual(lspCors('GET', '/api/lsp/order/0123456789abcdef'), 'default');
  assert.strictEqual(lspCors('POST', '/api/check'), 'default');                  // the rest of the API unchanged
});
test('orderReply: on-chain fields only for on-chain orders', () => {
  assert.ok(!('address' in orderReply({ status: 'paid' })));
  const o = orderReply({ status: 'confirming', method: 'onchain', address: 'bc1q', amount: 5, confirmations: 2, confirmationsNeeded: 3, paymentTxid: 'ab', refundAddress: 'secret' });
  assert.strictEqual(o.confirmations, 2); assert.ok(!('refundAddress' in o));
});
