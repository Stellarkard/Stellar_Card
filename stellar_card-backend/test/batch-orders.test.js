// Unit and integration tests for batch order creation (#613).
//
// Covers:
//   - Envelope validation (non-array, empty array, > MAX_BATCH_ORDERS)
//   - Parallel per-order validation (amount, webhook_url SSRF, metadata, MCC)
//   - Exact integer-cents batch spend-limit & daily policy limit enforcement
//   - Per-order policy blocking, suspension, missing key, approval threshold, sandbox mode
//   - True SQLite transaction rollback on mid-batch DB failure
//   - HTTP integration tests against POST /v1/orders/batch

require('./helpers/env');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { v4: uuidv4 } = require('uuid');
const {
  createBatchOrders,
  validateBatchOrderItem,
  MAX_BATCH_ORDERS,
} = require('../src/orders/core');

// Build an isolated in-memory SQLite database matching the columns used by
// createBatchOrders, approval_requests, and policy_decisions.
function createMemoryDb() {
  const mem = new Database(':memory:');
  mem.pragma('foreign_keys = ON');
  mem.exec(`
    CREATE TABLE api_keys (
      id                                TEXT PRIMARY KEY,
      key_hash                          TEXT NOT NULL UNIQUE,
      label                             TEXT,
      spend_limit_usdc                  TEXT,
      total_spent_usdc                  TEXT NOT NULL DEFAULT '0',
      enabled                           INTEGER NOT NULL DEFAULT 1,
      suspended                         INTEGER NOT NULL DEFAULT 0,
      mode                              TEXT NOT NULL DEFAULT 'live',
      policy_daily_limit_usdc           TEXT,
      policy_single_tx_limit_usdc       TEXT,
      policy_require_approval_above_usdc TEXT,
      policy_allowed_hours              TEXT,
      policy_allowed_days               TEXT,
      created_at                        TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE orders (
      id                  TEXT PRIMARY KEY,
      status              TEXT NOT NULL DEFAULT 'pending_payment',
      amount_usdc         TEXT NOT NULL,
      expected_xlm_amount TEXT,
      api_key_id          TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
      webhook_url         TEXT,
      metadata            TEXT,
      vcc_payment_json    TEXT,
      request_id          TEXT,
      source              TEXT NOT NULL DEFAULT 'v1_orders',
      card_number         TEXT,
      card_cvv            TEXT,
      card_expiry         TEXT,
      card_brand          TEXT,
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE approval_requests (
      id            TEXT PRIMARY KEY,
      api_key_id    TEXT NOT NULL,
      order_id      TEXT NOT NULL,
      amount_usdc   TEXT NOT NULL,
      agent_note    TEXT,
      status        TEXT NOT NULL DEFAULT 'pending',
      requested_at  TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at    TEXT NOT NULL
    );

    CREATE TABLE policy_decisions (
      id          TEXT PRIMARY KEY,
      api_key_id  TEXT NOT NULL,
      order_id    TEXT,
      decision    TEXT NOT NULL,
      rule        TEXT NOT NULL,
      reason      TEXT NOT NULL,
      amount_usdc TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  return mem;
}

function insertKey(mem, overrides = {}) {
  const id = overrides.id || uuidv4();
  mem
    .prepare(
      `INSERT INTO api_keys (
         id, key_hash, label, spend_limit_usdc, total_spent_usdc,
         enabled, suspended, mode, policy_daily_limit_usdc,
         policy_single_tx_limit_usdc, policy_require_approval_above_usdc
       ) VALUES (
         @id, @key_hash, @label, @spend_limit_usdc, @total_spent_usdc,
         @enabled, @suspended, @mode, @policy_daily_limit_usdc,
         @policy_single_tx_limit_usdc, @policy_require_approval_above_usdc
       )`,
    )
    .run({
      id,
      key_hash: overrides.key_hash || `hash_${id}`,
      label: overrides.label ?? 'batch-test',
      spend_limit_usdc: overrides.spend_limit_usdc ?? null,
      total_spent_usdc: overrides.total_spent_usdc ?? '0',
      enabled: overrides.enabled ?? 1,
      suspended: overrides.suspended ?? 0,
      mode: overrides.mode ?? 'live',
      policy_daily_limit_usdc: overrides.policy_daily_limit_usdc ?? null,
      policy_single_tx_limit_usdc: overrides.policy_single_tx_limit_usdc ?? null,
      policy_require_approval_above_usdc: overrides.policy_require_approval_above_usdc ?? null,
    });
  return id;
}

function makePolicyStub(mem, { blockedMccs = new Set(['7995', '5967']) } = {}) {
  return (apiKeyId, amountUsdc, opts = {}) => {
    const key = mem.prepare(`SELECT * FROM api_keys WHERE id = ?`).get(apiKeyId);
    if (!key) return { decision: 'blocked', rule: 'key_not_found', reason: 'API key not found' };
    if (opts.mcc !== undefined && opts.mcc !== null) {
      if (!/^\d{4}$/.test(String(opts.mcc))) {
        return {
          decision: 'blocked',
          rule: 'invalid_mcc',
          reason: `Merchant category must be a 4-digit code (got: ${opts.mcc}).`,
        };
      }
      if (blockedMccs.has(String(opts.mcc))) {
        return {
          decision: 'blocked',
          rule: 'blocked_mcc',
          reason: `Merchant category ${opts.mcc} is blocked by organisation policy.`,
        };
      }
    }
    if (key.suspended) {
      return {
        decision: 'blocked',
        rule: 'suspended',
        reason: 'This agent is suspended by the account owner.',
      };
    }
    const amount = parseFloat(amountUsdc);
    if (key.policy_single_tx_limit_usdc !== null) {
      const cap = parseFloat(key.policy_single_tx_limit_usdc);
      if (amount > cap) {
        return {
          decision: 'blocked',
          rule: 'single_tx_hard_cap',
          reason: `Transaction $${amount.toFixed(2)} exceeds the per-transaction hard cap of $${cap.toFixed(2)}.`,
        };
      }
    }
    if (key.policy_require_approval_above_usdc !== null) {
      const threshold = parseFloat(key.policy_require_approval_above_usdc);
      if (amount > threshold) {
        return {
          decision: 'pending_approval',
          rule: 'approval_threshold',
          reason: `Transaction of $${amount.toFixed(2)} requires owner approval (threshold: $${threshold.toFixed(2)}).`,
        };
      }
    }
    return {
      decision: 'approved',
      rule: 'all_checks_passed',
      reason: 'Transaction approved by policy.',
    };
  };
}

function makeDecisionLogger(mem) {
  return (apiKeyId, orderId, amountUsdc, decision, rule, reason) => {
    mem
      .prepare(
        `INSERT INTO policy_decisions (id, api_key_id, order_id, decision, rule, reason, amount_usdc)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(uuidv4(), apiKeyId, orderId || null, decision, rule, reason, amountUsdc || null);
    return { decision, rule, reason };
  };
}

