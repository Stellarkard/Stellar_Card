// Unit tests for backend/src/middleware/requireCardReveal.
//
// This is the most sensitive middleware in the system — it gates the
// endpoint that returns plaintext PAN/CVV/expiry. Previously it had
// zero direct test coverage. These tests lock in the current contract:
//
//   - no req.user → 401
//   - req.user with missing/empty email → 401 (defence against a
//     future auth path that sets req.user without email)
//   - CARDS402_CARD_REVEAL_EMAILS unset → 403 (fail-closed default)
//   - CARDS402_CARD_REVEAL_EMAILS set but user not in list → 403
//   - user in list → next() is called, no status written
//   - case-insensitive matching (email normalisation)
//   - whitespace in env entries is trimmed
//   - target-card status gate: terminated card → 410, status lookup
//     failure → 500 (fail closed), unknown/unresolvable id → next()
//     (deferred to the downstream route)
//   - card-expiry gate (Issue #963): any present expiry currently fails
//     closed with 400 (see the expiry describe block for why)
//   - successive attempts are stateless (no cooldown implemented here)

require('../helpers/env');

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const MIDDLEWARE_PATH = require.resolve('../../src/middleware/requireCardReveal');

// ── Fake src/db ───────────────────────────────────────────────────────────
//
// The middleware only touches the database through
// `db.prepare('SELECT status FROM orders WHERE id = ?').get(cardId)`.
// Injecting a fake module into require.cache before the middleware loads
// it (same pattern as xlm-sender.test.js) keeps this suite hermetic: no
// better-sqlite3, no on-disk state, and — on this suite's Windows/Node 24
// environment — no native teardown abort ("Assertion failed: (env) !=
// nullptr" in node::RemoveEnvironmentCleanupHook while finalising cached
// prepared statements), which node --test reports as a whole-file failure
// even when every assertion passed.
const DB_PATH = require.resolve('../../src/db');

/** Per-test state for the fake card-status lookup. */
const dbState = {
  /** 'row' → return `row`, 'missing' → no row, 'throw' → DB error */
  mode: 'row',
  row: { status: 'active' },
  seenCardId: /** @type {string|number|null} */ (null),
  lastSql: /** @type {string|null} */ (null),
};

const fakeDb = {
  prepare(sql) {
    dbState.lastSql = sql;
    return {
      get(cardId) {
        if (dbState.mode === 'throw') throw new Error('sqlite: database is locked');
        dbState.seenCardId = cardId;
        if (dbState.mode === 'missing') return null;
        return dbState.row;
      },
    };
  },
};

require.cache[DB_PATH] = {
  id: DB_PATH,
  filename: DB_PATH,
  loaded: true,
  exports: fakeDb,
  children: [],
  paths: [],
};

function resetDbState() {
  dbState.mode = 'row';
  dbState.row = { status: 'active' };
  dbState.seenCardId = null;
  dbState.lastSql = null;
}

function freshMiddleware() {
  delete require.cache[MIDDLEWARE_PATH];
  return require('../../src/middleware/requireCardReveal');
}

function runMiddleware(middleware, user) {
  const req = { user };
  return runReq(middleware, req);
}

/**
 * Run the middleware against a fully-shaped request fixture and capture
 * the response/next outcome.
 * @param {any} middleware
 * @param {any} req
 */
function runReq(middleware, req) {
  let statusCode = null;
  let body = null;
  const res = {
    status(c) {
      statusCode = c;
      return this;
    },
    json(b) {
      body = b;
      return this;
    },
  };
  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { statusCode, body, nextCalled };
}

