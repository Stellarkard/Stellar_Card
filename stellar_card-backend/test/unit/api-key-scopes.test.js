// Unit tests for API key scopes (#629): the parser, the validator, and the
// requireScope middleware in isolation. Route-level behaviour is covered in
// test/integration/api-key-scopes.test.js.

require('../helpers/env');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  KNOWN_API_KEY_SCOPES,
  defaultScopes,
  parseStoredScopes,
  normalizeScopes,
} = require('../../src/lib/api-key-scopes');
const { requireScope } = require('../../src/middleware/requireAuth');

function fakeRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

describe('api-key-scopes.parseStoredScopes', () => {
  it('treats a NULL column (legacy key) as full access', () => {
    assert.deepEqual(parseStoredScopes(null), [...KNOWN_API_KEY_SCOPES]);
    assert.deepEqual(parseStoredScopes(undefined), defaultScopes());
  });

  it('returns exactly the stored array', () => {
    assert.deepEqual(parseStoredScopes('["orders:read"]'), ['orders:read']);
  });

  it('fails closed on malformed JSON', () => {
    assert.deepEqual(parseStoredScopes('{not json'), []);
  });

  it('fails closed when the JSON is not an array', () => {
    assert.deepEqual(parseStoredScopes('"orders:read"'), []);
    assert.deepEqual(parseStoredScopes('{"0":"orders:read"}'), []);
  });

  it('drops non-string entries rather than granting them', () => {
    assert.deepEqual(parseStoredScopes('["orders:read", 7, null, {"x":1}]'), ["orders:read"]);
  });

  it('grants nothing for an empty array', () => {
    assert.deepEqual(parseStoredScopes('[]'), []);
  });
});

describe('api-key-scopes.normalizeScopes', () => {
  it('accepts known scopes and returns them sorted and de-duplicated', () => {
    const result = normalizeScopes(['orders:read', 'orders:create', 'orders:read']);
    assert.deepEqual(result, { ok: true, scopes: ['orders:create', 'orders:read'] });
  });

  it('rejects a non-array', () => {
    for (const bad of ['orders:read', 1, null, { 0: 'orders:read' }]) {
      const result = normalizeScopes(bad);
      assert.equal(result.ok, false);
    }
  });

  it('rejects an empty array, which would create a key that can do nothing', () => {
    assert.equal(normalizeScopes([]).ok, false);
  });

  it('rejects an unknown scope and names the allowed list', () => {
    const result = normalizeScopes(['orders:read', 'admin:*']);
    assert.equal(result.ok, false);
    assert.match(result.message, /unknown scope "admin:\*"/);
    assert.match(result.message, /orders:create/);
  });

  it('rejects non-string scope entries', () => {
    assert.equal(normalizeScopes([42]).ok, false);
    assert.equal(normalizeScopes([null]).ok, false);
  });
});

describe('requireScope middleware', () => {
  it('passes when the key holds the required scope', () => {
    let called = false;
    const req = { apiKey: { scopes: ['orders:create'] } };
    requireScope('orders:create')(req, fakeRes(), () => {
      called = true;
    });
    assert.equal(called, true);
  });

  it('returns 403 INSUFFICIENT_SCOPE when the key lacks the scope', () => {
    const res = fakeRes();
    let called = false;
    requireScope('orders:create')({ apiKey: { scopes: ['orders:read'] } }, res, () => {
      called = true;
    });
    assert.equal(called, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.error, 'INSUFFICIENT_SCOPE');
    assert.equal(res.body.required_scope, 'orders:create');
  });

  it('passes session requests that carry no API key', () => {
    let called = false;
    requireScope('orders:create')({}, fakeRes(), () => {
      called = true;
    });
    assert.equal(called, true);
  });

  it('does not treat a substring or prefix as a match', () => {
    const res = fakeRes();
    requireScope('orders:read')({ apiKey: { scopes: ['orders:read_all'] } }, res, () => {});
    assert.equal(res.statusCode, 403);
  });
});
