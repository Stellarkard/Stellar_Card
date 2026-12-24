// Unit tests for automated MPP challenge cleanup job (#608).

require('../helpers/env');

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/db');
const {
  createChallenge,
  loadChallenge,
  redeemChallenge,
  pruneExpiredChallenges,
  activeChallenges,
  pendingAuthNonces,
  registerAuthNonce,
  consumeAuthNonce,
} = require('../../src/mpp/challenge');
const { subscribe } = require('../../src/lib/event-bus');

function insertFakeOrder(id) {
  db.prepare(
    `INSERT INTO orders (id, status, amount_usdc, api_key_id, source)
     VALUES (?, 'pending_payment', '5.00', 'mpp-anonymous', 'mpp')`,
  ).run(id);
}

beforeEach(() => {
  db.prepare(`DELETE FROM mpp_challenges`).run();
  db.prepare(`DELETE FROM orders WHERE source = 'mpp'`).run();
  activeChallenges.clear();
  pendingAuthNonces.clear();
});

describe('pruneExpiredChallenges (#608)', () => {
  it('deletes expired unredeemed challenges older than 24h while keeping recent and redeemed rows', () => {
    const now = new Date('2026-12-21T12:00:00.000Z');
    const oldExpired = new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString();
    const recentExpired = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const activeFuture = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

    const stale = createChallenge({
      resourcePath: '/v1/cards/visa/10.00',
      amountUsdc: '10.00',
      amountXlm: null,
      clientIp: '1.2.3.4',
      ttlMs: 60_000,
    });
    const recent = createChallenge({
      resourcePath: '/v1/cards/visa/10.00',
      amountUsdc: '10.00',
      amountXlm: null,
      clientIp: '1.2.3.4',
      ttlMs: 60_000,
    });
    const live = createChallenge({
      resourcePath: '/v1/cards/visa/10.00',
      amountUsdc: '10.00',
      amountXlm: null,
      clientIp: '1.2.3.4',
      ttlMs: 60_000,
    });
    const redeemed = createChallenge({
      resourcePath: '/v1/cards/visa/10.00',
      amountUsdc: '10.00',
      amountXlm: null,
      clientIp: '1.2.3.4',
      ttlMs: 60_000,
    });

    insertFakeOrder('order-redeemed-1');
    assert.deepEqual(
      redeemChallenge({ id: redeemed.id, txHash: 'a'.repeat(64), orderId: 'order-redeemed-1' }),
      { ok: true },
    );

    db.prepare(`UPDATE mpp_challenges SET expires_at = ? WHERE id = ?`).run(oldExpired, stale.id);
    db.prepare(`UPDATE mpp_challenges SET expires_at = ? WHERE id = ?`).run(
      recentExpired,
      recent.id,
    );
    db.prepare(`UPDATE mpp_challenges SET expires_at = ? WHERE id = ?`).run(activeFuture, live.id);
    db.prepare(`UPDATE mpp_challenges SET expires_at = ? WHERE id = ?`).run(
      oldExpired,
      redeemed.id,
    );

    const result = pruneExpiredChallenges({ now });
    assert.equal(result.deleted, 1);
    assert.equal(result.batches, 1);

    assert.equal(loadChallenge(stale.id), null);
    assert.ok(loadChallenge(recent.id));
    assert.ok(loadChallenge(live.id));
    assert.ok(loadChallenge(redeemed.id));
  });

  it('prunes in bounded batches to avoid long table locks', () => {
    const now = new Date('2026-12-21T12:00:00.000Z');
    const oldExpired = new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString();

    for (let i = 0; i < 5; i += 1) {
      const c = createChallenge({
        resourcePath: '/v1/cards/visa/5.00',
        amountUsdc: '5.00',
        amountXlm: null,
        clientIp: null,
        ttlMs: 60_000,
      });
      db.prepare(`UPDATE mpp_challenges SET expires_at = ? WHERE id = ?`).run(oldExpired, c.id);
    }

    const result = pruneExpiredChallenges({ now, batchSize: 2 });
    assert.equal(result.deleted, 5);
    assert.equal(result.batches, 3);
    const remaining = /** @type {{ n: number }} */ (
      db.prepare(`SELECT COUNT(*) AS n FROM mpp_challenges`).get()
    );
    assert.equal(remaining.n, 0);
  });

  it('prunes expired unredeemed authorization nonces and emits logger event', () => {
    const now = new Date('2026-12-21T12:00:00.000Z');
    const staleExpiry = now.getTime() - 26 * 60 * 60 * 1000;
    const freshExpiry = now.getTime() + 10 * 60 * 1000;

    registerAuthNonce('nonce-stale-1', 'mpp_c_1', staleExpiry);
    registerAuthNonce('nonce-stale-2', 'mpp_c_2', staleExpiry);
    registerAuthNonce('nonce-fresh-1', 'mpp_c_3', freshExpiry);
    registerAuthNonce('nonce-consumed', 'mpp_c_4', staleExpiry);
    assert.equal(consumeAuthNonce('nonce-consumed'), true);

    const events = [];
    const unsubscribe = subscribe((evt) => events.push(evt));
    try {
      const result = pruneExpiredChallenges({ now });
      assert.equal(result.noncesPruned, 2);
      assert.equal(pendingAuthNonces.has('nonce-stale-1'), false);
      assert.equal(pendingAuthNonces.has('nonce-stale-2'), false);
      assert.equal(pendingAuthNonces.has('nonce-fresh-1'), true);
      assert.ok(
        events.some((e) => e.name === 'mpp.challenges_pruned' && e.fields.nonces_pruned === 2),
      );
    } finally {
      unsubscribe();
    }
  });

  it('is idempotent when no challenges or nonces qualify for pruning', () => {
    const now = new Date('2026-12-21T12:00:00.000Z');
    const result = pruneExpiredChallenges({ now });
    assert.deepEqual(result, { deleted: 0, noncesPruned: 0, batches: 0 });
  });
});
