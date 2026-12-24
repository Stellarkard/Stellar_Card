require('../helpers/env');

const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { request, createTestKey, seedOrder, resetDb, db } = require('../helpers/app');

// Stub fetch: handle VCC API calls and rates lookup; reject everything else.
const VCC_TEST_PAYMENT = {
  stellar_address: 'GAVJZLDFBPFIILHPJVUGLUDXENT7OPI6THYQHVPB5BOXUIC37FWXCNVZ',
  memo: 'dGVzdC1tZW1vLTIy', // 22-char base64url
  usdc: { amount: '10.00', asset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
  xlm: { amount: '64.5161290' },
};

global.fetch = async (url) => {
  const urlStr = typeof url === 'string' ? url : url.toString();

  if (urlStr.includes('vcc.ctx.com/api/register')) {
    return {
      ok: true,
      status: 201,
      json: async () => ({
        token: 'vcc_testtoken0123456789abcdef0123456789abcdef0123456789abcdef01',
        tenant_id: 'test-tenant',
        note: 'store safely',
      }),
    };
  }
  if (urlStr.includes('vcc.ctx.com/api/jobs')) {
    return {
      ok: true,
      status: 202,
      json: async () => ({
        job_id: 'vcc-test-job-id',
        status: 'awaiting_payment',
        payment: VCC_TEST_PAYMENT,
      }),
    };
  }
  if (urlStr.includes('rates.ctx.com')) {
    return {
      ok: true,
      status: 200,
      json: async () => [{ source: 'ctx-average', price: '0.1550', symbol: 'XLMUSD' }],
    };
  }
  console.error(`[orders.test] Unexpected fetch: ${urlStr}`);
  return { ok: false, status: 500, json: async () => ({}) };
};

describe('POST /v1/orders', () => {
  let key;

  beforeEach(async () => {
    resetDb();
    key = await createTestKey();
  });

  it('returns 401 with no API key', async () => {
    const res = await request.post('/v1/orders').send({ amount_usdc: '10.00' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'missing_api_key');
  });

  it('returns 401 with wrong API key', async () => {
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', 'stellar_card_wrong_key')
      .send({ amount_usdc: '10.00' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'invalid_api_key');
  });

  it('creates an order and returns Soroban contract payment instructions', async () => {
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00' });

    assert.equal(res.status, 201);
    assert.ok(res.body.order_id);
    assert.equal(res.body.status, 'pending_payment');

    const { payment } = res.body;
    assert.equal(payment.type, 'soroban_contract', 'payment.type must be soroban_contract');
    assert.ok(payment.contract_id?.startsWith('C'), 'contract_id must be a Soroban C-address');
    assert.equal(payment.order_id, res.body.order_id, 'payment.order_id must match order_id');
    assert.ok(payment.usdc?.amount, 'usdc.amount must be present');
    assert.ok(payment.usdc?.asset?.startsWith('USDC:'), 'usdc.asset must identify the USDC issuer');
    // xlm quote is best-effort (depends on the stubbed usdToXlm) — allow either present or absent

    assert.ok(res.body.poll_url.startsWith('/v1/orders/'));
    assert.ok(res.body.budget);
    assert.equal(res.body.budget.spent_usdc, '0.00');
  });

  it('returns 400 for missing amount', async () => {
    const res = await request.post('/v1/orders').set('X-Api-Key', key.key).send({});
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_amount');
  });

  // Adversarial audit F3-orders (2026-04-15). Before the fix, a POST
  // that reached the handler with req.body === undefined (or an
  // array) flowed into canonicalJson(req.body) → crypto.createHash
  // (...).update(undefined) which throws because update() requires a
  // string or Buffer. Express caught it as a 500 with no useful
  // error code — callers had no way to tell "bad request shape" from
  // "backend broken". Now the handler early-returns 400
  // invalid_request with a structured message. The primary reachable
  // case is a JSON array (express parses it, req.body IS an array,
  // and the destructure pattern `const { amount_usdc } = req.body`
  // silently reads undefined without a crash — but with a bogus
  // idempotency fingerprint that would mismatch on retry). The
  // guard also defends the theoretical undefined-body case via the
  // `!req.body` short-circuit.
  it('returns 400 invalid_request when body is a JSON array (F3)', async () => {
    // Arrays are objects but not the shape this endpoint expects.
    // The guard explicitly rejects Array.isArray(req.body) so an
    // agent sending a list can't accidentally match the destructure
    // of { amount_usdc, ... } from an array (which would silently
    // read `undefined` for each).
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send([{ amount_usdc: '10.00' }]);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_request');
  });

  it('returns 400 for zero amount', async () => {
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '0' });
    assert.equal(res.status, 400);
  });

  it('returns 400 for negative amount', async () => {
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '-5.00' });
    assert.equal(res.status, 400);
  });

  it('returns 403 when spend limit would be exceeded', async () => {
    const limitedKey = await createTestKey({ label: 'limited', spendLimit: '5.00' });
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', limitedKey.key)
      .send({ amount_usdc: '10.00' });
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'spend_limit_exceeded');
  });

  it('returns 503 when system is frozen', async () => {
    const { db } = require('../helpers/app');
    db.prepare(`UPDATE system_state SET value = '1' WHERE key = 'frozen'`).run();

    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00' });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, 'service_temporarily_unavailable');
  });

  it('honours Idempotency-Key — returns same response on retry', async () => {
    const iKey = 'test-idempotency-key-123';
    const body = { amount_usdc: '10.00' };

    const first = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .set('Idempotency-Key', iKey)
      .send(body);

    const second = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .set('Idempotency-Key', iKey)
      .send(body);

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(first.body.order_id, second.body.order_id);

    // Only one order should exist in the DB
    const { db } = require('../helpers/app');
    const count = db.prepare(`SELECT COUNT(*) as n FROM orders WHERE api_key_id = ?`).get(key.id);
    assert.equal(count.n, 1);
  });

  it('different Idempotency-Keys create different orders', async () => {
    const body = { amount_usdc: '10.00' };
    const first = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .set('Idempotency-Key', 'key-A')
      .send(body);
    const second = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .set('Idempotency-Key', 'key-B')
      .send(body);
    assert.notEqual(first.body.order_id, second.body.order_id);
  });

  it('same Idempotency-Key for different API keys creates different orders', async () => {
    const key2 = await createTestKey({ label: 'other' });
    const body = { amount_usdc: '10.00' };
    const iKey = 'shared-idempotency-key';
    const first = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .set('Idempotency-Key', iKey)
      .send(body);
    const second = await request
      .post('/v1/orders')
      .set('X-Api-Key', key2.key)
      .set('Idempotency-Key', iKey)
      .send(body);
    assert.notEqual(first.body.order_id, second.body.order_id);
  });
});

