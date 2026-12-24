// Enabled-merchants helper tests. Ensures the static catalog shape is
// correct and the helpers return only enabled rows.

require('../helpers/env');

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  listEnabledMerchants,
  getEnabledMerchant,
  isMerchantEnabled,
  invalidateMerchantCache,
  getMerchantCacheSize,
  _configureMerchantCache,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_MAX_CACHE_SIZE,
  ENABLED_MERCHANTS,
} = require('../../src/lib/enabled-merchants');
const { getMerchantCacheStats, resetMerchantCacheStats } = require('../../src/lib/stats');

describe('enabled-merchants', () => {
  it('exposes at least the Visa eReward card', () => {
    const list = listEnabledMerchants();
    assert.ok(list.length >= 1);
    const visa = list.find((m) => /visa/i.test(m.name));
    assert.ok(visa, 'expected a Visa merchant in the enabled list');
    assert.equal(visa.currency, 'USD');
    assert.ok(visa.min_amount > 0);
    assert.ok(visa.max_amount >= visa.min_amount);
  });

  it('every enabled merchant has the required fields', () => {
    for (const m of listEnabledMerchants()) {
      for (const field of [
        'id',
        'name',
        'logo_url',
        'card_image_url',
        'country',
        'currency',
        'min_amount',
        'max_amount',
        'redeem_location',
        'redeem_type',
        'enabled',
        'description',
      ]) {
        assert.ok(
          m[field] !== undefined && m[field] !== null && m[field] !== '',
          `merchant ${m.id} missing ${field}`,
        );
      }
    }
  });

  it('getEnabledMerchant returns the row for a valid id', () => {
    const first = ENABLED_MERCHANTS[0];
    const got = getEnabledMerchant(first.id);
    assert.equal(got.id, first.id);
  });

  it('getEnabledMerchant returns null for unknown id', () => {
    assert.equal(getEnabledMerchant('not-a-real-merchant'), null);
  });

  it('isMerchantEnabled distinguishes enabled from unknown', () => {
    const first = ENABLED_MERCHANTS[0];
    assert.equal(isMerchantEnabled(first.id), true);
    assert.equal(isMerchantEnabled('bogus'), false);
  });

  it('does not leak merchants flagged as disabled', () => {
    // If we ever mark one as enabled: false in the static list, it must
    // not appear in listEnabledMerchants.
    const disabledCount = ENABLED_MERCHANTS.filter((m) => !m.enabled).length;
    assert.equal(listEnabledMerchants().length, ENABLED_MERCHANTS.length - disabledCount);
  });
});

describe('enabled-merchants LRU cache (#602)', () => {
  const knownId = ENABLED_MERCHANTS[0].id;
  const realDateNow = Date.now;

  beforeEach(() => {
    _configureMerchantCache();
    resetMerchantCacheStats();
  });

  afterEach(() => {
    Date.now = realDateNow;
    _configureMerchantCache();
    resetMerchantCacheStats();
  });

  it('defaults to 5-minute TTL and 1000-entry max size', () => {
    assert.equal(DEFAULT_CACHE_TTL_MS, 5 * 60 * 1000);
    assert.equal(DEFAULT_MAX_CACHE_SIZE, 1000);
  });

  it('tracks cache misses and hits in stats.js for merchant lookups', () => {
    const first = getEnabledMerchant(knownId);
    assert.ok(first);
    assert.equal(first.id, knownId);
    assert.equal(getMerchantCacheStats().misses, 1);
    assert.equal(getMerchantCacheStats().hits, 0);

    const second = getEnabledMerchant(knownId);
    assert.deepEqual(second, first);
    assert.equal(isMerchantEnabled(knownId), true);
    assert.equal(getMerchantCacheStats().misses, 1);
    assert.equal(getMerchantCacheStats().hits, 2);
  });

  it('caches listEnabledMerchants and invalidates on invalidateMerchantCache()', () => {
    const list1 = listEnabledMerchants();
    assert.equal(list1.length, ENABLED_MERCHANTS.filter((m) => m.enabled).length);
    assert.equal(getMerchantCacheStats().misses, 1);

    const list2 = listEnabledMerchants();
    assert.equal(list2.length, list1.length);
    assert.equal(getMerchantCacheStats().hits, 1);

    invalidateMerchantCache(knownId);
    listEnabledMerchants();
    assert.equal(getMerchantCacheStats().misses, 2);
  });

  it('expires entries automatically after the configured TTL', () => {
    let now = 1_000_000;
    Date.now = () => now;
    _configureMerchantCache({ ttlMs: 5 * 60 * 1000 });

    getEnabledMerchant(knownId);
    assert.equal(getMerchantCacheStats().misses, 1);

    now += 4 * 60 * 1000;
    getEnabledMerchant(knownId);
    assert.equal(getMerchantCacheStats().hits, 1);

    now += 2 * 60 * 1000;
    getEnabledMerchant(knownId);
    assert.equal(getMerchantCacheStats().misses, 2);
  });

  it('evicts the least-recently-used entry when max cache size is reached', () => {
    _configureMerchantCache({ maxSize: 3 });

    getEnabledMerchant('m-1');
    getEnabledMerchant('m-2');
    getEnabledMerchant('m-3');
    assert.equal(getMerchantCacheSize(), 3);

    getEnabledMerchant('m-1'); // refresh m-1; m-2 is now LRU
    getEnabledMerchant('m-4'); // evicts m-2
    assert.equal(getMerchantCacheSize(), 3);

    const missesBefore = getMerchantCacheStats().misses;
    getEnabledMerchant('m-1');
    assert.equal(getMerchantCacheStats().misses, missesBefore);

    getEnabledMerchant('m-2');
    assert.equal(getMerchantCacheStats().misses, missesBefore + 1);
  });

  it('supports single-entry and full cache invalidation', () => {
    getEnabledMerchant(knownId);
    getEnabledMerchant('unknown-id');
    assert.equal(getMerchantCacheSize(), 2);

    invalidateMerchantCache(knownId);
    assert.equal(getMerchantCacheSize(), 1);

    invalidateMerchantCache();
    assert.equal(getMerchantCacheSize(), 0);
  });
});
