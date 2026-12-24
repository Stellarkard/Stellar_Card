// @ts-check
// Dynamic Stellar/Soroban transaction fee estimator (#605).
//
// Builds on `stellar-fee.js` to estimate both the dynamic per-operation base
// fee (using Horizon `/fee_stats` and a configurable congestion multiplier,
// default 1.2x during elevated ledger utilization) and optional Soroban
// resource fees, always bounded by a hard maximum fee cap and degrading to a
// safe fallback fee whenever Horizon is unreachable.

const {
  DEFAULT_BASE_FEE,
  DEFAULT_MAX_FEE_CAP,
  DEFAULT_TIMEOUT_MS,
  horizonBase,
  percentileFeePerOp,
} = require('./stellar-fee');
const { log } = require('../lib/logger');

/**
 * Coerce a value to a positive finite number, or null.
 * @param {unknown} value
 * @returns {number | null}
 */
function toPositiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Clamp operation count to an integer >= 1.
 * @param {unknown} opCount
 * @returns {number}
 */
function clampOpCount(opCount) {
  const n = Number(opCount);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.trunc(n);
}

const DEFAULT_CONGESTION_MULTIPLIER = 1.2;
const DEFAULT_CONGESTION_CAPACITY_THRESHOLD = 0.7;

/**
 * @typedef {Object} DynamicFeeEstimate
 * @property {number} baseFeePerOp  recommended base fee per operation (stroops)
 * @property {number} baseFeeTotal  total base fee across all operations (stroops)
 * @property {number} resourceFee   Soroban resource fee included (stroops)
 * @property {number} totalFee      final capped transaction fee (stroops)
 * @property {number} opCount       operation count
 * @property {boolean} congested    whether Horizon reported elevated ledger capacity
 * @property {boolean} capped       whether `maxFeeCap` clipped the fee
 * @property {'horizon'|'fallback'} source
 * @property {string|null} reason   fallback reason when `source === 'fallback'`
 */

/**
 * Determine whether Horizon `/fee_stats` indicates high network congestion
 * based on `last_ledger_capacity_usage` or `p90 > base_fee`.
 * @param {any} stats
 * @param {number} [capacityThreshold]
 * @returns {boolean}
 */
function isNetworkCongested(stats, capacityThreshold = DEFAULT_CONGESTION_CAPACITY_THRESHOLD) {
  if (!stats || typeof stats !== 'object') return false;
  const usage = Number(stats.last_ledger_capacity_usage);
  if (Number.isFinite(usage) && usage >= capacityThreshold) return true;
  const p90 = percentileFeePerOp(stats, 'p90');
  const baseline = toPositiveNumber(stats.last_ledger_base_fee) ?? DEFAULT_BASE_FEE;
  return p90 !== null && p90 > baseline;
}

/**
 * Pure calculation turning a `/fee_stats` payload + optional Soroban resource
 * fee into a capped {@link DynamicFeeEstimate}.
 * @param {any} stats
 * @param {{
 *   opCount?: number,
 *   congestionMultiplier?: number,
 *   maxFeeCap?: number,
 *   fallbackBaseFee?: number,
 *   resourceFee?: number,
 *   capacityThreshold?: number,
 * }} [opts]
 * @returns {DynamicFeeEstimate}
 */
