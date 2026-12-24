// @ts-check
// Enabled-merchants catalog with bounded in-memory LRU cache + TTL (#602).
// We deliberately expose only the gift-card products stellar_card has
// onboarded (currently just the Visa eReward card). Lookups are backed by
// an O(1) Map-based LRU cache (max 1000 entries, 5-minute TTL) with hit/miss
// metrics recorded in src/lib/stats.js and explicit admin invalidation.

const { recordMerchantCacheHit, recordMerchantCacheMiss } = require('./stats');

/**
 * @typedef {Object} EnabledMerchant
 * @property {string} id                 upstream merchant id (maps to CTX_MERCHANT_ID)
 * @property {string} name
 * @property {string} logo_url
 * @property {string} card_image_url
 * @property {string} country
 * @property {string} currency
 * @property {number} min_amount
 * @property {number} max_amount
 * @property {'online' | 'in_store' | 'both'} redeem_location
 * @property {'barcode' | 'code' | 'link'} redeem_type
 * @property {boolean} enabled
 * @property {string} description
 */

/** @type {EnabledMerchant[]} */
const ENABLED_MERCHANTS = [
  {
    id: 'a6c7a007-016b-4f90-9180-0a173cfeaf57',
    name: 'Visa® eReward Card',
    logo_url: 'https://ctx-spend.s3.us-west-2.amazonaws.com/0/visa-ereward-logo',
    card_image_url: 'https://ctx-spend.s3.us-west-2.amazonaws.com/0/visa-ereward-card',
    country: 'US',
    currency: 'USD',
    min_amount: 5,
    max_amount: 500,
    redeem_location: 'online',
    redeem_type: 'link',
    enabled: true,
    description:
      'General-purpose Visa virtual card accepted anywhere Visa is. Issued instantly after payment.',
  },
];

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MAX_CACHE_SIZE = 1000;
const LIST_CACHE_KEY = '__enabled_merchants_list__';

let _cacheTtlMs = DEFAULT_CACHE_TTL_MS;
let _maxCacheSize = DEFAULT_MAX_CACHE_SIZE;

/** @type {Map<string, { value: any, expiresAt: number }>} */
const _lruCache = new Map();

/**
 * Read a cached entry, refreshing its LRU recency on hit and evicting it
 * immediately if expired.
 * @param {string} key
 * @returns {{ hit: true, value: any } | { hit: false }}
 */
function cacheGet(key) {
  const entry = _lruCache.get(key);
  if (!entry) return { hit: false };
  if (Date.now() >= entry.expiresAt) {
    _lruCache.delete(key);
    return { hit: false };
  }
  // Refresh recency (Map preserves insertion order; delete + set moves to MRU).
  _lruCache.delete(key);
  _lruCache.set(key, entry);
  return { hit: true, value: entry.value };
}

/**
 * Insert or update an entry in the LRU cache, evicting the least-recently-used
 * item if the size ceiling is reached.
 * @param {string} key
 * @param {any} value
 */
function cacheSet(key, value) {
  if (_lruCache.has(key)) {
    _lruCache.delete(key);
  } else if (_lruCache.size >= _maxCacheSize) {
    const oldestKey = _lruCache.keys().next().value;
    if (oldestKey !== undefined) {
      _lruCache.delete(oldestKey);
    }
  }
  _lruCache.set(key, { value, expiresAt: Date.now() + _cacheTtlMs });
}

function listEnabledMerchants() {
  const cached = cacheGet(LIST_CACHE_KEY);
  if (cached.hit) {
    recordMerchantCacheHit();
    return cached.value;
  }
  recordMerchantCacheMiss();
  const list = ENABLED_MERCHANTS.filter((m) => m.enabled);
  cacheSet(LIST_CACHE_KEY, list);
  return list;
}

/**
 * @param {string} id
 * @returns {EnabledMerchant | null}
 */
function getEnabledMerchant(id) {
  const key = String(id);
  const cached = cacheGet(key);
  if (cached.hit) {
    recordMerchantCacheHit();
    return cached.value;
  }
  recordMerchantCacheMiss();
  const merchant = ENABLED_MERCHANTS.find((m) => m.id === id && m.enabled) || null;
  cacheSet(key, merchant);
  return merchant;
}

/**
 * @param {string} id
 */
function isMerchantEnabled(id) {
  return getEnabledMerchant(id) !== null;
}

/**
 * Manually invalidate a single merchant entry (plus the list cache), or clear
 * the entire merchant LRU cache when `merchantId` is omitted.
 * @param {string} [merchantId]
 */
function invalidateMerchantCache(merchantId) {
  if (merchantId !== undefined && merchantId !== null && String(merchantId).length > 0) {
    _lruCache.delete(String(merchantId));
    _lruCache.delete(LIST_CACHE_KEY);
  } else {
    _lruCache.clear();
  }
}

/**
 * Current number of entries stored in the merchant LRU cache.
 * @returns {number}
 */
function getMerchantCacheSize() {
  return _lruCache.size;
}

/**
 * Test helper to override TTL / max size without mutating module defaults permanently.
 * @param {{ ttlMs?: number, maxSize?: number }} [opts]
 */
function _configureMerchantCache(opts = {}) {
  _cacheTtlMs =
    typeof opts.ttlMs === 'number' && opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_CACHE_TTL_MS;
  _maxCacheSize =
    typeof opts.maxSize === 'number' && opts.maxSize > 0 ? opts.maxSize : DEFAULT_MAX_CACHE_SIZE;
  _lruCache.clear();
}

module.exports = {
  ENABLED_MERCHANTS,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_MAX_CACHE_SIZE,
  listEnabledMerchants,
  getEnabledMerchant,
  isMerchantEnabled,
  invalidateMerchantCache,
  getMerchantCacheSize,
  _configureMerchantCache,
};