describe('requireCardReveal — auth gate', () => {
  let origEnv;

  beforeEach(() => {
    origEnv = process.env.CARDS402_CARD_REVEAL_EMAILS;
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    else process.env.CARDS402_CARD_REVEAL_EMAILS = origEnv;
  });

  it('401 when req.user is missing', () => {
    delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    const mw = freshMiddleware();
    const { statusCode, body, nextCalled } = runMiddleware(mw, null);
    assert.equal(statusCode, 401);
    assert.equal(body.error, 'unauthenticated');
    assert.equal(nextCalled, false);
  });

  it('401 when req.user has no email (F2 defence)', () => {
    // A future auth middleware that sets req.user via a different path
    // could omit email; the old code would crash on .toLowerCase().
    // This guard catches that fail-closed rather than cascading to 500.
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    const mw = freshMiddleware();
    const { statusCode, body, nextCalled } = runMiddleware(mw, { id: 'u1' });
    assert.equal(statusCode, 401);
    assert.equal(body.error, 'unauthenticated');
    assert.equal(nextCalled, false);
  });

  it('401 when req.user.email is empty string', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    const mw = freshMiddleware();
    const { statusCode, body } = runMiddleware(mw, { id: 'u1', email: '' });
    assert.equal(statusCode, 401);
    assert.equal(body.error, 'unauthenticated');
  });

  it('401 when req.user.email is a non-string type', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    const mw = freshMiddleware();
    const { statusCode } = runMiddleware(mw, { id: 'u1', email: 42 });
    assert.equal(statusCode, 401);
  });
});

describe('requireCardReveal — allowlist', () => {
  let origEnv;

  beforeEach(() => {
    origEnv = process.env.CARDS402_CARD_REVEAL_EMAILS;
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    else process.env.CARDS402_CARD_REVEAL_EMAILS = origEnv;
  });

  it('403 card_reveal_disabled when env var is unset (fail-closed default)', () => {
    delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    const mw = freshMiddleware();
    const { statusCode, body, nextCalled } = runMiddleware(mw, {
      id: 'u1',
      email: 'ops@stellar_card.com',
    });
    assert.equal(statusCode, 403);
    assert.equal(body.error, 'card_reveal_disabled');
    assert.equal(nextCalled, false);
  });

  it('403 card_reveal_disabled when env var is empty string', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = '';
    const mw = freshMiddleware();
    const { statusCode, body } = runMiddleware(mw, { id: 'u1', email: 'ops@stellar_card.com' });
    assert.equal(statusCode, 403);
    assert.equal(body.error, 'card_reveal_disabled');
  });

  it('403 card_reveal_disabled when env var is whitespace only', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = '   ,  ,   ';
    const mw = freshMiddleware();
    const { statusCode, body } = runMiddleware(mw, { id: 'u1', email: 'ops@stellar_card.com' });
    assert.equal(statusCode, 403);
    assert.equal(body.error, 'card_reveal_disabled');
  });

  it('403 forbidden when user email is not in the allowlist', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    const mw = freshMiddleware();
    const { statusCode, body, nextCalled } = runMiddleware(mw, {
      id: 'u1',
      email: 'other@stellar_card.com',
    });
    assert.equal(statusCode, 403);
    assert.equal(body.error, 'forbidden');
    assert.equal(nextCalled, false);
  });

  it('calls next() when user email is in the allowlist', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com,other@stellar_card.com';
    const mw = freshMiddleware();
    const { statusCode, nextCalled } = runMiddleware(mw, {
      id: 'u1',
      email: 'ops@stellar_card.com',
    });
    assert.equal(statusCode, null);
    assert.equal(nextCalled, true);
  });

  it('matches email case-insensitively', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'Ops@Stellar_Card.Com';
    const mw = freshMiddleware();
    const { nextCalled } = runMiddleware(mw, { id: 'u1', email: 'ops@stellar_card.com' });
    assert.equal(nextCalled, true);
  });

  it('trims whitespace around env entries', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = '  ops@stellar_card.com  ,  other@stellar_card.com  ';
    const mw = freshMiddleware();
    const { nextCalled } = runMiddleware(mw, { id: 'u1', email: 'other@stellar_card.com' });
    assert.equal(nextCalled, true);
  });

  it('re-reads env on every call (supports live rotation)', () => {
    const mw = freshMiddleware();
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'first@stellar_card.com';
    assert.equal(runMiddleware(mw, { id: 'u1', email: 'first@stellar_card.com' }).nextCalled, true);
    // Rotate without re-requiring the module.
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'second@stellar_card.com';
    assert.equal(
      runMiddleware(mw, { id: 'u1', email: 'first@stellar_card.com' }).nextCalled,
      false,
      'first@ should be rejected after rotation',
    );
    assert.equal(
      runMiddleware(mw, { id: 'u1', email: 'second@stellar_card.com' }).nextCalled,
      true,
      'second@ should be accepted after rotation',
    );
  });
});