function calculateDynamicFee(stats, opts = {}) {
  const opCount = clampOpCount(opts.opCount ?? 1);
  const multiplier = toPositiveNumber(opts.congestionMultiplier) ?? DEFAULT_CONGESTION_MULTIPLIER;
  const maxFeeCap = toPositiveNumber(opts.maxFeeCap) ?? DEFAULT_MAX_FEE_CAP;
  const fallbackBaseFee = Math.ceil(toPositiveNumber(opts.fallbackBaseFee) ?? DEFAULT_BASE_FEE);
  const resourceFeeRaw = Number(opts.resourceFee ?? 0);
  const resourceFee =
    Number.isFinite(resourceFeeRaw) && resourceFeeRaw > 0 ? Math.ceil(resourceFeeRaw) : 0;

  const observed = percentileFeePerOp(stats, 'p90');
  if (observed === null) {
    const uncapped = opCount * fallbackBaseFee + resourceFee;
    const totalFee = Math.min(uncapped, maxFeeCap);
    return {
      baseFeePerOp: fallbackBaseFee,
      baseFeeTotal: opCount * fallbackBaseFee,
      resourceFee,
      totalFee,
      opCount,
      congested: false,
      capped: totalFee < uncapped,
      source: 'fallback',
      reason: 'fee_stats_unusable',
    };
  }

  const congested = isNetworkCongested(stats, opts.capacityThreshold);
  const appliedMultiplier = congested ? multiplier : 1;
  const baseFeePerOp = Math.ceil(observed * appliedMultiplier);
  const baseFeeTotal = baseFeePerOp * opCount;
  const uncapped = baseFeeTotal + resourceFee;
  const totalFee = Math.min(uncapped, maxFeeCap);

  return {
    baseFeePerOp,
    baseFeeTotal,
    resourceFee,
    totalFee,
    opCount,
    congested,
    capped: totalFee < uncapped,
    source: 'horizon',
    reason: null,
  };
}

/**
 * Fetch live Horizon `/fee_stats` and compute a dynamic, capped Stellar/Soroban
 * transaction fee estimate. Never throws — falls back safely if Horizon is
 * unreachable or times out.
 *
 * @param {{
 *   opCount?: number,
 *   congestionMultiplier?: number,
 *   maxFeeCap?: number,
 *   fallbackBaseFee?: number,
 *   resourceFee?: number,
 *   capacityThreshold?: number,
 *   horizonUrl?: string,
 *   timeoutMs?: number,
 *   fetch?: typeof fetch,
 *   log?: (level: string, message: string, fields?: Record<string, unknown>) => void,
 * }} [opts]
 * @returns {Promise<DynamicFeeEstimate>}
 */
async function estimateDynamicFee(opts = {}) {
  const doFetch = opts.fetch || fetch;
  const logFn = opts.log || log;
  const baseUrl = opts.horizonUrl || horizonBase();
  const timeoutMs = toPositiveNumber(opts.timeoutMs) ?? DEFAULT_TIMEOUT_MS;

  try {
    const res = await doFetch(`${baseUrl}/fee_stats`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Horizon /fee_stats returned HTTP ${res.status}`);
    }
    const stats = await res.json();
    return calculateDynamicFee(stats, opts);
  } catch (err) {
    const opCount = clampOpCount(opts.opCount ?? 1);
    const maxFeeCap = toPositiveNumber(opts.maxFeeCap) ?? DEFAULT_MAX_FEE_CAP;
    const fallbackBaseFee = Math.ceil(toPositiveNumber(opts.fallbackBaseFee) ?? DEFAULT_BASE_FEE);
    const resourceFeeRaw = Number(opts.resourceFee ?? 0);
    const resourceFee =
      Number.isFinite(resourceFeeRaw) && resourceFeeRaw > 0 ? Math.ceil(resourceFeeRaw) : 0;
    const uncapped = opCount * fallbackBaseFee + resourceFee;
    const totalFee = Math.min(uncapped, maxFeeCap);

    logFn('warn', 'stellar.fee_estimator_fallback', {
      reason: err instanceof Error ? err.message : String(err),
      op_count: opCount,
      fallback_fee: totalFee,
    });

    return {
      baseFeePerOp: fallbackBaseFee,
      baseFeeTotal: opCount * fallbackBaseFee,
      resourceFee,
      totalFee,
      opCount,
      congested: false,
      capped: totalFee < uncapped,
      source: 'fallback',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Convenience wrapper for Soroban contract invocations combining dynamic
 * Horizon base fee with the simulated Soroban `resourceFee`.
 *
 * @param {number} resourceFee  simulated Soroban resource fee in stroops
 * @param {Parameters<typeof estimateDynamicFee>[0]} [opts]
 * @returns {Promise<DynamicFeeEstimate>}
 */
async function estimateSorobanFee(resourceFee, opts = {}) {
  return estimateDynamicFee({ ...opts, resourceFee });
}

module.exports = {
  DEFAULT_CONGESTION_MULTIPLIER,
  DEFAULT_CONGESTION_CAPACITY_THRESHOLD,
  isNetworkCongested,
  calculateDynamicFee,
  estimateDynamicFee,
  estimateSorobanFee,
};
