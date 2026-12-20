// Unit tests for dynamic Stellar/Soroban transaction fee estimation (#605).

require('../helpers/env');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_CONGESTION_MULTIPLIER,
  isNetworkCongested,
  calculateDynamicFee,
  estimateDynamicFee,
  estimateSorobanFee,
} = require('../../src/payments/fee-estimator');

function makeFeeStats(overrides = {}) {
  return {
    last_ledger_base_fee: '100',
    last_ledger_capacity_usage: '0.40',
    fee_charged: { p50: '100', p90: '100', max: '200' },
    max_fee: { p50: '100', p90: '200', max: '500' },
    ...overrides,
  };
}

describe('fee-estimator (#605)', () => {
  it('uses observed p90 without congestion multiplier when capacity is normal', () => {
    const stats = makeFeeStats({ last_ledger_capacity_usage: '0.30' });
    assert.equal(isNetworkCongested(stats), false);

    const est = calculateDynamicFee(stats, { opCount: 2 });
    assert.equal(est.source, 'horizon');
    assert.equal(est.congested, false);
    assert.equal(est.baseFeePerOp, 100);
    assert.equal(est.baseFeeTotal, 200);
    assert.equal(est.totalFee, 200);
    assert.equal(est.capped, false);
  });

  it('applies configurable 1.2x multiplier during high network congestion', () => {
    const stats = makeFeeStats({
      last_ledger_capacity_usage: '0.92',
      fee_charged: { p90: '500' },
    });
    assert.equal(isNetworkCongested(stats), true);
    assert.equal(DEFAULT_CONGESTION_MULTIPLIER, 1.2);

    const est = calculateDynamicFee(stats, { opCount: 1, congestionMultiplier: 1.2 });
    assert.equal(est.congested, true);
    assert.equal(est.baseFeePerOp, 600);
    assert.equal(est.totalFee, 600);
  });

  it('caps total fee at maxFeeCap during extreme network fee spikes', () => {
    const stats = makeFeeStats({
      last_ledger_capacity_usage: '1.00',
      fee_charged: { p90: '50000000' },
    });
    const est = calculateDynamicFee(stats, {
      opCount: 2,
      congestionMultiplier: 1.5,
      maxFeeCap: 5_000_000,
    });
    assert.equal(est.capped, true);
    assert.equal(est.totalFee, 5_000_000);
  });

  it('fetches live /fee_stats from Horizon and includes Soroban resourceFee', async () => {
    let requestedUrl = '';
    const mockFetch = async (url) => {
      requestedUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () =>
          makeFeeStats({
            last_ledger_capacity_usage: '0.85',
            fee_charged: { p90: '200' },
          }),
      };
    };

    const est = await estimateSorobanFee(150_000, {
      horizonUrl: 'https://horizon-testnet.stellar.org',
      fetch: /** @type {any} */ (mockFetch),
      congestionMultiplier: 1.2,
    });

    assert.equal(requestedUrl, 'https://horizon-testnet.stellar.org/fee_stats');
    assert.equal(est.source, 'horizon');
    assert.equal(est.congested, true);
    assert.equal(est.baseFeePerOp, 240);
    assert.equal(est.resourceFee, 150_000);
    assert.equal(est.totalFee, 150_240);
  });

  it('falls back safely when Horizon /fee_stats is unreachable or returns 5xx', async () => {
    const logs = [];
    const mockFetch = async () => ({ ok: false, status: 503, json: async () => ({}) });

    const est = await estimateDynamicFee({
      opCount: 3,
      fallbackBaseFee: 150,
      resourceFee: 10_000,
      fetch: /** @type {any} */ (mockFetch),
      log: (level, msg, fields) => logs.push({ level, msg, fields }),
    });

    assert.equal(est.source, 'fallback');
    assert.equal(est.baseFeePerOp, 150);
    assert.equal(est.baseFeeTotal, 450);
    assert.equal(est.totalFee, 10_450);
    assert.match(est.reason || '', /HTTP 503/);
    assert.equal(logs.length, 1);
  });
});