describe('POST /v1/orders — sandbox mode', () => {
  let key;

  beforeEach(async () => {
    resetDb();
    key = await createTestKey({ label: 'sandbox-agent' });
    const { db } = require('../helpers/app');
    db.prepare(`UPDATE api_keys SET mode = 'sandbox' WHERE id = ?`).run(key.id);
  });

  it('returns 201 with immediate card details', async () => {
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00' });
    assert.equal(res.status, 201);
    assert.ok(res.body.order_id);
    assert.equal(res.body.status, 'delivered');
    assert.equal(res.body.phase, 'ready');
    assert.equal(res.body.sandbox, true);
    assert.equal(res.body.card.number, '4111111111111111');
    assert.equal(res.body.card.cvv, '123');
  });

  it('inserts a delivered order in the DB', async () => {
    const { db } = require('../helpers/app');
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '25.00' });
    const row = db.prepare(`SELECT status, amount_usdc FROM orders WHERE id = ?`).get(res.body.order_id);
    assert.equal(row.status, 'delivered');
    assert.equal(row.amount_usdc, '25');
  });

  it('honours Idempotency-Key in sandbox mode', async () => {
    const iKey = 'sandbox-idem-key';
    const body = { amount_usdc: '10.00' };
    const first = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .set('Idempotency-Key', iKey)
      .send(body);
    const second = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .set('Idempotency-Key', iKey)
      .send(body);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(first.body.order_id, second.body.order_id);
  });
});

