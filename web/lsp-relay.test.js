'use strict';
// node --test web/lsp-relay.test.js
const test = require('node:test');
const assert = require('node:assert');
const { infoReply, quoteBody, quoteReply, orderReply } = require('./lsp-relay');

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
test('quoteReply: Lightning invoice must be the LSP node\'s and for the fee', () => {
  const dec = () => ({ payee: NODE, msat: 5000n * 1000n });
  assert.strictEqual(quoteReply({ id: 'a', invoice: 'lnbc', fee: 5000, public: true }, NODE, dec)[1].public, true);
  assert.strictEqual(quoteReply({ id: 'a', invoice: 'lnbc', fee: 5001 }, NODE, dec)[0], 502);
  assert.strictEqual(quoteReply({ id: 'a', invoice: 'lnbc', fee: 5000 }, '02' + '2'.repeat(64), dec)[0], 502);
});
test('quoteReply: on-chain must name an address and exactly the fee', () => {
  const ok = { id: 'a', method: 'onchain', address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', amount: 5000, fee: 5000, sats: 1e6, expires: 1 };
  assert.strictEqual(quoteReply(ok, NODE, () => { throw new Error('not used'); })[0], 200);
  assert.strictEqual(quoteReply({ ...ok, amount: 5001 }, NODE)[0], 502);
  assert.strictEqual(quoteReply({ ...ok, address: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx' }, NODE)[0], 502);
  assert.strictEqual(quoteReply({ ...ok, address: '<script>' }, NODE)[0], 502);
});
test('orderReply: on-chain fields only for on-chain orders', () => {
  assert.ok(!('address' in orderReply({ status: 'paid' })));
  const o = orderReply({ status: 'confirming', method: 'onchain', address: 'bc1q', amount: 5, confirmations: 2, confirmationsNeeded: 3, paymentTxid: 'ab', refundAddress: 'secret' });
  assert.strictEqual(o.confirmations, 2); assert.ok(!('refundAddress' in o));
});
