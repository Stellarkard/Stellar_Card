// Unit tests for src/lib/validate.js — the request-validation middleware
// and the field primitives every route schema is built from.
//
// The middleware is exercised directly against fake req/res objects
// rather than through supertest: these tests are about the middleware's
// own contract (which error code, which message, what it writes back
// onto the request), and a real HTTP round-trip would only add rate
// limiters and auth to the things that can go wrong. The route-level
// behaviour is covered by the integration suite.

require('../helpers/env');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { z } = require('zod');
const { Keypair } = require('@stellar/stellar-sdk');

const {
  validate,
  patternString,
  boundedString,
  stellarPublicKey,
  jsonObject,
  boundedIntQuery,
  optionalIsoTimestamp,
  orderIdParam,
  FulfillmentCard,
  NON_OBJECT_BODY_MESSAGE,
} = require('../../src/lib/validate');

// ── Test doubles ───────────────────────────────────────────────────────────

function fakeRes() {
  return {
    statusCode: null,
    body: null,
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

/** Run a middleware and report whether it passed or short-circuited. */
function run(middleware, req) {
  const res = mockRes();
  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled };
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

describe('validate() — body shape guard', () => {
  const middleware = validate({
    body: z.object({ email: patternString(EMAIL_SHAPE, 'bad email') }).passthrough(),
    errorCodes: { email: 'invalid_email' },
  });

  // Every one of these used to reach the route's `const { email } =
  // req.body` destructure and surface as a 500.
  for (const [label, body] of [
    ['an undefined body (no Content-Type)', undefined],
    ['a null body', null],
    ['an array body', [{ email: 'a@b.com' }]],
    ['a string body', 'not-an-object'],
  ]) {
    it(`rejects ${label} with invalid_request before the schema runs`, () => {
      const { res, nextCalled } = run(middleware, { body });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.error, 'invalid_request');
      assert.equal(res.body.message, NON_OBJECT_BODY_MESSAGE);
      assert.equal(nextCalled, false);
    });
  }

  it('names the body problem rather than listing every required field', () => {
    // A schema failure would report "bad email"; the shape guard must win
    // so the caller is told the actual problem.
    const { res } = run(middleware, { body: [] });
    assert.notEqual(res.body.message, 'bad email');
  });
});

describe('validate() — error-code mapping', () => {
  const middleware = validate({
    body: z
      .object({
        amount: patternString(/^\d+$/, 'amount must be digits'),
        note: boundedString(4, 'note must be a string', 'note is too long'),
        extra: z.unknown().optional(),
      })
      .passthrough(),
    errorCodes: { amount: 'invalid_amount', note: 'invalid_note' },
  });

  it('maps a failing field to its declared error code', () => {
    const { res } = run(middleware, { body: { amount: 'abc', note: 'ok' } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'invalid_amount');
    assert.equal(res.body.message, 'amount must be digits');
  });

  it('maps a different field to its own code', () => {
    const { res } = run(middleware, { body: { amount: '10', note: 'far too long' } });
    assert.equal(res.body.error, 'invalid_note');
    assert.equal(res.body.message, 'note is too long');
  });

  it('reports the first issue in schema-declaration order when several fail', () => {
    // This is what preserves which error a multiply-invalid request gets:
    // the guards these schemas replaced were sequential `if` statements,
    // so the first declared field has to win.
    const { res } = run(middleware, { body: { amount: 'abc', note: 'far too long' } });
    assert.equal(res.body.error, 'invalid_amount');
  });

  it('falls back to invalid_request for a field with no mapping', () => {
    const withUnmapped = validate({
      body: z.object({ other: patternString(/^x$/, 'must be x') }).passthrough(),
      errorCodes: { amount: 'invalid_amount' },
    });
    const { res } = run(withUnmapped, { body: { other: 'y' } });
    assert.equal(res.body.error, 'invalid_request');
  });

  it('honours a custom defaultErrorCode', () => {
    const withDefault = validate({
      body: z.object({ other: patternString(/^x$/, 'must be x') }).passthrough(),
      defaultErrorCode: 'validation_failed',
    });
    const { res } = run(withDefault, { body: { other: 'y' } });
    assert.equal(res.body.error, 'validation_failed');
  });

  it('keys the code on the first path segment for a nested field', () => {
    const nested = validate({
      body: z.object({ metadata: z.object({ name: z.string('name must be a string') }) }),
      errorCodes: { metadata: 'invalid_metadata' },
    });
    const { res } = run(nested, { body: { metadata: { name: 42 } } });
    assert.equal(res.body.error, 'invalid_metadata');
  });
});

describe('validate() — the non-transformation guarantee', () => {
  // POST /v1/orders hashes the raw request body to build its idempotency
  // fingerprint. A schema that stripped unknown keys or coerced a value
  // would silently change which retries count as identical.
  const middleware = validate({
    body: z.object({ amount_usdc: patternString(/^\d+(\.\d{1,2})?$/, 'bad amount') }).passthrough(),
  });

  it('leaves a valid body byte-identical', () => {
    const req = { body: { amount_usdc: '10.00' } };
    const { nextCalled } = run(middleware, req);
    assert.equal(nextCalled, true);
    assert.deepEqual(req.body, { amount_usdc: '10.00' });
    assert.equal(typeof req.body.amount_usdc, 'string', 'must not coerce to a number');
  });

  it('preserves forward-compatible keys the schema does not declare', () => {
    const req = { body: { amount_usdc: '10.00', future_field: { nested: true } } };
    run(middleware, req);
    assert.deepEqual(req.body.future_field, { nested: true });
  });

  it('does not trim a value that patternString only trims for the test', () => {
    // `{ trim: true }` affects what the pattern is tested against, not
    // what the handler receives — normalisation stays the handler's job.
    const trimming = validate({
      body: z
        .object({ email: patternString(EMAIL_SHAPE, 'bad email', { trim: true }) })
        .passthrough(),
    });
    const req = { body: { email: '  a@b.com  ' } };
    const { nextCalled } = run(trimming, req);
    assert.equal(nextCalled, true);
    assert.equal(req.body.email, '  a@b.com  ');
  });
});

describe('validate() — query and params', () => {
  const middleware = validate({
    query: z.object({
      status: z
        .enum(['delivered', 'failed'], 'status must be one of: delivered, failed')
        .optional(),
      limit: boundedIntQuery({ default: 50, min: 1, max: 100 }),
    }),
    errorCodes: { status: 'invalid_status' },
  });

  it('writes the coerced query back onto the request', () => {
    const req = { query: { limit: '10' } };
    const { nextCalled } = run(middleware, req);
    assert.equal(nextCalled, true);
    assert.equal(req.query.limit, 10);
  });

  it('tolerates a request with no query object at all', () => {
    const req = {};
    const { nextCalled } = run(middleware, req);
    assert.equal(nextCalled, true);
    assert.equal(req.query.limit, 50);
  });

  it('maps a query failure to its error code', () => {
    const { res } = run(middleware, { query: { status: 'delivred' } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'invalid_status');
  });

  it('validates params the same way', () => {
    const byParams = validate({
      params: z.object({ id: patternString(/^[a-f0-9-]{36}$/, 'id must be a uuid') }),
      errorCodes: { id: 'invalid_id' },
    });
    const { res } = run(byParams, { params: { id: 'nope' } });
    assert.equal(res.body.error, 'invalid_id');
  });

  it('checks body before query, so a bad body is reported first', () => {
    const both = validate({
      body: z.object({ a: patternString(/^1$/, 'a must be 1') }).passthrough(),
      query: z.object({ b: patternString(/^2$/, 'b must be 2') }),
      errorCodes: { a: 'invalid_a', b: 'invalid_b' },
    });
    const { res } = run(both, { body: { a: 'x' }, query: { b: 'y' } });
    assert.equal(res.body.error, 'invalid_a');
  });
});

describe('patternString', () => {
  const middleware = validate({
    body: z
      .object({ email: patternString(EMAIL_SHAPE, 'bad email', { trim: true }) })
      .passthrough(),
    errorCodes: { email: 'invalid_email' },
  });

  it('emits the field message for a non-string, not Zod’s "Expected string"', () => {
    for (const email of [42, ['a@b.com'], null, {}, true]) {
      const { res } = run(middleware, { body: { email } });
      assert.equal(res.body.error, 'invalid_email');
      assert.equal(res.body.message, 'bad email', JSON.stringify(email));
    }
  });

  it('emits the field message for a missing key', () => {
    const { res } = run(middleware, { body: {} });
    assert.equal(res.body.error, 'invalid_email');
    assert.equal(res.body.message, 'bad email');
  });

  it('tests the trimmed form when { trim: true }', () => {
    const { nextCalled } = run(middleware, { body: { email: '  a@b.com  ' } });
    assert.equal(nextCalled, true);
  });

  it('tests the raw form by default', () => {
    const strict = validate({
      body: z.object({ email: patternString(EMAIL_SHAPE, 'bad email') }).passthrough(),
    });
    const { res } = run(strict, { body: { email: '  a@b.com  ' } });
    assert.equal(res.statusCode, 400);
  });
});

describe('boundedString', () => {
  const middleware = validate({
    body: z
      .object({ url: boundedString(10, 'url must be a string', 'url is too long') })
      .passthrough(),
    errorCodes: { url: 'invalid_url' },
  });

  it('distinguishes the type failure from the length failure', () => {
    const wrongType = run(middleware, { body: { url: 42 } });
    assert.equal(wrongType.res.body.message, 'url must be a string');

    const tooLong = run(middleware, { body: { url: 'x'.repeat(11) } });
    assert.equal(tooLong.res.body.message, 'url is too long');
  });

  it('accepts a string exactly at the cap', () => {
    const { nextCalled } = run(middleware, { body: { url: 'x'.repeat(10) } });
    assert.equal(nextCalled, true);
  });

  it('accepts the empty string — length is the only bound it applies', () => {
    const { nextCalled } = run(middleware, { body: { url: '' } });
    assert.equal(nextCalled, true);
  });
});

describe('stellarPublicKey', () => {
  const required = z.object({ v: stellarPublicKey('must be a valid G-address') });
  const clears = z.object({
    v: stellarPublicKey('must be a valid G-address').nullable().optional(),
  });

  it('accepts a Stellar G-address generated by the SDK', () => {
    const address = Keypair.random().publicKey();
    assert.equal(required.safeParse({ v: address }).success, true);
  });

  it('rejects a 56-char string with the right shape but a wrong checksum', () => {
    // The retired regex /^G[A-Z2-7]{55}$/ accepted this; StrKey's
    // checksum check is the whole point of the primitive.
    const result = required.safeParse({ v: 'G' + 'A'.repeat(55) });
    assert.equal(result.success, false);
    assert.equal(result.error.issues[0].message, 'must be a valid G-address');
  });

  it('rejects non-strings, including the null/absent the caller did not opt into', () => {
    for (const v of [12345, ['G…'], { address: 'G…' }, null, undefined]) {
      assert.equal(required.safeParse({ v }).success, false, JSON.stringify(v));
    }
  });

  it('treats null and absence as explicit clears when the field opts in', () => {
    // agent/status maps a present-but-null wallet to a DB null ("clear
    // it", distinct from absent = "don't touch it"). The primitive itself
    // stays strict; the caller decides which inputs mean "unset" via
    // .nullable().optional().
    assert.equal(clears.safeParse({}).success, true);
    assert.equal(clears.safeParse({ v: null }).success, true);
  });
});

describe('boundedString as a nullable optional field', () => {
  const schema = z.object({
    detail: boundedString(5, 'must be a string or null', 'too long').nullable().optional(),
  });

  it('accepts absence, null, and in-range strings', () => {
    for (const obj of [{}, { detail: null }, { detail: 'abc' }]) {
      assert.equal(schema.safeParse(obj).success, true, JSON.stringify(obj));
    }
  });

  it('rejects an over-length string with the length message', () => {
    const result = schema.safeParse({ detail: 'abcdef' });
    assert.equal(result.success, false);
    assert.equal(result.error.issues[0].message, 'too long');
  });

  it('still rejects a non-string object', () => {
    const result = schema.safeParse({ detail: { n: 1 } });
    assert.equal(result.success, false);
    assert.equal(result.error.issues[0].message, 'must be a string or null');
  });
});

describe('jsonObject', () => {
  const middleware = validate({
    body: z
      .object({
        metadata: jsonObject(
          64,
          'metadata must be an object',
          'metadata is not serialisable',
          'metadata is too large',
        ),
      })
      .passthrough(),
    errorCodes: { metadata: 'invalid_metadata' },
  });

  it('rejects the three things that are typeof "object" but not maps', () => {
    for (const metadata of [null, [1, 2, 3], []]) {
      const { res } = run(middleware, { body: { metadata } });
      assert.equal(res.body.message, 'metadata must be an object', JSON.stringify(metadata));
    }
  });

  it('rejects a primitive', () => {
    const { res } = run(middleware, { body: { metadata: 'not-an-object' } });
    assert.equal(res.body.message, 'metadata must be an object');
  });

  it('rejects a circular reference as a 400 rather than letting it 500 at the storage site', () => {
    const metadata = { name: 'loop' };
    metadata.self = metadata;
    const { res } = run(middleware, { body: { metadata } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.message, 'metadata is not serialisable');
  });

  it('rejects a throwing toJSON', () => {
    const metadata = {
      toJSON() {
        throw new Error('nope');
      },
    };
    const { res } = run(middleware, { body: { metadata } });
    assert.equal(res.body.message, 'metadata is not serialisable');
  });

  it('rejects a BigInt value, which JSON.stringify throws on', () => {
    const { res } = run(middleware, { body: { metadata: { n: BigInt(1) } } });
    assert.equal(res.body.message, 'metadata is not serialisable');
  });

  it('rejects a BigInt payload as unserialisable rather than throwing', () => {
    const result = schema.safeParse({ v: { n: BigInt(1) } });
    assert.equal(result.success, false);
    assert.equal(result.error.issues[0].message, 'could not be serialized');
  });
});

describe('boundedIntQuery', () => {
  const schema = z.object({
    limit: boundedIntQuery({ default: 20, min: 1, max: 200 }),
  });

  it('passes an in-range integer straight through', () => {
    assert.equal(schema.parse({ limit: '50' }).limit, 50);
  });

  it('already-typed numbers are accepted too', () => {
    // A hand-rolled caller (or a future Express config that parses the
    // query) may hand us a number rather than a string.
    assert.equal(schema.parse({ limit: 50 }).limit, 50);
  });

  it('applies the default when the key is absent or null', () => {
    for (const obj of [{}, { limit: undefined }, { limit: null }]) {
      assert.equal(schema.parse(obj).limit, 20, JSON.stringify(obj));
    }
  });

  it('treats an empty string as absent rather than as zero', () => {
    // `?limit=` is a client that sent the key with no value. parseInt('')
    // is NaN, which the `|| fallback` this replaces also resolved to the
    // default — but the clamp would have turned a parsed 0 into 1.
    assert.equal(schema.parse({ limit: '' }).limit, 20);
  });

  it('clamps into range on both ends', () => {
    assert.equal(schema.parse({ limit: '0' }).limit, 1);
    assert.equal(schema.parse({ limit: '-10' }).limit, 1);
    assert.equal(schema.parse({ limit: '100000' }).limit, 200);
  });

  it('falls back to the default for values that are not numbers at all', () => {
    for (const limit of ['abc', 'NaN', 'Infinity', {}, []]) {
      assert.equal(schema.parse({ limit }).limit, 20, JSON.stringify(limit));
    }
  });

  it('accepts a parseInt-style numeric prefix', () => {
    // parseInt('1e') is 1 and parseInt('12abc') is 12. That is the
    // long-standing `parseInt(x, 10) || fallback` behaviour this
    // replaces, kept deliberately: a client sending "12abc" was already
    // treated as 12 before, and silently changing it to the default
    // would be a wire-contract change for no security benefit. The clamp
    // is what bounds the query, not the strictness of the parse.
    assert.equal(schema.parse({ limit: '1e' }).limit, 1);
    assert.equal(schema.parse({ limit: '12abc' }).limit, 12);
  });

  it('truncates a decimal rather than rounding it', () => {
    // parseInt('3.9') is 3. The previous inline `parseInt(...) || 20`
    // behaved identically; the contract is not "round", it is "truncate".
    assert.equal(schema.parse({ limit: '3.9' }).limit, 3);
  });
});

describe('optionalIsoTimestamp', () => {
  const schema = z.object({ since: optionalIsoTimestamp('bad timestamp') });

  it('keeps a well-formed timestamp byte-identical', () => {
    // These values are compared lexically against created_at, so the
    // middleware must not reformat them into a different shape.
    const value = '2026-04-16T00:00:00.000Z';
    assert.equal(schema.parse({ since: value }).since, value);
  });

  it('treats undefined, null and empty string as "no filter"', () => {
    for (const obj of [{}, { since: undefined }, { since: null }, { since: '' }]) {
      const parsed = schema.parse(obj);
      assert.equal(parsed.since, undefined, JSON.stringify(obj));
    }
  });

  it('rejects an unparseable value', () => {
    for (const since of ['yesterday', '2026-13-45', 'not-a-date']) {
      const result = schema.safeParse({ since });
      assert.equal(result.success, false, since);
      assert.equal(result.error.issues[0].message, 'bad timestamp');
    }
  });

  it('accepts anything Date.parse understands, including odd years', () => {
    // The guard is `!Number.isNaN(Date.parse(x))`, not "looks like an
    // ISO-8601 string". `Date.parse('12345')` resolves to a real instant
    // (year 12345), so it passes. That is a wide but harmless net: the
    // value is only ever used as a `created_at >= ?` bound, and a
    // syntactically valid-but-enormous date matches nothing rather than
    // erroring. Tightening this to a strict ISO check would be a
    // wire-contract change and is deliberately out of scope.
    const parsed = schema.parse({ since: '12345' });
    assert.equal(parsed.since, '12345');
  });

  it('rejects a non-string value instead of coercing it', () => {
    // Date.parse(12345) is NaN, but Date.parse(new Date()) is not — a
    // number or a Date object that slipped through as a "timestamp" must
    // not become a filter bound of the current time. Arrays are the one
    // deliberate exception: Express hands a repeated ?since= key over as
    // an array, and the first value wins (covered below).
    for (const since of [12345, {}, new Date()]) {
      const result = schema.safeParse({ since });
      assert.equal(result.success, false, String(since));
    }
  });

  it('takes the first value when the key is repeated', () => {
    // ?since=a&since=b reaches the handler as an array.
    const parsed = schema.parse({ since: ['2026-04-16T00:00:00.000Z', 'nonsense'] });
    assert.equal(parsed.since, '2026-04-16T00:00:00.000Z');
  });
});

  it('rejects a repeated key whose first value is malformed', () => {
    // Validating only the first element is deliberate (it is the one
    // Express would route into a handler), but "the first one is
    // checked" must not quietly mean "a bad first value is ignored".
    const result = schema.safeParse({ since: ['nonsense', '2026-04-16T00:00:00.000Z'] });
    assert.equal(result.success, false);
  });
});

describe('orderIdParam', () => {
  const schema = z.object({ id: orderIdParam() }).passthrough();

  it('accepts a uuid v4 as generated on the create path', () => {
    const id = require('uuid').v4();
    assert.equal(schema.safeParse({ id }).success, true);
  });

  it('accepts a non-uuid id, since orders are also created by VCC', () => {
    // A UUID pattern here would 400 on a perfectly valid row, turning a
    // schema change into an outage.
    assert.equal(schema.safeParse({ id: 'legacy_order_id-123' }).success, true);
  });

  it('rejects an empty id', () => {
    assert.equal(schema.safeParse({ id: '' }).success, false);
  });

  it('rejects an id at 257 characters and accepts one at 256', () => {
    assert.equal(schema.safeParse({ id: 'a'.repeat(257) }).success, false);
    assert.equal(schema.safeParse({ id: 'a'.repeat(256) }).success, true);
  });

  it('keeps sibling params, so a sub-route can add one', () => {
    // validate() assigns its parse output back onto req.params, so a
    // stripping object would drop anything a future sub-route declares.
    const result = schema.safeParse({ id: 'abc', view: 'full' });
    assert.equal(result.success, true);
    assert.equal(result.data.view, 'full');
  });
});

describe('boundedString with a minLength', () => {
  const schema = z.object({
    name: boundedString(4, 'name is required', 'name is too long', { minLength: 1 }),
  });

  it('treats a present-but-empty value as the same problem as a missing one', () => {
    // Inventing a third message here would mean the caller has to keep
    // it in sync, and the wire contract already says "required" for both.
    const result = schema.safeParse({ name: '' });
    assert.equal(result.success, false);
    assert.equal(result.error.issues[0].message, 'name is required');
  });

  it('keeps the empty-string case out of the length branch', () => {
    // Without the early return, an over-long value could also trip the
    // min check and report two issues for one problem.
    const result = schema.safeParse({ name: 'abcde' });
    assert.equal(result.error.issues.length, 1);
    assert.equal(result.error.issues[0].message, 'name is too long');
  });

  it('defaults to a minLength of 0, so "" is still allowed', () => {
    const open = z.object({ name: boundedString(4, 'bad type', 'too long') });
    assert.equal(open.safeParse({ name: '' }).success, true);
  });
});

describe('FulfillmentCard', () => {
  const valid = { number: '4111111111111111', cvv: '123', expiry: '12/27' };

  it('accepts the minimal shape', () => {
    assert.equal(FulfillmentCard.safeParse(valid).success, true);
  });

  it('treats brand as optional', () => {
    const result = FulfillmentCard.safeParse({ ...valid, brand: 'Visa' });
    assert.equal(result.success, true);
  });

  it('rejects a non-object', () => {
    assert.equal(FulfillmentCard.safeParse(null).success, false);
    assert.equal(FulfillmentCard.safeParse('4111111111111111').success, false);
  });

  it('requires number, cvv and expiry to be non-empty strings', () => {
    // These messages are part of the vcc-callback response contract and
    // must stay byte-identical to the inline schema they replaced.
    for (const field of ['number', 'cvv', 'expiry']) {
      for (const bad of ['', null, undefined, 7]) {
        const result = FulfillmentCard.safeParse({ ...valid, [field]: bad });
        assert.equal(result.success, false, `${field}=${JSON.stringify(bad)} should fail`);
        assert.equal(result.error.issues[0].message, `card.${field} is required`);
      }
    }
  });

  // The vault has no idea how long a PAN is, so an unbounded value would
  // be sealed verbatim and only discovered to be garbage on reveal.
  it('bounds every field that gets sealed', () => {
    for (const [field, overBy] of [
      ['number', 33],
      ['cvv', 9],
      ['expiry', 17],
      ['brand', 129],
    ]) {
      const result = FulfillmentCard.safeParse({ ...valid, [field]: 'x'.repeat(overBy) });
      assert.equal(result.success, false, `${field} should be bounded`);
    }
  });

  it('accepts a value sitting exactly on the cap', () => {
    assert.equal(FulfillmentCard.safeParse({ ...valid, number: '4'.repeat(32) }).success, true);
  });

  it('reports the offending field so the message names the problem', () => {
    const result = FulfillmentCard.safeParse({ ...valid, cvv: 'x'.repeat(9) });
    assert.equal(result.error.issues[0].path[0], 'cvv');
    assert.equal(result.error.issues[0].message, 'card.cvv is too long');
  });
});