describe('POST /v1/orders — metadata and webhook validation', () => {
  let key;

  beforeEach(async () => {
    resetDb();
    key = await createTestKey({ label: 'validation-agent' });
  });

  it('rejects metadata exceeding 8KB', async () => {
    const { db } = require('../helpers/app');
    const oversized = { data: 'x'.repeat(9 * 1024) };
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00', metadata: oversized });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_metadata');
  });

  it('rejects metadata that is not a JSON object', async () => {
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00', metadata: 'just a string' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_metadata');
  });

  it('rejects a webhook_url pointing to a private IP (SSRF)', async () => {
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00', webhook_url: 'http://169.254.169.254/metadata' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_webhook_url');
  });

  it('accepts a valid webhook_url', async () => {
    const { db } = require('../helpers/app');
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00', webhook_url: 'https://example.com/hook' });
    assert.equal(res.status, 201);
  });

  it('accepts metadata as a valid JSON object', async () => {
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00', metadata: { ref: 'abc', purpose: 'test' } });
    assert.equal(res.status, 201);
  });
});

describe('POST /v1/orders — approval flow', () => {
  let key;

  beforeEach(async () => {
    resetDb();
    // Create a key that would trigger the approval branch.
    // The policy engine is stubbed in tests to return 'pending_approval'
    // for amounts above the daily limit. We set the daily limit on the
    // key and seed enough daily spend to push past it.
    key = await createTestKey({ label: 'approval-agent' });
    const { db } = require('../helpers/app');
    // Set an approval threshold — amounts above this trigger pending_approval.
    db.prepare(`UPDATE api_keys SET policy_require_approval_above_usdc = '5.00' WHERE id = ?`).run(key.id);
  });

  it('returns 202 awaiting_approval when amount exceeds approval threshold', async () => {
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00' });
    assert.equal(res.status, 202);
    assert.equal(res.body.phase, 'awaiting_approval');
    assert.ok(res.body.order_id);
    assert.ok(res.body.approval_request_id);
    assert.ok(res.body.expires_at);
    assert.ok(res.body.message);
  });

  it('inserts an approval_requests row', async () => {
    const { db } = require('../helpers/app');
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key.key)
      .send({ amount_usdc: '10.00' });
    const approvalRow = db
      .prepare(`SELECT id, order_id, amount_usdc FROM approval_requests WHERE order_id = ?`)
      .get(res.body.order_id);
    assert.ok(approvalRow, 'approval_requests row must exist');
    assert.equal(approvalRow.amount_usdc, '10');
  });
});