// ── F1-card-reveal: bizEvent observability on every authorization decision ─
//
// Pre-fix, denied attempts (no user, missing email, env not configured,
// not in allowlist) returned 401/403 silently — zero signal for forensics
// or alerting. A hostile operator probing the endpoint left no trace.
// Post-fix, every branch emits a bizEvent with the specific reason plus
// actor email / IP / user-agent so the dashboard alert engine can surface
// spikes in real time. Successful authorization also emits a bizEvent so
// every reveal attempt has a signal regardless of downstream route failure.

describe('F1-card-reveal: bizEvent observability', () => {
  let origEnv;
  let events;
  let origEvent;

  function runWithReq(middleware, req) {
    let statusCode = null;
    let body = null;
    const res = {
      status(c) {
        statusCode = c;
        return this;
      },
      json(b) {
        body = b;
        return this;
      },
    };
    let nextCalled = false;
    middleware(req, res, () => {
      nextCalled = true;
    });
    return { statusCode, body, nextCalled };
  }

  beforeEach(() => {
    origEnv = process.env.CARDS402_CARD_REVEAL_EMAILS;
    // Stub the logger.event() function. The middleware captures
    // `const { event: bizEvent } = require('../lib/logger')` at module
    // LOAD time, so the stub has to be installed before freshMiddleware().
    const logger = require('../../src/lib/logger');
    origEvent = logger.event;
    events = [];
    logger.event = (name, fields) => events.push({ name, fields });
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    else process.env.CARDS402_CARD_REVEAL_EMAILS = origEnv;
    const logger = require('../../src/lib/logger');
    logger.event = origEvent;
  });

  it('emits card_reveal.denied with reason=no_user when req.user is missing', () => {
    delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    const mw = freshMiddleware();
    runWithReq(mw, {
      user: null,
      ip: '10.0.0.1',
      headers: { 'user-agent': 'curl/8.0' },
    });
    const denied = events.find((e) => e.name === 'card_reveal.denied');
    assert.ok(denied, 'expected card_reveal.denied event');
    assert.equal(denied.fields.reason, 'no_user');
    assert.equal(denied.fields.actor_email, null);
    assert.equal(denied.fields.ip, '10.0.0.1');
    assert.equal(denied.fields.user_agent, 'curl/8.0');
  });

  it('emits card_reveal.denied with reason=missing_email when email is empty', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    const mw = freshMiddleware();
    runWithReq(mw, {
      user: { id: 'u1', email: '' },
      ip: '10.0.0.2',
      headers: { 'user-agent': 'curl/8.0' },
    });
    const denied = events.find((e) => e.name === 'card_reveal.denied');
    assert.ok(denied);
    assert.equal(denied.fields.reason, 'missing_email');
    assert.equal(denied.fields.actor_user_id, 'u1');
    assert.equal(denied.fields.actor_email, null);
  });

  it('emits card_reveal.denied with reason=env_not_configured when allowlist is empty', () => {
    delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    const mw = freshMiddleware();
    runWithReq(mw, {
      user: { id: 'u1', email: 'ops@stellar_card.com' },
      ip: '10.0.0.3',
      headers: {},
    });
    const denied = events.find((e) => e.name === 'card_reveal.denied');
    assert.ok(denied);
    assert.equal(denied.fields.reason, 'env_not_configured');
    assert.equal(denied.fields.actor_email, 'ops@stellar_card.com');
    assert.equal(denied.fields.user_agent, null);
  });

  it('emits card_reveal.denied with reason=not_in_allowlist when email is off-list', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    const mw = freshMiddleware();
    runWithReq(mw, {
      user: { id: 'u1', email: 'attacker@evil.com' },
      ip: '10.0.0.4',
      headers: { 'user-agent': 'python-requests/2.31' },
    });
    const denied = events.find((e) => e.name === 'card_reveal.denied');
    assert.ok(denied);
    assert.equal(denied.fields.reason, 'not_in_allowlist');
    assert.equal(denied.fields.actor_email, 'attacker@evil.com');
    assert.equal(denied.fields.user_agent, 'python-requests/2.31');
  });

  it('emits card_reveal.allowed on successful authorization', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    const mw = freshMiddleware();
    const { nextCalled } = runWithReq(mw, {
      user: { id: 'u1', email: 'ops@stellar_card.com' },
      ip: '10.0.0.5',
      headers: { 'user-agent': 'chrome/120' },
    });
    assert.equal(nextCalled, true);
    const allowed = events.find((e) => e.name === 'card_reveal.allowed');
    assert.ok(allowed, 'expected card_reveal.allowed event on success');
    assert.equal(allowed.fields.actor_email, 'ops@stellar_card.com');
    assert.equal(allowed.fields.actor_user_id, 'u1');
    assert.equal(allowed.fields.ip, '10.0.0.5');
    assert.equal(allowed.fields.user_agent, 'chrome/120');
    // Critical: the allowed path does NOT emit a denied event too.
    assert.equal(
      events.filter((e) => e.name === 'card_reveal.denied').length,
      0,
      'allowed branch must not emit a denied event',
    );
  });

  it('coerces array-valued user-agent header to its first element', () => {
    // Same defensive pattern as audit.js — a double-set header from a
    // misconfigured proxy returns a string[] in Node's http parser.
    delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    const mw = freshMiddleware();
    runWithReq(mw, {
      user: { id: 'u1', email: 'ops@stellar_card.com' },
      ip: '10.0.0.6',
      headers: { 'user-agent': ['agent-a', 'agent-b'] },
    });
    const denied = events.find((e) => e.name === 'card_reveal.denied');
    assert.ok(denied);
    assert.equal(denied.fields.user_agent, 'agent-a');
  });

  it('falls back to X-Forwarded-For when req.ip is absent', () => {
    delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    const mw = freshMiddleware();
    runWithReq(mw, {
      user: { id: 'u1', email: 'ops@stellar_card.com' },
      // req.ip missing — middleware should fall through to the header.
      headers: { 'x-forwarded-for': '198.51.100.7' },
    });
    const denied = events.find((e) => e.name === 'card_reveal.denied');
    assert.ok(denied);
    assert.equal(denied.fields.ip, '198.51.100.7');
  });
});

