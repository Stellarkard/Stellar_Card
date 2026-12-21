// Unit tests for dashboard HMAC signature verification middleware (#607).

require('../helpers/env');

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { v4: uuidv4 } = require('uuid');
const db = require('../../src/db');
const requireDashboard = require('../../src/middleware/requireDashboard');

const {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  MAX_TIMESTAMP_DRIFT_SEC,
  signDashboardRequest,
  verifyDashboardSignature,
  createDashboardSignatureMiddleware,
} = requireDashboard;

const TEST_SECRET = 'dashboard-hmac-shared-secret-32-chars!!';

function runMiddleware(mw, req) {
  let statusCode = null;
  let body = null;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  let nextCalled = false;
  mw(req, res, () => {
    nextCalled = true;
  });
  return { statusCode, body, nextCalled, req };
}

function seedUserWithDashboard() {
  const userId = uuidv4();
  const dashboardId = uuidv4();
  db.prepare(`INSERT INTO users (id, email, role) VALUES (?, ?, ?)`).run(
    userId,
    `dash-${userId}@stellar-card.test`,
    'owner',
  );
  db.prepare(`INSERT INTO dashboards (id, user_id, name) VALUES (?, ?, ?)`).run(
    dashboardId,
    userId,
    'Primary',
  );
  return { userId, dashboardId };
}

describe('verifyDashboardSignature (#607)', () => {
  const fixedNowMs = () => 1_700_000_000_000;
  const fixedNowSec = 1_700_000_000;

  it('accepts a valid HMAC signature within the +/-300s drift window', () => {
    const rawBody = JSON.stringify({ name: 'New Key' });
    const ts = String(fixedNowSec);
    const sig = signDashboardRequest({
      secret: TEST_SECRET,
      timestamp: ts,
      method: 'POST',
      path: '/dashboard/api-keys',
      rawBody,
    });

    const verdict = verifyDashboardSignature(
      {
        method: 'POST',
        originalUrl: '/dashboard/api-keys',
        rawBody,
        headers: {
          [SIGNATURE_HEADER]: sig,
          [TIMESTAMP_HEADER]: ts,
        },
      },
      { secret: TEST_SECRET, nowMs: fixedNowMs },
    );

    assert.deepEqual(verdict, { ok: true });
  });

  it('accepts timestamps at the exact +/-300s boundary and rejects beyond it', () => {
    for (const delta of [-MAX_TIMESTAMP_DRIFT_SEC, MAX_TIMESTAMP_DRIFT_SEC]) {
      const ts = String(fixedNowSec + delta);
      const sig = signDashboardRequest({
        secret: TEST_SECRET,
        timestamp: ts,
        method: 'GET',
        path: '/dashboard',
      });
      const ok = verifyDashboardSignature(
        {
          method: 'GET',
          originalUrl: '/dashboard',
          headers: { [SIGNATURE_HEADER]: sig, [TIMESTAMP_HEADER]: ts },
        },
        { secret: TEST_SECRET, nowMs: fixedNowMs },
      );
      assert.deepEqual(ok, { ok: true }, `delta ${delta}s should pass`);
    }

    for (const delta of [-(MAX_TIMESTAMP_DRIFT_SEC + 1), MAX_TIMESTAMP_DRIFT_SEC + 1]) {
      const ts = String(fixedNowSec + delta);
      const sig = signDashboardRequest({
        secret: TEST_SECRET,
        timestamp: ts,
        method: 'GET',
        path: '/dashboard',
      });
      const expired = verifyDashboardSignature(
        {
          method: 'GET',
          originalUrl: '/dashboard',
          headers: { [SIGNATURE_HEADER]: sig, [TIMESTAMP_HEADER]: ts },
        },
        { secret: TEST_SECRET, nowMs: fixedNowMs },
      );
      assert.equal(expired.ok, false, `delta ${delta}s should fail`);
      assert.equal(expired.error, 'expired_signature');
    }
  });

  it('rejects missing signature, missing timestamp, malformed timestamp, and bad signature', () => {
    const missingSig = verifyDashboardSignature(
      { method: 'GET', originalUrl: '/dashboard', headers: {} },
      { secret: TEST_SECRET, nowMs: fixedNowMs },
    );
    assert.equal(missingSig.ok, false);
    assert.equal(missingSig.error, 'missing_signature');

    const missingTs = verifyDashboardSignature(
      {
        method: 'GET',
        originalUrl: '/dashboard',
        headers: { [SIGNATURE_HEADER]: `sha256=${'a'.repeat(64)}` },
      },
      { secret: TEST_SECRET, nowMs: fixedNowMs },
    );
    assert.equal(missingTs.ok, false);
    assert.equal(missingTs.error, 'missing_timestamp');

    const invalidTs = verifyDashboardSignature(
      {
        method: 'GET',
        originalUrl: '/dashboard',
        headers: {
          [SIGNATURE_HEADER]: `sha256=${'a'.repeat(64)}`,
          [TIMESTAMP_HEADER]: 'not-a-timestamp',
        },
      },
      { secret: TEST_SECRET, nowMs: fixedNowMs },
    );
    assert.equal(invalidTs.ok, false);
    assert.equal(invalidTs.error, 'invalid_timestamp');

    const wrongSig = verifyDashboardSignature(
      {
        method: 'GET',
        originalUrl: '/dashboard',
        headers: {
          [SIGNATURE_HEADER]: `sha256=${'0'.repeat(64)}`,
          [TIMESTAMP_HEADER]: String(fixedNowSec),
        },
      },
      { secret: TEST_SECRET, nowMs: fixedNowMs },
    );
    assert.equal(wrongSig.ok, false);
    assert.equal(wrongSig.error, 'invalid_signature');
  });
});