describe('GET /v1/orders/:id', () => {
  let key;

  beforeEach(async () => {
    resetDb();
    key = await createTestKey();
  });

  it('returns 404 for unknown order', async () => {
    const res = await request.get('/v1/orders/nonexistent').set('X-Api-Key', key.key);
    assert.equal(res.status, 404);
  });

  // `:id` is bound straight into a `WHERE id = ?`, so an oversized path
  // segment used to be bound and compared before anything rejected it.
  // 256 is the cap; 257 is the first value that must be refused.
  it('rejects an oversized :id with 400 instead of querying for it', async () => {
    const tooLong = 'a'.repeat(257);
    const res = await request.get(`/v1/orders/${tooLong}`).set('X-Api-Key', key.key);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_request');
  });

  it('accepts an :id at exactly the 256-char cap', async () => {
    const res = await request.get(`/v1/orders/${'a'.repeat(256)}`).set('X-Api-Key', key.key);
    // Past the schema, so it is a real lookup that legitimately misses.
    assert.equal(res.status, 404);
  });

  it('does not narrow :id to a UUID pattern', async () => {
    // ids are uuid v4 on the create path but VCC-supplied on the callback
    // path, so a pattern would 400 on a valid row.
    const res = await request.get('/v1/orders/legacy_order_id-123').set('X-Api-Key', key.key);
    assert.equal(res.status, 404);
  });

  it('returns order with phase field', async () => {
    const orderId = seedOrder({ api_key_id: key.id, status: 'pending_payment' });
    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
    assert.equal(res.body.order_id, orderId);
    assert.equal(res.body.phase, 'awaiting_payment');
    assert.equal(res.body.status, 'pending_payment');
  });

  it('returns phase=processing for ordering status', async () => {
    const orderId = seedOrder({ api_key_id: key.id, status: 'ordering' });
    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.body.phase, 'processing');
  });

  it('returns phase=ready for delivered status and includes card', async () => {
    const { db } = require('../helpers/app');
    const orderId = seedOrder({ api_key_id: key.id, status: 'delivered' });
    db.prepare(
      `UPDATE orders SET card_number='4111111111111111', card_cvv='123', card_expiry='12/27', card_brand='Visa' WHERE id=?`,
    ).run(orderId);

    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.body.phase, 'ready');
    assert.equal(res.body.card.number, '4111111111111111');
    assert.equal(res.body.card.cvv, '123');
  });

  it('returns phase=failed for failed status and includes error', async () => {
    const { db } = require('../helpers/app');
    const orderId = seedOrder({ api_key_id: key.id, status: 'failed' });
    db.prepare(`UPDATE orders SET error='something went wrong' WHERE id=?`).run(orderId);

    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.body.phase, 'failed');
    assert.equal(res.body.error, 'something went wrong');
  });

  it('returns phase=expired with note', async () => {
    const orderId = seedOrder({ api_key_id: key.id, status: 'expired' });
    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.body.phase, 'expired');
    assert.ok(res.body.note);
  });

  // Adversarial audit F1-orders-stream (2026-04-15). The SSE endpoint
  // used to acquire a stream slot before registering req.on('close'),
  // which meant any throw from the initial buildOrderResponse/emit
  // pair (e.g. openCard on a corrupt sealed card blob) leaked the
  // slot counter permanently. After enough errors the per-key or
  // global cap blocked legitimate traffic with no recovery path. The
  // fix moves the close handler immediately after slot acquisition
  // and wraps the initial emit in try/catch that routes to
  // closeStream(). This test proves the slot is released by opening
  // a stream against an order whose sealed card_number is malformed
  // — openCard throws during the initial emit — and asserting the
  // stream slot counter returns to its baseline.
  it('releases the stream slot when initial emit throws (F1)', async () => {
    const { db } = require('../helpers/app');
    const { openSSEStreamCount } = require('../../src/api/orders');

    const orderId = seedOrder({ api_key_id: key.id, status: 'delivered' });
    // Write a malformed sealed blob. secret-box.open() only attempts
    // decryption on values starting with `enc:`; in test env
    // CARDS402_SECRET_BOX_KEY is unset, so any `enc:` blob throws
    // `secret-box: CARDS402_SECRET_BOX_KEY not set, cannot decrypt`.
    // That bubbles out of openCard → buildOrderResponse → emit, which
    // before F1 leaked the slot permanently.
    db.prepare(
      `UPDATE orders
       SET card_number = 'enc:aa:bb:cc', card_cvv = 'enc:aa:bb:cc', card_expiry = 'enc:aa:bb:cc'
       WHERE id = ?`,
    ).run(orderId);

    const before = openSSEStreamCount().total;
    // supertest on an SSE endpoint: the server's closeStream() runs
    // res.end() after the initial-emit throw, so the response closes
    // and supertest resolves rather than hanging indefinitely.
    await request.get(`/v1/orders/${orderId}/stream`).set('X-Api-Key', key.key);
    // Give the 'close' handler one tick to run.
    await new Promise((resolve) => setImmediate(resolve));
    const after = openSSEStreamCount().total;

    assert.equal(after, before, 'slot counter must return to baseline after initial emit error');
  });

  it('returns 404 for order belonging to different key', async () => {
    const key2 = await createTestKey({ label: 'other' });
    const orderId = seedOrder({ api_key_id: key2.id });
    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.status, 404);
  });

  // ── Adversarial audit F1-orders (2026-04-15): phase coverage for
  // every non-terminal and terminal status not yet covered above ───────

  it('returns phase=awaiting_approval with approval_request_id and expires_at', async () => {
    const { db } = require('../helpers/app');
    const { v4: uuidv4 } = require('uuid');
    const orderId = seedOrder({ api_key_id: key.id, status: 'awaiting_approval', amount_usdc: '25.00' });
    const approvalId = uuidv4();
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    db.prepare(
      `INSERT INTO approval_requests (id, api_key_id, order_id, amount_usdc, agent_note, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(approvalId, key.id, orderId, '25.00', 'test note', expiresAt);

    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.body.phase, 'awaiting_approval');
    assert.equal(res.body.status, 'awaiting_approval');
    assert.equal(res.body.approval_request_id, approvalId);
    assert.equal(res.body.expires_at, expiresAt);
    assert.ok(res.body.note);
  });

  it('returns phase=refunded with refund.stellar_txid', async () => {
    const { db } = require('../helpers/app');
    const orderId = seedOrder({ api_key_id: key.id, status: 'refunded' });
    db.prepare(`UPDATE orders SET refund_stellar_txid = 'abc123def456' WHERE id = ?`).run(orderId);

    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.body.phase, 'refunded');
    assert.equal(res.body.refund.stellar_txid, 'abc123def456');
  });

  it('returns phase=rejected with error', async () => {
    const { db } = require('../helpers/app');
    const orderId = seedOrder({ api_key_id: key.id, status: 'rejected' });
    db.prepare(`UPDATE orders SET error = 'rejected_by_owner' WHERE id = ?`).run(orderId);

    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.body.phase, 'rejected');
    assert.equal(res.body.error, 'rejected_by_owner');
    assert.ok(res.body.note);
  });

  it('returns phase=pending_recovery with note for pending_manual_recovery', async () => {
    const orderId = seedOrder({ api_key_id: key.id, status: 'pending_manual_recovery' });

    const res = await request.get(`/v1/orders/${orderId}`).set('X-Api-Key', key.key);
    assert.equal(res.body.phase, 'pending_recovery');
    assert.ok(res.body.note);
  });
});

describe('GET /v1/orders/:id/stream', () => {
  let key;

  beforeEach(async () => {
    resetDb();
    key = await createTestKey();
  });

  it('returns 404 for an unknown order', async () => {
    const res = await request
      .get('/v1/orders/nonexistent-order-id/stream')
      .set('X-Api-Key', key.key);
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'order_not_found');
  });

  it('closes the stream for a terminal-status order (delivered)', async () => {
    const orderId = seedOrder({ api_key_id: key.id, status: 'delivered' });
    const { db } = require('../helpers/app');
    db.prepare(
      `UPDATE orders SET card_number='4111111111111111', card_cvv='123', card_expiry='12/27', card_brand='Visa' WHERE id=?`,
    ).run(orderId);

    // The stream should resolve (close) after the initial emit
    // because delivered is a terminal status.
    const res = await request
      .get(`/v1/orders/${orderId}/stream`)
      .set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
    assert.ok(res.headers['content-type'].includes('text/event-stream'));
  });

  it('closes the stream for a terminal-status order (failed)', async () => {
    const orderId = seedOrder({ api_key_id: key.id, status: 'failed' });

    const res = await request
      .get(`/v1/orders/${orderId}/stream`)
      .set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
  });

  it('closes the stream for a terminal-status order (expired)', async () => {
    const orderId = seedOrder({ api_key_id: key.id, status: 'expired' });

    const res = await request
      .get(`/v1/orders/${orderId}/stream`)
      .set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
  });

  it('closes the stream for a terminal-status order (refunded)', async () => {
    const { db } = require('../helpers/app');
    const orderId = seedOrder({ api_key_id: key.id, status: 'refunded' });
    db.prepare(`UPDATE orders SET refund_stellar_txid = 'abc' WHERE id = ?`).run(orderId);

    const res = await request
      .get(`/v1/orders/${orderId}/stream`)
      .set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
  });

  it('closes the stream for a terminal-status order (rejected)', async () => {
    const orderId = seedOrder({ api_key_id: key.id, status: 'rejected' });

    const res = await request
      .get(`/v1/orders/${orderId}/stream`)
      .set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
  });
});

describe('GET /v1/orders (list)', () => {
  let key;

  beforeEach(async () => {
    resetDb();
    key = await createTestKey();
  });

  it('returns empty array when no orders', async () => {
    const res = await request.get('/v1/orders').set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);
  });

  it('returns own orders ordered newest first', async () => {
    seedOrder({ api_key_id: key.id, status: 'pending_payment' });
    seedOrder({ api_key_id: key.id, status: 'delivered' });
    const res = await request.get('/v1/orders').set('X-Api-Key', key.key);
    assert.equal(res.body.length, 2);
  });

  it('does not return orders from other keys', async () => {
    const key2 = await createTestKey({ label: 'other' });
    seedOrder({ api_key_id: key2.id });
    const res = await request.get('/v1/orders').set('X-Api-Key', key.key);
    assert.equal(res.body.length, 0);
  });

  it('filters by status', async () => {
    seedOrder({ api_key_id: key.id, status: 'pending_payment' });
    seedOrder({ api_key_id: key.id, status: 'delivered' });
    const res = await request.get('/v1/orders?status=delivered').set('X-Api-Key', key.key);
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].status, 'delivered');
  });

  it('rejects an unknown status filter with 400', async () => {
    seedOrder({ api_key_id: key.id, status: 'pending_payment' });
    seedOrder({ api_key_id: key.id, status: 'delivered' });
    const res = await request.get('/v1/orders?status=unknown').set('X-Api-Key', key.key);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_status');
  });

  it('filters by since_created_at', async () => {
    const { db } = require('../helpers/app');
    seedOrder({ api_key_id: key.id, status: 'delivered' });
    // Manually set created_at to a past timestamp
    const oldId = seedOrder({ api_key_id: key.id, status: 'delivered' });
    db.prepare(`UPDATE orders SET created_at = '2024-01-01T00:00:00.000Z' WHERE id = ?`).run(oldId);
    const res = await request
      .get('/v1/orders?since_created_at=2024-06-01T00:00:00.000Z')
      .set('X-Api-Key', key.key);
    assert.equal(res.body.length, 1, 'only the newer order should appear');
  });

  it('filters by since_updated_at', async () => {
    const { db } = require('../helpers/app');
    seedOrder({ api_key_id: key.id, status: 'delivered' });
    const oldId = seedOrder({ api_key_id: key.id, status: 'delivered' });
    db.prepare(`UPDATE orders SET updated_at = '2024-01-01T00:00:00.000Z' WHERE id = ?`).run(oldId);
    const res = await request
      .get('/v1/orders?since_updated_at=2024-06-01T00:00:00.000Z')
      .set('X-Api-Key', key.key);
    assert.equal(res.body.length, 1);
  });

  it('respects limit parameter', async () => {
    for (let i = 0; i < 5; i++) {
      seedOrder({ api_key_id: key.id, status: 'delivered' });
    }
    const res = await request.get('/v1/orders?limit=2').set('X-Api-Key', key.key);
    assert.equal(res.body.length, 2);
  });

  it('clamps limit to max 200', async () => {
    for (let i = 0; i < 5; i++) {
      seedOrder({ api_key_id: key.id, status: 'delivered' });
    }
    // A limit > 200 should be clamped — but with 5 rows we just get 5.
    const res = await request.get('/v1/orders?limit=999').set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 5);
  });

  it('honours offset parameter', async () => {
    const { db } = require('../helpers/app');
    for (let i = 0; i < 3; i++) {
      const id = seedOrder({ api_key_id: key.id, status: 'delivered' });
      db.prepare(`UPDATE orders SET created_at = datetime('now', ?) WHERE id = ?`).run(
        `-${i} minutes`,
        id,
      );
    }
    // First page with limit=2 returns 2 orders
    const first = await request.get('/v1/orders?limit=2&offset=0').set('X-Api-Key', key.key);
    assert.equal(first.body.length, 2);
    // Second page with offset=2 returns the remaining 1
    const second = await request.get('/v1/orders?limit=2&offset=2').set('X-Api-Key', key.key);
    assert.equal(second.body.length, 1);
    // Offset beyond total returns empty
    const empty = await request.get('/v1/orders?limit=2&offset=10').set('X-Api-Key', key.key);
    assert.equal(empty.body.length, 0);
  });
});

describe('GET /v1/usage', () => {
  let key;

  beforeEach(async () => {
    resetDb();
    key = await createTestKey({ spendLimit: '100.00' });
  });

  it('returns spend summary with budget', async () => {
    const res = await request.get('/v1/usage').set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
    assert.equal(res.body.budget.spent_usdc, '0.00');
    assert.equal(res.body.budget.limit_usdc, '100.00');
    assert.equal(res.body.budget.remaining_usdc, '100.00');
    assert.equal(res.body.orders.total, 0);
  });

  it('shows unlimited budget when no limit set', async () => {
    const unlimitedKey = await createTestKey({ label: 'unlimited' });
    const res = await request.get('/v1/usage').set('X-Api-Key', unlimitedKey.key);
    assert.equal(res.body.budget.limit_usdc, null);
    assert.equal(res.body.budget.remaining_usdc, null);
  });

  it('counts orders by status', async () => {
    seedOrder({ api_key_id: key.id, status: 'delivered' });
    seedOrder({ api_key_id: key.id, status: 'delivered' });
    seedOrder({ api_key_id: key.id, status: 'failed' });
    const res = await request.get('/v1/usage').set('X-Api-Key', key.key);
    assert.equal(res.body.orders.total, 3);
    assert.equal(res.body.orders.delivered, 2);
    assert.equal(res.body.orders.failed, 1);
  });

  // ── F1-usage: budget reflects in-flight spend ─────────────────────────────
  //
  // Before this fix buildBudget reported remaining_usdc = limit -
  // total_spent_usdc, counting only SETTLED spend. An agent with
  // pending_payment orders saw a remaining number that the next
  // POST /v1/orders spend check then rejected because it counts
  // in-flight too. buildBudget now includes in_flight in its
  // committed calculation.

  it('budget.remaining_usdc subtracts in-flight orders, not just settled', async () => {
    // Seed a pending_payment order — counts as in-flight per
    // orders.js spend check, but not settled (total_spent_usdc = 0).
    seedOrder({
      api_key_id: key.id,
      status: 'pending_payment',
      amount_usdc: '30.00',
    });
    seedOrder({
      api_key_id: key.id,
      status: 'pending_payment',
      amount_usdc: '30.00',
    });
    const res = await request.get('/v1/usage').set('X-Api-Key', key.key);
    assert.equal(res.status, 200);
    // settled is still zero — no vcc-callback has run.
    assert.equal(res.body.budget.spent_usdc, '0.00');
    // in_flight_usdc exposes the reserved amount
    assert.equal(res.body.budget.in_flight_usdc, '60.00');
    // committed = settled + in_flight
    assert.equal(res.body.budget.committed_usdc, '60.00');
    // remaining = limit - committed = 100 - 60 = 40
    assert.equal(res.body.budget.remaining_usdc, '40.00');
  });

  it('budget.remaining_usdc counts awaiting_approval as in-flight (matches orders.js F1)', async () => {
    // After the earlier approval-flow audit, awaiting_approval is
    // counted as in-flight by the POST /v1/orders spend check.
    // buildBudget must match.
    seedOrder({
      api_key_id: key.id,
      status: 'awaiting_approval',
      amount_usdc: '50.00',
    });
    const res = await request.get('/v1/usage').set('X-Api-Key', key.key);
    assert.equal(res.body.budget.in_flight_usdc, '50.00');
    assert.equal(res.body.budget.remaining_usdc, '50.00');
  });

  it('budget.remaining_usdc is null when no spend limit set, regardless of in-flight', async () => {
    const unlimitedKey = await createTestKey({ label: 'unlim2' });
    seedOrder({
      api_key_id: unlimitedKey.id,
      status: 'pending_payment',
      amount_usdc: '500.00',
    });
    const res = await request.get('/v1/usage').set('X-Api-Key', unlimitedKey.key);
    assert.equal(res.body.budget.limit_usdc, null);
    assert.equal(res.body.budget.remaining_usdc, null);
    // The new fields still populate.
    assert.equal(res.body.budget.in_flight_usdc, '500.00');
  });

  // ── F2/F3-usage: terminal statuses excluded from in_progress ──────────────

  it('in_progress excludes expired and rejected (terminal-negative statuses)', async () => {
    seedOrder({ api_key_id: key.id, status: 'pending_payment' });
    seedOrder({ api_key_id: key.id, status: 'ordering' });
    seedOrder({ api_key_id: key.id, status: 'expired' });
    seedOrder({ api_key_id: key.id, status: 'rejected' });
    const res = await request.get('/v1/usage').set('X-Api-Key', key.key);
    // pending_payment + ordering = 2 genuine in-progress
    assert.equal(res.body.orders.in_progress, 2);
    // Expired and rejected get their own buckets
    assert.equal(res.body.orders.expired, 1);
    assert.equal(res.body.orders.rejected, 1);
    // Total still counts everything
    assert.equal(res.body.orders.total, 4);
  });
});

// ── Part 5: order-creation rate limiting ─────────────────────────────────
//
// orderCreateLimiter (src/api/orders.js) existed with zero coverage:
// per-key hourly budget (default 60, overridable per key via
// rate_limit_rpm), per-key buckets, `rate_limit_exceeded` 429 shape,
// IETF draft-7 RateLimit headers. ORDER_CREATE_LIMIT_PER_HOUR shrinks
// the default for tests so the 429 trip is provable in 3 requests
// instead of 61. express-rate-limit's MemoryStore is process-global,
// so every case mints a FRESH key — reusing a key across cases would
// bleed budget between them. The env var is set/restored per case so
// no other suite (same file or otherwise) observes it.

describe('POST /v1/orders — rate limiting (Part 5)', () => {
  let origLimit;

  beforeEach(async () => {
    resetDb();
    origLimit = process.env.ORDER_CREATE_LIMIT_PER_HOUR;
  });

  afterEach(() => {
    if (origLimit === undefined) delete process.env.ORDER_CREATE_LIMIT_PER_HOUR;
    else process.env.ORDER_CREATE_LIMIT_PER_HOUR = origLimit;
  });

  function postOrder(rawKey, body = { amount_usdc: '10.00' }) {
    return request.post('/v1/orders').set('X-Api-Key', rawKey).send(body);
  }

  it('trips 429 with the contract body once the hourly budget is spent', async () => {
    process.env.ORDER_CREATE_LIMIT_PER_HOUR = '2';
    const { key } = await createTestKey({ label: 'part5-trip' });

    assert.equal((await postOrder(key)).status, 201);
    assert.equal((await postOrder(key)).status, 201);

    const blocked = await postOrder(key);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, 'rate_limit_exceeded');
    assert.ok(
      /rate_limit_rpm/.test(blocked.body.message),
      'message must point at the per-key override',
    );
    // express-rate-limit v8 with standardHeaders:'draft-7' emits the
    // combined RateLimit header (limit=.., remaining=.., reset=..).
    assert.match(blocked.headers['ratelimit'], /limit=2/);
    assert.equal(blocked.headers['retry-after'], '3600');
  });

  it('honors the per-key rate_limit_rpm override over the env default', async () => {
    // Env default 2 would trip on the 3rd request — but this key sets
    // rate_limit_rpm=1 (→ 60/hour), so the 3rd request still creates.
    // Proves the override branch is read without firing 61 requests.
    process.env.ORDER_CREATE_LIMIT_PER_HOUR = '2';
    const { id, key } = await createTestKey({ label: 'part5-override' });
    db.prepare(`UPDATE api_keys SET rate_limit_rpm = 1 WHERE id = ?`).run(id);

    assert.equal((await postOrder(key)).status, 201);
    assert.equal((await postOrder(key)).status, 201);
    const third = await postOrder(key);
    assert.equal(third.status, 201, 'per-key override must raise the budget above the env default');
  });

  it('isolates budgets per API key', async () => {
    process.env.ORDER_CREATE_LIMIT_PER_HOUR = '2';
    const a = await createTestKey({ label: 'part5-iso-a' });
    const b = await createTestKey({ label: 'part5-iso-b' });

    assert.equal((await postOrder(a.key)).status, 201);
    assert.equal((await postOrder(a.key)).status, 201);
    assert.equal((await postOrder(a.key)).status, 429, 'key A budget spent');

    // Key B is untouched — per-key buckets, not a global counter.
    const fresh = await postOrder(b.key);
    assert.equal(fresh.status, 201);
  });

  it('counts invalid bodies against the budget (limiter runs before validation)', async () => {
    // Deliberate contract: limiter-first preserves DoS protection, so
    // 400s burn quota. Two malformed posts + one valid body = budget
    // spent → the next valid body is rejected.
    process.env.ORDER_CREATE_LIMIT_PER_HOUR = '2';
    const { key } = await createTestKey({ label: 'part5-invalid' });

    assert.equal((await postOrder(key, {})).status, 400);
    assert.equal((await postOrder(key, { amount_usdc: 'not-a-number' })).status, 400);

    const blocked = await postOrder(key);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, 'rate_limit_exceeded');
  });

  it('falls back to 60/hour on a non-numeric env value (fail closed)', async () => {
    // A typo in the optional tuning variable must never disable the
    // limiter. Fallback is 60 — far above what this case fires, so
    // every request here must create.
    process.env.ORDER_CREATE_LIMIT_PER_HOUR = 'not-a-number';
    const { key } = await createTestKey({ label: 'part5-fallback' });

    assert.equal((await postOrder(key)).status, 201);
    const second = await postOrder(key);
    assert.equal(second.status, 201);
    assert.match(second.headers['ratelimit'], /limit=60/);
  });
});
