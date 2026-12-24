// Unit tests for parsePaymentEvent: event topics, asset selection and stroop
// to decimal conversion (#614). The memo helpers are covered separately.

require('../helpers/env');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Address, Keypair, nativeToScVal } = require('@stellar/stellar-sdk');

const { parsePaymentEvent, stroopsToDecimal } = require('../../src/payments/parse-payment-event');

const ORDER_ID = '550e8400-e29b-41d4-a716-446655440000';
const SENDER = Keypair.random().publicKey();

function event({ symbol = 'pay_usdc', orderId = ORDER_ID, amount = 12_500_000n } = {}) {
  return {
    txHash: 'tx-1',
    topic: [
      nativeToScVal(symbol, { type: 'symbol' }),
      nativeToScVal(Buffer.from(orderId, 'utf-8')),
      new Address(SENDER).toScVal(),
    ],
    value: nativeToScVal(amount, { type: 'i128' }),
  };
}

describe('parsePaymentEvent', () => {
  it('parses a pay_usdc event', () => {
    const result = parsePaymentEvent(event());
    assert.deepEqual(result, {
      ok: true,
      payload: {
        txid: 'tx-1',
        paymentAsset: 'usdc_soroban',
        amountUsdc: '1.2500000',
        amountXlm: null,
        senderAddress: SENDER,
        orderId: ORDER_ID,
        eventSymbol: 'pay_usdc',
      },
    });
  });

  it('parses a pay_xlm event into the XLM amount', () => {
    const result = parsePaymentEvent(event({ symbol: 'pay_xlm', amount: 1n }));
    assert.equal(result.ok, true);
    assert.equal(result.payload.paymentAsset, 'xlm_soroban');
    assert.equal(result.payload.amountXlm, '0.0000001');
    assert.equal(result.payload.amountUsdc, null);
  });

  it('skips events with too few topics', () => {
    assert.deepEqual(parsePaymentEvent({ topic: [] }), { ok: false, kind: 'skip' });
    assert.deepEqual(parsePaymentEvent(undefined), { ok: false, kind: 'skip' });
  });

  it('reports an unknown symbol', () => {
    const result = parsePaymentEvent(event({ symbol: 'pay_btc' }));
    assert.deepEqual(result, { ok: false, kind: 'unknown_symbol', symbol: 'pay_btc' });
  });

  it('rejects zero and negative amounts', () => {
    for (const amount of [0n, -1n]) {
      assert.equal(parsePaymentEvent(event({ amount })).kind, 'parse_error');
    }
  });

  it('rejects an oversized or non-printable order id', () => {
    for (const orderId of ['a'.repeat(65), 'bad\u0001id']) {
      assert.equal(parsePaymentEvent(event({ orderId })).kind, 'parse_error');
    }
  });
});

describe('stroopsToDecimal', () => {
  it('keeps seven decimal places without floating point', () => {
    assert.equal(stroopsToDecimal(123_456_789_012_345_678n), '12345678901.2345678');
    assert.equal(stroopsToDecimal(0n), '0.0000000');
  });

  it('refuses non-bigint and negative input', () => {
    assert.throws(() => stroopsToDecimal(1), /expected bigint/);
    assert.throws(() => stroopsToDecimal(-1n), /negative/);
  });
});
