// Unit tests for the daily order volume / revenue stats feature (issue #1008).
//
// Covers:
//   1. computeDailyStats — aggregation, idempotency, fee calculation.
//   2. getDailyStats     — retrieval ordering and limit.
//   3. msUntilNext0005UTC — scheduler timing helper.

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { v4: uuidv4 } = require('uuid');

// Loads only the DB layer. test/helpers/app.js loads the whole Express app,
// which cannot start while src/routes/index.js mounts a missing cards router.
require('../helpers/env');
const db = require('../../src/db');

function resetDb() {
  db.exec(`DELETE FROM orders; DELETE FROM api_keys; DELETE FROM daily_stats;`);
}
const {
  computeDailyStats,
  getDailyStats,
  dailyStatsRecipients,
  formatDailyStatsEmail,
} = require('../../src/lib/stats');
const { _msUntilNext0005UTC } = require('../../src/jobs');

// ── helpers ──────────────────────────────────────────────────────────────────

function insertKey(id = uuidv4()) {
  db.prepare(`INSERT OR IGNORE INTO api_keys (id, key_hash) VALUES (?, ?)`).run(id, `h-${id}`);
  return id;
}

function insertOrder({
  id = uuidv4(),
  apiKeyId = null,
  status = 'delivered',
  amount = '10.00',
  date = '2026-11-21',
  paymentAsset = 'usdc',
  xlmAmount = null,
  cardNumber = null,
  fulfillmentStartedAt = null,
  updatedAt = `${date}T12:00:00Z`,
} = {}) {
  db.prepare(
    `INSERT INTO orders (id, api_key_id, status, amount_usdc, created_at, updated_at,
                         payment_asset, payment_xlm_amount, card_number, fulfillment_started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    apiKeyId,
    status,
    amount,
    `${date}T12:00:00Z`,
    updatedAt,
    paymentAsset,
    xlmAmount,
    cardNumber,
    fulfillmentStartedAt,
  );
  return id;
}

// ── computeDailyStats ────────────────────────────────────────────────────────

describe('computeDailyStats', () => {
  beforeEach(() => resetDb());

  it('returns zero counts when no orders exist for the date', () => {
    const result = computeDailyStats('2026-11-21');
    assert.equal(result.date, '2026-11-21');
    assert.equal(result.total_orders, 0);
    assert.equal(parseFloat(result.total_volume), 0);
    assert.equal(parseFloat(result.total_fees), 0);
  });

  it('counts all orders for the date regardless of status', () => {
    const keyId = insertKey();
    insertOrder({ apiKeyId: keyId, status: 'delivered', amount: '20.00', date: '2026-11-21' });
    insertOrder({ apiKeyId: keyId, status: 'failed',    amount: '5.00',  date: '2026-11-21' });
    const result = computeDailyStats('2026-11-21');
    assert.equal(result.total_orders, 2);
  });

  it('only sums delivered orders into volume', () => {
    const keyId = insertKey();
    insertOrder({ apiKeyId: keyId, status: 'delivered', amount: '100.00', date: '2026-11-21' });
    insertOrder({ apiKeyId: keyId, status: 'failed',    amount: '50.00',  date: '2026-11-21' });
    insertOrder({ apiKeyId: keyId, status: 'expired',   amount: '25.00',  date: '2026-11-21' });
    const result = computeDailyStats('2026-11-21');
    assert.equal(parseFloat(result.total_volume), 100.0);
  });

  it('computes fees as 1% of delivered volume by default', () => {
    const keyId = insertKey();
    insertOrder({ apiKeyId: keyId, status: 'delivered', amount: '200.00', date: '2026-11-21' });
    const result = computeDailyStats('2026-11-21');
    assert.equal(parseFloat(result.total_fees), 2.0);
  });

  it('persists result to daily_stats table', () => {
    const keyId = insertKey();
    insertOrder({ apiKeyId: keyId, status: 'delivered', amount: '50.00', date: '2026-11-21' });
    computeDailyStats('2026-11-21');
    const row = /** @type {any} */ (
      db.prepare(`SELECT * FROM daily_stats WHERE date = '2026-11-21'`).get()
    );
    assert.ok(row, 'row must be persisted');
    assert.equal(row.total_orders, 1);
    assert.equal(parseFloat(row.total_volume), 50.0);
  });

  it('is idempotent — re-running overwrites without duplicating', () => {
    const keyId = insertKey();
    insertOrder({ apiKeyId: keyId, status: 'delivered', amount: '30.00', date: '2026-11-21' });
    computeDailyStats('2026-11-21');
    computeDailyStats('2026-11-21');
    const count = /** @type {any} */ (
      db.prepare(`SELECT COUNT(*) AS n FROM daily_stats WHERE date = '2026-11-21'`).get()
    );
    assert.equal(count.n, 1, 'must have exactly one row after re-run');
  });

  it('does not mix orders from different dates', () => {
    const keyId = insertKey();
    insertOrder({ apiKeyId: keyId, status: 'delivered', amount: '10.00', date: '2026-11-20' });
    insertOrder({ apiKeyId: keyId, status: 'delivered', amount: '20.00', date: '2026-11-21' });
    const result = computeDailyStats('2026-11-21');
    assert.equal(parseFloat(result.total_volume), 20.0);
    assert.equal(result.total_orders, 1);
  });
});

// ── getDailyStats ─────────────────────────────────────────────────────────────

describe('getDailyStats', () => {
  beforeEach(() => resetDb());

  it('returns rows ordered newest date first', () => {
    computeDailyStats('2026-11-19');
    computeDailyStats('2026-11-21');
    computeDailyStats('2026-11-20');
    const rows = getDailyStats();
    assert.equal(rows[0].date, '2026-11-21');
    assert.equal(rows[1].date, '2026-11-20');
    assert.equal(rows[2].date, '2026-11-19');
  });

  it('respects the limit parameter', () => {
    for (let i = 1; i <= 5; i++) {
      computeDailyStats(`2026-11-${String(i).padStart(2, '0')}`);
    }
    const rows = getDailyStats(3);
    assert.equal(rows.length, 3);
  });

  it('returns an empty array when no stats have been computed', () => {
    assert.deepEqual(getDailyStats(), []);
  });
});

// ── msUntilNext0005UTC ────────────────────────────────────────────────────────

describe('_msUntilNext0005UTC', () => {
  it('returns positive ms when called before 00:05 UTC today', () => {
    // 2026-11-22 00:00:00 UTC — 00:05 is still 5 min away
    const now = Date.UTC(2026, 10, 22, 0, 0, 0);
    const ms = _msUntilNext0005UTC(now);
    assert.equal(ms, 5 * 60 * 1000);
  });

  it('targets the NEXT day when called after 00:05 UTC', () => {
    // 2026-11-22 01:00:00 UTC — next 00:05 is tomorrow
    const now = Date.UTC(2026, 10, 22, 1, 0, 0);
    const ms = _msUntilNext0005UTC(now);
    const expected = Date.UTC(2026, 10, 23, 0, 5, 0) - now;
    assert.equal(ms, expected);
  });

  it('always returns a positive delay', () => {
    const ms = _msUntilNext0005UTC(Date.now());
    assert.ok(ms > 0, `expected positive delay, got ${ms}`);
    assert.ok(ms <= 24 * 60 * 60 * 1000, 'delay must not exceed 24 h');
  });
});

// ── daily summary metrics (issue #631) ───────────────────────────────────────

describe('computeDailyStats — summary metrics (#631)', () => {
  beforeEach(() => resetDb());

  it('sums XLM volume from delivered XLM orders only, including xlm_soroban', () => {
    insertOrder({ status: 'delivered', paymentAsset: 'xlm', xlmAmount: '100.5000000', date: '2026-11-21' });
    insertOrder({ status: 'delivered', paymentAsset: 'xlm_soroban', xlmAmount: '20.0000000', date: '2026-11-21' });
    insertOrder({ status: 'delivered', paymentAsset: 'usdc', xlmAmount: null, date: '2026-11-21' });
    insertOrder({ status: 'failed', paymentAsset: 'xlm', xlmAmount: '999.0000000', date: '2026-11-21' });
    const result = computeDailyStats('2026-11-21');
    assert.equal(parseFloat(result.total_xlm_volume), 120.5);
  });

  it('counts delivered, failed and refunded orders separately', () => {
    insertOrder({ status: 'delivered', date: '2026-11-21' });
    insertOrder({ status: 'delivered', date: '2026-11-21' });
    insertOrder({ status: 'failed', date: '2026-11-21' });
    insertOrder({ status: 'refunded', date: '2026-11-21' });
    insertOrder({ status: 'expired', date: '2026-11-21' });
    const result = computeDailyStats('2026-11-21');
    assert.equal(result.delivered_count, 2);
    assert.equal(result.failed_count, 1);
    assert.equal(result.refund_count, 1);
    assert.equal(result.total_orders, 5);
  });

  it('counts a card only when a delivered order has one issued', () => {
    insertOrder({ status: 'delivered', cardNumber: '4111111111111111', date: '2026-11-21' });
    insertOrder({ status: 'delivered', cardNumber: null, date: '2026-11-21' });
    insertOrder({ status: 'failed', cardNumber: '4000000000000002', date: '2026-11-21' });
    const result = computeDailyStats('2026-11-21');
    assert.equal(result.card_count, 1);
  });

  it('averages fulfillment latency over delivered orders that have a start time', () => {
    insertOrder({
      status: 'delivered',
      fulfillmentStartedAt: '2026-11-21T11:00:00Z',
      updatedAt: '2026-11-21T12:00:00Z', // 3600 s
      date: '2026-11-21',
    });
    insertOrder({
      status: 'delivered',
      fulfillmentStartedAt: '2026-11-21T11:30:00Z',
      updatedAt: '2026-11-21T12:00:00Z', // 1800 s
      date: '2026-11-21',
    });
    // Failed orders and orders with no start time must not affect latency.
    insertOrder({
      status: 'failed',
      fulfillmentStartedAt: '2026-11-21T00:00:00Z',
      updatedAt: '2026-11-21T12:00:00Z',
      date: '2026-11-21',
    });
    insertOrder({ status: 'delivered', fulfillmentStartedAt: null, date: '2026-11-21' });
    const result = computeDailyStats('2026-11-21');
    assert.equal(result.avg_fulfillment_seconds, 2700);
  });

  it('returns a NULL latency when no delivered order has a start time', () => {
    insertOrder({ status: 'failed', date: '2026-11-21' });
    const result = computeDailyStats('2026-11-21');
    assert.equal(result.avg_fulfillment_seconds, null);
  });

  it('returns zero for every new counter on an empty day', () => {
    const result = computeDailyStats('2026-11-21');
    assert.equal(result.delivered_count, 0);
    assert.equal(result.failed_count, 0);
    assert.equal(result.refund_count, 0);
    assert.equal(result.card_count, 0);
    assert.equal(parseFloat(result.total_xlm_volume), 0);
    assert.equal(result.avg_fulfillment_seconds, null);
  });

  it('persists the new columns and overwrites them on re-run', () => {
    insertOrder({ status: 'delivered', paymentAsset: 'xlm', xlmAmount: '5.0000000', date: '2026-11-21' });
    computeDailyStats('2026-11-21');
    insertOrder({ status: 'failed', date: '2026-11-21' });
    computeDailyStats('2026-11-21');
    const row = /** @type {any} */ (
      db.prepare(`SELECT * FROM daily_stats WHERE date = '2026-11-21'`).get()
    );
    assert.equal(row.failed_count, 1);
    assert.equal(parseFloat(row.total_xlm_volume), 5);
    const n = /** @type {any} */ (
      db.prepare(`SELECT COUNT(*) AS n FROM daily_stats WHERE date = '2026-11-21'`).get()
    );
    assert.equal(n.n, 1);
  });

  it('migration 36 adds the summary columns to daily_stats', () => {
    const cols = db.prepare(`PRAGMA table_info(daily_stats)`).all().map((c) => c.name);
    for (const c of [
      'total_xlm_volume',
      'delivered_count',
      'failed_count',
      'refund_count',
      'card_count',
      'avg_fulfillment_seconds',
    ]) {
      assert.ok(cols.includes(c), `missing column ${c}`);
    }
  });
});

describe('dailyStatsRecipients', () => {
  it('splits DAILY_STATS_EMAIL_TO on commas and trims whitespace', () => {
    assert.deepEqual(
      dailyStatsRecipients({ DAILY_STATS_EMAIL_TO: ' a@x.io , b@x.io,,' }),
      ['a@x.io', 'b@x.io'],
    );
  });

  it('falls back to the platform owner when DAILY_STATS_EMAIL_TO is unset', () => {
    assert.deepEqual(
      dailyStatsRecipients({ CARDS402_PLATFORM_OWNER_EMAIL: 'owner@x.io' }),
      ['owner@x.io'],
    );
  });

  it('prefers DAILY_STATS_EMAIL_TO over the platform owner', () => {
    assert.deepEqual(
      dailyStatsRecipients({
        DAILY_STATS_EMAIL_TO: 'ops@x.io',
        CARDS402_PLATFORM_OWNER_EMAIL: 'owner@x.io',
      }),
      ['ops@x.io'],
    );
  });

  it('returns an empty list when nothing is configured', () => {
    assert.deepEqual(dailyStatsRecipients({}), []);
    assert.deepEqual(dailyStatsRecipients({ DAILY_STATS_EMAIL_TO: ' , ' }), []);
  });
});

describe('formatDailyStatsEmail', () => {
  const base = {
    date: '2026-11-21',
    total_orders: 7,
    total_volume: '120.000000',
    total_fees: '1.200000',
    total_xlm_volume: '50.0000000',
    delivered_count: 4,
    failed_count: 2,
    refund_count: 1,
    card_count: 3,
    avg_fulfillment_seconds: 900,
  };

  it('puts the date in the subject and every metric in the body', () => {
    const { subject, body } = formatDailyStatsEmail(base);
    assert.equal(subject, 'stellar_card daily summary 2026-11-21');
    assert.match(body, /Orders: 7/);
    assert.match(body, /Delivered: 4/);
    assert.match(body, /Failed: 2/);
    assert.match(body, /Refunded: 1/);
    assert.match(body, /Cards issued: 3/);
    assert.match(body, /USDC volume: 120\.000000/);
    assert.match(body, /XLM volume: 50\.0000000/);
    assert.match(body, /Average fulfillment latency: 900s/);
  });

  it('shows n/a instead of a number when there is no latency sample', () => {
    const { body } = formatDailyStatsEmail({ ...base, avg_fulfillment_seconds: null });
    assert.match(body, /Average fulfillment latency: n\/a/);
  });
});