// ── Unit tests ──────────────────────────────────────────────────────────────

describe('validateBatchOrderItem (unit)', () => {
  const safeUrl = async () => true;

  it('accepts a valid order spec with optional fields', async () => {
    const res = await validateBatchOrderItem(
      {
        amount_usdc: ' 25.50 ',
        webhook_url: 'https://example.com/hook',
        metadata: { ref: 'abc' },
        mcc: '5411',
        note: 'lunch card',
      },
      2,
      { validateUrl: safeUrl },
    );
    assert.equal(res.ok, true);
    assert.equal(res.value.index, 2);
    assert.equal(res.value.amountCents, 2550);
    assert.equal(res.value.webhookUrl, 'https://example.com/hook');
    assert.equal(res.value.mcc, '5411');
    assert.equal(res.value.note, 'lunch card');
  });

  it('rejects non-object items', async () => {
    for (const bad of [null, '10.00', 42, []]) {
      const res = await validateBatchOrderItem(bad, 0, { validateUrl: safeUrl });
      assert.equal(res.ok, false);
      assert.equal(res.errors[0].error, 'invalid_order');
    }
  });

  it('rejects circular metadata and oversized metadata', async () => {
    const circular = {};
    circular.self = circular;
    const cRes = await validateBatchOrderItem(
      { amount_usdc: '10.00', metadata: circular },
      0,
      { validateUrl: safeUrl },
    );
    assert.equal(cRes.ok, false);
    assert.equal(cRes.errors[0].field, 'metadata');

    const huge = { blob: 'x'.repeat(9000) };
    const hRes = await validateBatchOrderItem(
      { amount_usdc: '10.00', metadata: huge },
      1,
      { validateUrl: safeUrl },
    );
    assert.equal(hRes.ok, false);
    assert.equal(hRes.errors[0].field, 'metadata');
  });
});