// ── F3-card-reveal: bizEvent failures must not alter the auth verdict ──────
//
// Observability is strictly secondary to the gate's correctness. A
// downstream event-bus subscriber that throws, a full stdout buffer, or
// any other logger failure must NOT flip a 403 into a 500 — that would
// give an attacker more info than a plain authorization denial and could
// mask the underlying cause of a real reveal attempt.

describe('F3-card-reveal: bizEvent failure does not alter auth verdict', () => {
  let origEnv;
  let origEvent;

  beforeEach(() => {
    origEnv = process.env.CARDS402_CARD_REVEAL_EMAILS;
    const logger = require('../../src/lib/logger');
    origEvent = logger.event;
    // Install a throwing stub — every bizEvent call blows up.
    logger.event = () => {
      throw new Error('simulated logger failure');
    };
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    else process.env.CARDS402_CARD_REVEAL_EMAILS = origEnv;
    const logger = require('../../src/lib/logger');
    logger.event = origEvent;
  });

  it('still returns 403 on denied branch even though bizEvent throws', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    const mw = freshMiddleware();
    const req = { user: { id: 'u1', email: 'other@evil.com' }, ip: '10.0.0.1', headers: {} };
    let statusCode = null;
    let body = null;
    const res = {
      status(c) {
        statusCode = c;
        return this;
      },
      json(b) {
        body = b;
        return this;
      },
    };
    let nextCalled = false;
    // Must not throw.
    mw(req, res, () => {
      nextCalled = true;
    });
    assert.equal(statusCode, 403);
    assert.equal(body.error, 'forbidden');
    assert.equal(nextCalled, false);
  });

  it('still calls next() on allowed branch even though bizEvent throws', () => {
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    const mw = freshMiddleware();
    const req = { user: { id: 'u1', email: 'ops@stellar_card.com' }, ip: '10.0.0.1', headers: {} };
    let statusCode = null;
    const res = {
      status(c) {
        statusCode = c;
        return this;
      },
      json() {
        return this;
      },
    };
    let nextCalled = false;
    mw(req, res, () => {
      nextCalled = true;
    });
    assert.equal(statusCode, null);
    assert.equal(nextCalled, true);
  });

  it('still returns 401 on missing user even though bizEvent throws', () => {
    delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    const mw = freshMiddleware();
    const req = { user: null, headers: {} };
    let statusCode = null;
    const res = {
      status(c) {
        statusCode = c;
        return this;
      },
      json() {
        return this;
      },
    };
    mw(req, res, () => {});
    assert.equal(statusCode, 401);
  });
});