describe('requireDashboard HMAC integration (#607)', () => {
  const prevSecret = process.env.DASHBOARD_HMAC_SECRET;

  beforeEach(() => {
    db.prepare(`DELETE FROM dashboards`).run();
    db.prepare(`DELETE FROM users`).run();
    process.env.DASHBOARD_HMAC_SECRET = TEST_SECRET;
  });

  afterEach(() => {
    if (prevSecret === undefined) {
      delete process.env.DASHBOARD_HMAC_SECRET;
    } else {
      process.env.DASHBOARD_HMAC_SECRET = prevSecret;
    }
  });

  it('allows authenticated request with valid X-Dashboard-Signature and attaches req.dashboard', () => {
    const { userId, dashboardId } = seedUserWithDashboard();
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signDashboardRequest({
      secret: TEST_SECRET,
      timestamp: ts,
      method: 'GET',
      path: '/dashboard',
    });

    const result = runMiddleware(requireDashboard, {
      user: { id: userId },
      method: 'GET',
      originalUrl: '/dashboard',
      headers: {
        [SIGNATURE_HEADER]: sig,
        [TIMESTAMP_HEADER]: ts,
      },
    });

    assert.equal(result.nextCalled, true);
    assert.equal(result.statusCode, null);
    assert.equal(result.req.dashboard.id, dashboardId);
    assert.equal(result.req.dashboardSignatureVerified, true);
  });

  it('returns 401 with descriptive error code on invalid or expired signature', () => {
    const { userId } = seedUserWithDashboard();
    const expiredTs = String(Math.floor(Date.now() / 1000) - 600);
    const expiredSig = signDashboardRequest({
      secret: TEST_SECRET,
      timestamp: expiredTs,
      method: 'GET',
      path: '/dashboard',
    });

    const expiredRes = runMiddleware(requireDashboard, {
      user: { id: userId },
      method: 'GET',
      originalUrl: '/dashboard',
      headers: {
        [SIGNATURE_HEADER]: expiredSig,
        [TIMESTAMP_HEADER]: expiredTs,
      },
    });
    assert.equal(expiredRes.statusCode, 401);
    assert.equal(expiredRes.body.error, 'expired_signature');
    assert.equal(expiredRes.nextCalled, false);

    const invalidRes = runMiddleware(requireDashboard, {
      user: { id: userId },
      method: 'GET',
      originalUrl: '/dashboard',
      headers: {
        [SIGNATURE_HEADER]: `sha256=${'f'.repeat(64)}`,
        [TIMESTAMP_HEADER]: String(Math.floor(Date.now() / 1000)),
      },
    });
    assert.equal(invalidRes.statusCode, 401);
    assert.equal(invalidRes.body.error, 'invalid_signature');
    assert.equal(invalidRes.nextCalled, false);
  });

  it('standalone createDashboardSignatureMiddleware fails closed when secret is unset', () => {
    const mw = createDashboardSignatureMiddleware({ getSecret: () => undefined });
    const res = runMiddleware(mw, { method: 'GET', originalUrl: '/dashboard', headers: {} });
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, 'invalid_signature');
    assert.equal(res.nextCalled, false);
  });
});