describe('createBatchOrders (unit)', () => {
  let mem;
  let keyId;
  let deps;

  beforeEach(() => {
    mem = createMemoryDb();
    keyId = insertKey(mem);
    deps = {
      database: mem,
      validateUrl: async () => true,
      quoteXlm: async (amt) => (parseFloat(amt) * 6.5).toFixed(7),
      checkOrderPolicy: makePolicyStub(mem),
      logPolicyDecision: makeDecisionLogger(mem),
      sealCardFn: (card) => ({ ...card }),
    };
  });

  it('rejects non-array, empty, and oversized (>50) batches', async () => {
    const notArray = await createBatchOrders({ apiKeyId: keyId, orders: 'bad', deps });
    assert.equal(notArray.ok, false);
    assert.equal(notArray.status, 400);
    assert.equal(notArray.error, 'invalid_batch');

    const empty = await createBatchOrders({ apiKeyId: keyId, orders: [], deps });
    assert.equal(empty.ok, false);
    assert.equal(empty.status, 400);
    assert.equal(empty.error, 'invalid_batch');

    const tooMany = Array.from({ length: MAX_BATCH_ORDERS + 1 }, () => ({ amount_usdc: '1.00' }));
    const over = await createBatchOrders({ apiKeyId: keyId, orders: tooMany, deps });
    assert.equal(over.ok, false);
    assert.equal(over.status, 400);
    assert.equal(over.error, 'batch_size_exceeded');
    assert.equal(mem.prepare(`SELECT COUNT(*) AS n FROM orders`).get().n, 0);
  });

  it('creates exactly MAX_BATCH_ORDERS (50) orders atomically', async () => {
    const orders = Array.from({ length: MAX_BATCH_ORDERS }, (_, i) => ({
      amount_usdc: '1.00',
      metadata: { seq: i },
    }));
    const res = await createBatchOrders({ apiKeyId: keyId, orders, deps });
    assert.equal(res.ok, true);
    assert.equal(res.status, 201);
    assert.equal(res.created_order_ids.length, MAX_BATCH_ORDERS);
    assert.equal(res.total_amount_usdc, '50.00');
    assert.equal(res.summary.created, MAX_BATCH_ORDERS);
    assert.equal(res.summary.failed, 0);
    assert.equal(mem.prepare(`SELECT COUNT(*) AS n FROM orders`).get().n, MAX_BATCH_ORDERS);
    assert.equal(
      mem.prepare(`SELECT COUNT(*) AS n FROM policy_decisions`).get().n,
      MAX_BATCH_ORDERS,
    );
  });

  it('validates order specifications in parallel', async () => {
    let active = 0;
    let peak = 0;
    deps.validateUrl = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return true;
    };

    const res = await createBatchOrders({
      apiKeyId: keyId,
      orders: [
        { amount_usdc: '5.00', webhook_url: 'https://a.example.com/hook' },
        { amount_usdc: '6.00', webhook_url: 'https://b.example.com/hook' },
        { amount_usdc: '7.00', webhook_url: 'https://c.example.com/hook' },
        { amount_usdc: '8.00', webhook_url: 'https://d.example.com/hook' },
      ],
      deps,
    });

    assert.equal(res.ok, true);
    assert.ok(peak > 1, `expected parallel validation (peak=${peak} > 1)`);
  });

  it('collects all validation errors across items and creates zero orders', async () => {
    deps.validateUrl = async (url) => {
      if (url.includes('127.0.0.1')) throw new Error('blocked private IP');
      return true;
    };

    const res = await createBatchOrders({
      apiKeyId: keyId,
      orders: [
        { amount_usdc: '10.00' }, // valid
        { amount_usdc: '10.123' }, // invalid decimal precision
        { amount_usdc: '5.00', webhook_url: 'http://127.0.0.1/ssrf' }, // SSRF failure
        { amount_usdc: '5.00', metadata: ['not', 'an', 'object'] }, // invalid metadata
        { amount_usdc: '5.00', mcc: '12A' }, // invalid mcc
      ],
      deps,
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.error, 'validation_failed');
    assert.deepEqual(res.created_order_ids, []);
    assert.equal(res.summary.failed, 4);
    assert.equal(res.errors.length, 4);
    assert.equal(mem.prepare(`SELECT COUNT(*) AS n FROM orders`).get().n, 0);
  });

  it('enforces total batch spend_limit_usdc using exact cents math', async () => {
    const limitedKey = insertKey(mem, { spend_limit_usdc: '0.30', total_spent_usdc: '0.00' });

    // 0.10 + 0.20 === 0.30 exact (must not trip IEEE-754 0.30000000000000004 > 0.30)
    const okRes = await createBatchOrders({
      apiKeyId: limitedKey,
      orders: [{ amount_usdc: '0.10' }, { amount_usdc: '0.20' }],
      deps,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.total_amount_usdc, '0.30');
    assert.equal(okRes.budget.remaining_usdc, '0.00');

    // Reset and test exceeding limit by 1 cent with in-flight order counted
    const mem2 = createMemoryDb();
    const k2 = insertKey(mem2, { spend_limit_usdc: '100.00', total_spent_usdc: '40.00' });
    mem2
      .prepare(
        `INSERT INTO orders (id, status, amount_usdc, api_key_id) VALUES (?, 'awaiting_approval', '35.00', ?)`,
      )
      .run(uuidv4(), k2);

    const failRes = await createBatchOrders({
      apiKeyId: k2,
      orders: [{ amount_usdc: '15.00' }, { amount_usdc: '10.01' }], // 40 + 35 + 25.01 = 100.01 > 100
      deps: {
        ...deps,
        database: mem2,
        checkOrderPolicy: makePolicyStub(mem2),
        logPolicyDecision: makeDecisionLogger(mem2),
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.status, 403);
    assert.equal(failRes.error, 'spend_limit_exceeded');
    assert.equal(failRes.limit, '100.00');
    assert.equal(failRes.spent, '40.00');
    assert.equal(failRes.in_flight, '35.00');
    assert.equal(failRes.requested, '25.01');
    assert.equal(mem2.prepare(`SELECT COUNT(*) AS n FROM orders`).get().n, 1); // only pre-existing row
  });

  it('enforces total batch policy_daily_limit_usdc atomically', async () => {
    const dailyKey = insertKey(mem, { policy_daily_limit_usdc: '50.00' });
    mem
      .prepare(
        `INSERT INTO orders (id, status, amount_usdc, api_key_id) VALUES (?, 'pending_payment', '20.00', ?)`,
      )
      .run(uuidv4(), dailyKey);

    const res = await createBatchOrders({
      apiKeyId: dailyKey,
      orders: [{ amount_usdc: '15.00' }, { amount_usdc: '20.00' }], // 20 + 35 = 55 > 50
      deps,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.error, 'policy_blocked');
    assert.equal(res.rule, 'daily_limit_exceeded');
    assert.equal(mem.prepare(`SELECT COUNT(*) AS n FROM orders`).get().n, 1);
  });

  it('fails closed on corrupt spend_limit_usdc and policy_daily_limit_usdc', async () => {
    const badSpend = insertKey(mem, { spend_limit_usdc: 'not-a-number' });
    const r1 = await createBatchOrders({
      apiKeyId: badSpend,
      orders: [{ amount_usdc: '5.00' }],
      deps,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.status, 403);
    assert.equal(r1.rule, 'policy_corrupt_spend_limit');

    const badDaily = insertKey(mem, { policy_daily_limit_usdc: '-10' });
    const r2 = await createBatchOrders({
      apiKeyId: badDaily,
      orders: [{ amount_usdc: '5.00' }],
      deps,
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.status, 403);
    assert.equal(r2.rule, 'policy_corrupt_daily');
  });

  it('rejects suspended and missing API keys', async () => {
    const suspendedKey = insertKey(mem, { suspended: 1 });
    const r1 = await createBatchOrders({
      apiKeyId: suspendedKey,
      orders: [{ amount_usdc: '5.00' }],
      deps,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.status, 403);
    assert.equal(r1.rule, 'suspended');

    const r2 = await createBatchOrders({
      apiKeyId: 'does-not-exist',
      orders: [{ amount_usdc: '5.00' }],
      deps,
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.status, 404);
    assert.equal(r2.error, 'key_not_found');
  });

  it('blocks entire batch when any item violates single_tx_hard_cap or blocked_mcc', async () => {
    const cappedKey = insertKey(mem, { policy_single_tx_limit_usdc: '25.00' });
    const res = await createBatchOrders({
      apiKeyId: cappedKey,
      orders: [
        { amount_usdc: '10.00' },
        { amount_usdc: '30.00' },
        { amount_usdc: '10.00', mcc: '7995' },
      ],
      deps,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.error, 'policy_blocked');
    assert.equal(res.errors.length, 2);
    assert.deepEqual(
      res.errors.map((e) => e.index),
      [1, 2],
    );
    assert.equal(mem.prepare(`SELECT COUNT(*) AS n FROM orders`).get().n, 0);
  });

  it('routes orders above approval threshold to awaiting_approval', async () => {
    const approvalKey = insertKey(mem, { policy_require_approval_above_usdc: '50.00' });

    const mixed = await createBatchOrders({
      apiKeyId: approvalKey,
      orders: [
        { amount_usdc: '20.00' },
        { amount_usdc: '75.00', note: 'urgent vendor payment' },
      ],
      deps,
    });
    assert.equal(mixed.ok, true);
    assert.equal(mixed.status, 201);
    assert.equal(mixed.summary.created, 2);
    assert.equal(mixed.summary.awaiting_approval, 1);
    assert.equal(mixed.orders[0].status, 'pending_payment');
    assert.equal(mixed.orders[1].status, 'awaiting_approval');
    assert.equal(mem.prepare(`SELECT COUNT(*) AS n FROM approval_requests`).get().n, 1);

    const allApproval = await createBatchOrders({
      apiKeyId: approvalKey,
      orders: [{ amount_usdc: '60.00' }, { amount_usdc: '80.00' }],
      deps,
    });
    assert.equal(allApproval.ok, true);
    assert.equal(allApproval.status, 202);
    assert.equal(allApproval.summary.awaiting_approval, 2);
  });

  it('creates delivered sandbox cards without calling quoteXlm', async () => {
    let quoteCalls = 0;
    deps.quoteXlm = async () => {
      quoteCalls += 1;
      return '1.0000000';
    };
    const sandboxKey = insertKey(mem, { mode: 'sandbox' });

    const res = await createBatchOrders({
      apiKeyId: sandboxKey,
      orders: [{ amount_usdc: '10.00' }, { amount_usdc: '15.00' }],
      deps,
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 201);
    assert.equal(quoteCalls, 0);
    assert.equal(res.orders[0].status, 'delivered');
    assert.equal(res.orders[0].sandbox, true);
    assert.equal(res.orders[1].card.brand, 'Visa');
  });

  it('rolls back entire transaction when a mid-batch DB insert fails', async () => {
    mem.exec(`
      CREATE TRIGGER fail_third_order
      BEFORE INSERT ON orders
      WHEN (SELECT COUNT(*) FROM orders) >= 2
      BEGIN
        SELECT RAISE(ABORT, 'simulated mid-batch insert failure');
      END;
    `);

    await assert.rejects(
      () =>
        createBatchOrders({
          apiKeyId: keyId,
          orders: [
            { amount_usdc: '10.00' },
            { amount_usdc: '20.00' },
            { amount_usdc: '30.00' },
          ],
          deps,
        }),
      /simulated mid-batch insert failure/,
    );

    assert.equal(
      mem.prepare(`SELECT COUNT(*) AS n FROM orders`).get().n,
      0,
      'all earlier inserts in the batch must be rolled back',
    );
    assert.equal(
      mem.prepare(`SELECT COUNT(*) AS n FROM policy_decisions`).get().n,
      0,
      'all earlier policy_decisions in the batch must be rolled back',
    );
  });

  it('succeeds when XLM price lookup throws', async () => {
    deps.quoteXlm = async () => {
      throw new Error('rates service down');
    };
    const res = await createBatchOrders({
      apiKeyId: keyId,
      orders: [{ amount_usdc: '12.00' }],
      deps,
    });
    assert.equal(res.ok, true);
    assert.equal(res.orders[0].payment.xlm, undefined);
    const row = mem.prepare(`SELECT expected_xlm_amount FROM orders WHERE id = ?`).get(res.orders[0].order_id);
    assert.equal(row.expected_xlm_amount, null);
  });
});

// ── Integration tests ───────────────────────────────────────────────────────

describe('POST /v1/orders/batch (integration)', () => {
  let request;
  let createTestKey;
  let resetDb;
  let db;
  let key;

  let originalFetch;

  before(() => {
    originalFetch = global.fetch;
    global.fetch = async (url) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('rates.ctx.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ source: 'ctx-average', price: '0.1550', symbol: 'XLMUSD' }],
        };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    };
    const appHelper = require('./helpers/app');
    request = appHelper.request;
    createTestKey = appHelper.createTestKey;
    resetDb = appHelper.resetDb;
    db = appHelper.db;
  });

  after(() => {
    global.fetch = originalFetch;
  });

  beforeEach(async () => {
    resetDb();
    key = await createTestKey({ label: 'batch-integration' });
  });

  it('returns 401 when API key is missing', async () => {
    const res = await request
      .post('/v1/orders/batch')
      .send({ orders: [{ amount_usdc: '10.00' }] });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'missing_api_key');
  });

  it('returns 400 invalid_request when body is a JSON array', async () => {
    const res = await request
      .post('/v1/orders/batch')
      .set('X-Api-Key', key.key)
      .send([{ amount_usdc: '10.00' }]);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_request');
  });

  it('returns 400 batch_size_exceeded when more than 50 orders are sent', async () => {
    const orders = Array.from({ length: 51 }, () => ({ amount_usdc: '1.00' }));
    const res = await request
      .post('/v1/orders/batch')
      .set('X-Api-Key', key.key)
      .send({ orders });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'batch_size_exceeded');
  });

  it('creates multiple orders atomically and persists them', async () => {
    const res = await request
      .post('/v1/orders/batch')
      .set('X-Api-Key', key.key)
      .send({
        orders: [
          { amount_usdc: '10.00', metadata: { batchItem: 1 } },
          { amount_usdc: '15.50', metadata: { batchItem: 2 } },
        ],
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.created_order_ids.length, 2);
    assert.equal(res.body.total_amount_usdc, '25.50');
    assert.equal(res.body.summary.created, 2);
    assert.equal(res.body.summary.failed, 0);

    const count = db
      .prepare(`SELECT COUNT(*) AS n FROM orders WHERE api_key_id = ?`)
      .get(key.id).n;
    assert.equal(count, 2);
  });

  it('returns 400 and persists zero orders if any spec fails validation', async () => {
    const res = await request
      .post('/v1/orders/batch')
      .set('X-Api-Key', key.key)
      .send({
        orders: [{ amount_usdc: '10.00' }, { amount_usdc: '-5.00' }],
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'validation_failed');
    assert.deepEqual(res.body.created_order_ids, []);
    assert.equal(res.body.errors.length, 1);
    assert.equal(res.body.errors[0].index, 1);

    const count = db
      .prepare(`SELECT COUNT(*) AS n FROM orders WHERE api_key_id = ?`)
      .get(key.id).n;
    assert.equal(count, 0);
  });

  it('returns 403 and persists zero orders when batch exceeds spend_limit_usdc', async () => {
    const limited = await createTestKey({ label: 'batch-limited', spendLimit: '25.00' });
    const res = await request
      .post('/v1/orders/batch')
      .set('X-Api-Key', limited.key)
      .send({
        orders: [{ amount_usdc: '15.00' }, { amount_usdc: '15.00' }],
      });

    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'spend_limit_exceeded');
    assert.deepEqual(res.body.created_order_ids, []);

    const count = db
      .prepare(`SELECT COUNT(*) AS n FROM orders WHERE api_key_id = ?`)
      .get(limited.id).n;
    assert.equal(count, 0);
  });

  it('returns 503 when fulfillment is frozen', async () => {
    db.prepare(`UPDATE system_state SET value = '1' WHERE key = 'frozen'`).run();
    const res = await request
      .post('/v1/orders/batch')
      .set('X-Api-Key', key.key)
      .send({ orders: [{ amount_usdc: '10.00' }] });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, 'service_temporarily_unavailable');
  });
});