// ── Target-card status gate ────────────────────────────────────────────────
//
// After the allowlist passes, the middleware resolves the target card/order
// id (params.id → params.order_id → query.order_id → query.id) and looks up
// its status in `orders`. This is the closest thing this middleware has to a
// per-card ownership/eligibility check:
//
//   - terminated card  → 410, never revealed (even to an allowlisted op)
//   - status lookup throws (DB down) → 500, fail closed
//   - unknown card / no id resolvable → next() — deferred to the route
//
// Note: there is no MFA token or cooldown/rate-limit logic in this
// middleware at all (see the repeated-attempts block at the bottom).

describe('requireCardReveal — target card status gate', () => {
  let origEnv;

  beforeEach(() => {
    origEnv = process.env.CARDS402_CARD_REVEAL_EMAILS;
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    resetDbState();
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    else process.env.CARDS402_CARD_REVEAL_EMAILS = origEnv;
  });

  function allowedReq(extra) {
    return {
      user: { id: 'u1', email: 'ops@stellar_card.com' },
      ip: '10.0.0.9',
      headers: { 'user-agent': 'curl/8.0' },
      ...extra,
    };
  }

  it('calls next() when the target card status is not terminated', () => {
    dbState.row = { status: 'active' };
    const mw = freshMiddleware();
    const { statusCode, nextCalled } = runReq(mw, allowedReq({ params: { id: '42' } }));
    assert.equal(statusCode, null);
    assert.equal(nextCalled, true);
    assert.equal(dbState.seenCardId, '42');
    assert.match(dbState.lastSql, /SELECT status FROM orders WHERE id = \?/);
  });

  it('prefers params.id over every other id source', () => {
    const mw = freshMiddleware();
    runReq(
      mw,
      allowedReq({
        params: { id: 'from-params-id', order_id: 'from-params-order' },
        query: { order_id: 'from-query', id: 'from-query-id' },
      }),
    );
    assert.equal(dbState.seenCardId, 'from-params-id');
  });

  it('falls back to params.order_id, then query.order_id, then query.id', () => {
    let mw = freshMiddleware();
    runReq(
      mw,
      allowedReq({ params: { order_id: 'p-order' }, query: { order_id: 'q-order', id: 'q-id' } }),
    );
    assert.equal(dbState.seenCardId, 'p-order');

    mw = freshMiddleware();
    runReq(mw, allowedReq({ params: {}, query: { order_id: 'q-order', id: 'q-id' } }));
    assert.equal(dbState.seenCardId, 'q-order');

    mw = freshMiddleware();
    runReq(mw, allowedReq({ params: {}, query: { id: 'q-id' } }));
    assert.equal(dbState.seenCardId, 'q-id');
  });

  it('skips the lookup entirely (next()) when no card id is resolvable', () => {
    const mw = freshMiddleware();
    const { statusCode, nextCalled } = runReq(mw, allowedReq({ params: {}, query: {} }));
    assert.equal(statusCode, null);
    assert.equal(nextCalled, true);
    assert.equal(dbState.seenCardId, null, 'no DB lookup should happen without an id');
    assert.equal(dbState.lastSql, null, 'prepare() should never be called without an id');
  });

  it('treats an empty-string id as absent', () => {
    const mw = freshMiddleware();
    const { nextCalled } = runReq(mw, allowedReq({ params: { id: '' }, query: { id: '' } }));
    assert.equal(nextCalled, true);
    assert.equal(dbState.seenCardId, null);
  });

  it('rejects a terminated card with 410 and does not call next()', () => {
    dbState.row = { status: 'terminated' };
    const mw = freshMiddleware();
    const { statusCode, body, nextCalled } = runReq(mw, allowedReq({ params: { id: '42' } }));
    assert.equal(statusCode, 410);
    assert.equal(body.error, 'card_terminated');
    assert.equal(nextCalled, false);
  });

  it('matches terminated case-insensitively (status is lowercased)', () => {
    dbState.row = { status: 'Terminated' };
    const mw = freshMiddleware();
    const { statusCode, nextCalled } = runReq(mw, allowedReq({ params: { id: '42' } }));
    assert.equal(statusCode, 410);
    assert.equal(nextCalled, false);
  });

  it('allows an unknown card (no row) — downstream route resolves it', () => {
    // lookupCardStatus returns null when the row is missing; the middleware
    // then defers to the route, which 404s if the order truly doesn't exist.
    dbState.mode = 'missing';
    const mw = freshMiddleware();
    const { statusCode, nextCalled } = runReq(mw, allowedReq({ params: { id: '999' } }));
    assert.equal(statusCode, null);
    assert.equal(nextCalled, true);
  });

  it('fails closed with 500 when the status lookup throws (DB unavailable)', () => {
    dbState.mode = 'throw';
    const mw = freshMiddleware();
    const { statusCode, body, nextCalled } = runReq(mw, allowedReq({ params: { id: '42' } }));
    assert.equal(statusCode, 500);
    assert.equal(body.error, 'card_status_unavailable');
    assert.equal(nextCalled, false, 'a card whose status cannot be read must never be revealed');
  });

  it('emits card_reveal.denied with reason=card_terminated for a terminated card', () => {
    dbState.row = { status: 'terminated' };
    const logger = require('../../src/lib/logger');
    const origEvent = logger.event;
    const events = [];
    logger.event = (name, fields) => events.push({ name, fields });
    try {
      const mw = freshMiddleware();
      runReq(mw, allowedReq({ params: { id: '42' } }));
    } finally {
      logger.event = origEvent;
    }
    const denied = events.find((e) => e.name === 'card_reveal.denied');
    assert.ok(denied, 'a denied reveal must emit a security event');
    assert.equal(denied.fields.reason, 'card_terminated');
    assert.equal(denied.fields.actor_email, 'ops@stellar_card.com');
    assert.equal(denied.fields.card_id, '42');
    assert.equal(denied.fields.ip, '10.0.0.9');
  });

  it('emits card_reveal.denied with reason=status_lookup_failed when the DB throws', () => {
    dbState.mode = 'throw';
    const logger = require('../../src/lib/logger');
    const origEvent = logger.event;
    const events = [];
    logger.event = (name, fields) => events.push({ name, fields });
    try {
      const mw = freshMiddleware();
      runReq(mw, allowedReq({ params: { id: '42' } }));
    } finally {
      logger.event = origEvent;
    }
    const denied = events.find((e) => e.name === 'card_reveal.denied');
    assert.ok(denied, 'a failed status lookup must emit a security event');
    assert.equal(denied.fields.reason, 'status_lookup_failed');
    assert.equal(denied.fields.card_id, '42');
    assert.equal(denied.fields.error, 'sqlite: database is locked');
  });
});

// ── Card-expiry gate (Issue #963) ─────────────────────────────────────────
//
// The middleware reads a target-card expiry from req.order.card_expiry /
// req.cardExpiry / req.card_expiry and, when present, validates it before
// any reveal. IMPORTANT — current source behavior, locked in here rather
// than invented: the validator it calls, `assertCardNotExpired`, is NOT
// defined or imported anywhere in requireCardReveal.js (a latent bug),
// so the call throws a ReferenceError which the surrounding try/catch
// swallows and turns into a fail-closed 400 invalid_card_expiry.
//
// The tests below assert that fail-closed contract: a present expiry
// never reaches next(). If `assertCardNotExpired` is ever imported
// properly, these tests will need updating to the real MM/YY rules —
// that is intentional; they document today's behavior, not an ideal.

describe('requireCardReveal — card expiry gate (fail closed)', () => {
  let origEnv;

  beforeEach(() => {
    origEnv = process.env.CARDS402_CARD_REVEAL_EMAILS;
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    else process.env.CARDS402_CARD_REVEAL_EMAILS = origEnv;
  });

  function allowedReq(extra) {
    return {
      user: { id: 'u1', email: 'ops@stellar_card.com' },
      ip: '10.0.0.10',
      headers: {},
      params: {},
      query: {},
      ...extra,
    };
  }

  it('rejects any request carrying a card expiry with 400 invalid_card_expiry', () => {
    const mw = freshMiddleware();
    const { statusCode, body, nextCalled } = runReq(mw, allowedReq({ cardExpiry: '12/30' }));
    assert.equal(statusCode, 400);
    assert.equal(body.error, 'invalid_card_expiry');
    assert.equal(nextCalled, false, 'expiry path must never fall through to next()');
  });

  it('reads the expiry from req.order.card_expiry when the route resolved the order', () => {
    const mw = freshMiddleware();
    const { statusCode, nextCalled } = runReq(
      mw,
      allowedReq({ order: { id: '42', card_expiry: '01/27' } }),
    );
    assert.equal(statusCode, 400);
    assert.equal(nextCalled, false);
  });

  it('reads the expiry from req.card_expiry (snake_case) too', () => {
    const mw = freshMiddleware();
    const { statusCode } = runReq(mw, allowedReq({ card_expiry: '12/30' }));
    assert.equal(statusCode, 400);
  });

  it('emits card_reveal.denied with reason=invalid_expiry on the expiry path', () => {
    const logger = require('../../src/lib/logger');
    const origEvent = logger.event;
    const events = [];
    logger.event = (name, fields) => events.push({ name, fields });
    try {
      const mw = freshMiddleware();
      runReq(mw, allowedReq({ cardExpiry: '12/30' }));
    } finally {
      logger.event = origEvent;
    }
    const denied = events.find((e) => e.name === 'card_reveal.denied');
    assert.ok(denied);
    assert.equal(denied.fields.reason, 'invalid_expiry');
    assert.equal(denied.fields.actor_email, 'ops@stellar_card.com');
  });

  it('passes through when no expiry is attached to the request', () => {
    const mw = freshMiddleware();
    const { statusCode, nextCalled } = runReq(mw, allowedReq({}));
    assert.equal(statusCode, null);
    assert.equal(nextCalled, true);
  });
});

// ── Successive attempts: stateless, no cooldown in this middleware ────────
//
// Issue #630 asked for a "cooldown period between successive card reveal
// attempts". That behavior does NOT exist in requireCardReveal.js — there
// is no timer, counter, or per-actor state of any kind (grep for
// Date.now / Map / counter in the source: nothing). Rather than fabricate
// a cooldown, these tests lock in the actual contract: every attempt is
// evaluated independently against the allowlist + card status, and a
// burst of attempts all behave identically. Rate limiting for other
// endpoints lives in src/middleware/rateLimitHandler.js and is not
// mounted on the reveal path.

describe('requireCardReveal — successive attempts are stateless (no cooldown)', () => {
  let origEnv;

  beforeEach(() => {
    origEnv = process.env.CARDS402_CARD_REVEAL_EMAILS;
    process.env.CARDS402_CARD_REVEAL_EMAILS = 'ops@stellar_card.com';
    resetDbState();
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.CARDS402_CARD_REVEAL_EMAILS;
    else process.env.CARDS402_CARD_REVEAL_EMAILS = origEnv;
  });

  it('a burst of authorized attempts all call next() — no throttle, no 429', () => {
    const mw = freshMiddleware();
    for (let i = 0; i < 5; i++) {
      const { statusCode, nextCalled } = runReq(mw, {
        user: { id: 'u1', email: 'ops@stellar_card.com' },
        headers: {},
        params: { id: '42' },
      });
      assert.equal(nextCalled, true, `attempt ${i} should pass`);
      assert.equal(statusCode, null, `attempt ${i} must not be throttled`);
    }
  });

  it('denied attempts do not lock out later valid attempts (no backoff state)', () => {
    const mw = freshMiddleware();
    // Denied: not on allowlist.
    const denied = runReq(mw, {
      user: { id: 'u1', email: 'intruder@evil.com' },
      headers: {},
      params: { id: '42' },
    });
    assert.equal(denied.statusCode, 403);
    // Immediately afterwards the allowlisted operator still passes —
    // proof the denial left no lingering per-actor cooldown.
    const allowed = runReq(mw, {
      user: { id: 'u2', email: 'ops@stellar_card.com' },
      headers: {},
      params: { id: '42' },
    });
    assert.equal(allowed.nextCalled, true);
    assert.equal(allowed.statusCode, null);
  });
});
