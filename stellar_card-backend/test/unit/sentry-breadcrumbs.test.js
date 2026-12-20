// Unit tests for the breadcrumb helpers in lib/sentry-config.js and their
// wiring in lib/db-helpers.js (issue #632).
//
// Nothing here talks to sentry.io, for the same two reasons documented in
// sentry-config.test.js:
//
//   1. The crumb builders are pure and exported under `_`-prefixed names,
//      so category, level, duration and sanitisation can be asserted
//      directly with no client, no transport and no network.
//   2. The public recorders are hard no-ops until initSentry() succeeds,
//      and the test environment never sets SENTRY_DSN — which this suite
//      asserts by spying on Sentry.addBreadcrumb instead of initialising.
//
// The db-helpers wiring is exercised against a fake `src/db` injected into
// require.cache (the pattern test/unit/xlm-sender.test.js uses), so no real
// better-sqlite3 database is opened here.

require('../helpers/env');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const sentry = require('../../src/lib/sentry-config');

// ── db.query crumbs ──────────────────────────────────────────────────────────

describe('breadcrumbs - db.query crumb', () => {
  it('records category, rounded duration and row count', () => {
    const crumb = sentry._buildDbQueryCrumb({
      sql: 'SELECT id FROM orders WHERE merchant_id = ?',
      durationMs: 12.4,
      rowCount: 3,
    });

    assert.equal(crumb.type, 'query');
    assert.equal(crumb.category, 'db.query');
    assert.equal(crumb.level, 'info');
    assert.equal(crumb.data.duration_ms, 12);
    assert.equal(crumb.data.row_count, 3);
    assert.equal(crumb.data.ok, true);
    assert.equal(crumb.data.slow, false);
  });

  it('stays at info exactly at the 500ms threshold and warns above it', () => {
    assert.equal(sentry._buildDbQueryCrumb({ sql: 'SELECT 1', durationMs: 500 }).level, 'info');
    assert.equal(sentry._buildDbQueryCrumb({ sql: 'SELECT 1', durationMs: 500 }).data.slow, false);

    const slow = sentry._buildDbQueryCrumb({ sql: 'SELECT 1', durationMs: 501 });
    assert.equal(slow.level, 'warning');
    assert.equal(slow.data.slow, true);
  });

  it('warns and flags ok:false when the statement threw', () => {
    const crumb = sentry._buildDbQueryCrumb({
      sql: 'UPDATE api_keys SET agent_state = ? WHERE id = ?',
      durationMs: 3,
      failed: true,
    });

    assert.equal(crumb.level, 'warning');
    assert.equal(crumb.data.ok, false);
    assert.equal(crumb.data.row_count, null);
  });

  it('strips string literals, numeric literals and comments from the statement', () => {
    const sql = `
      -- lookup a specific merchant
      SELECT id, email FROM merchants
      WHERE email = 'buyer@example.com'
        AND balance > 42.5
        AND id IN (/* primary */ 7, 9)
    `;

    const crumb = sentry._buildDbQueryCrumb({ sql, durationMs: 1 });
    const query = /** @type {string} */ (crumb.data.query);

    assert.ok(!query.includes('buyer@example.com'), 'no bound value leaks');
    assert.ok(!query.includes('42.5'), 'no numeric literal leaks');
    assert.ok(!query.includes('lookup a specific merchant'), 'no comment leaks');
    assert.ok(!query.includes('primary'), 'no block comment leaks');
    assert.equal(
      query,
      'SELECT id, email FROM merchants WHERE email = ? AND balance > ? AND id IN ( ?, ?)',
    );
  });

  it('collapses whitespace and truncates long statements', () => {
    const long = `SELECT ${'very_long_column_name, '.repeat(40)} FROM orders`;
    const crumb = sentry._buildDbQueryCrumb({ sql: long, durationMs: 1 });
    const query = /** @type {string} */ (crumb.data.query);

    assert.ok(query.length <= sentry._MAX_QUERY_TEXT, 'bounded query text');
    assert.ok(!/\s{2,}/.test(query), 'whitespace collapsed');
    assert.ok(!query.startsWith(' '), 'trimmed');
  });

  it('handles non-string input without throwing', () => {
    const crumb = sentry._buildDbQueryCrumb({
      sql: /** @type {any} */ (null),
      durationMs: Number.NaN,
    });

    assert.equal(crumb.data.query, '[invalid-sql]');
    assert.equal(crumb.data.duration_ms, null);
    assert.equal(crumb.level, 'info');
  });

  it('records nothing while Sentry is disabled', () => {
    const original = sentry.Sentry.addBreadcrumb;
    let calls = 0;
    sentry.Sentry.addBreadcrumb = () => {
      calls += 1;
    };

    try {
      assert.equal(sentry.isEnabled(), false);
      sentry.addDbQueryBreadcrumb({ sql: 'SELECT 1', durationMs: 1 });
      assert.equal(calls, 0);
    } finally {
      sentry.Sentry.addBreadcrumb = original;
    }
  });
});

// ── http crumbs ──────────────────────────────────────────────────────────────

describe('breadcrumbs - http crumb', () => {
  it('uses the http.vcc category for VCC API calls', () => {
    const crumb = sentry._buildHttpCrumb({
      method: 'post',
      url: 'https://vcc.ctx.com/api/jobs/invoice?api_key=secret',
      status: 201,
      startMs: Date.now() - 25,
    });

    assert.equal(crumb.type, 'http');
    assert.equal(crumb.category, 'http.vcc');
    assert.equal(crumb.level, 'info');
    assert.equal(crumb.data.method, 'POST');
    assert.equal(crumb.data.status_code, 201);
    assert.ok(typeof crumb.data.duration_ms === 'number');
    assert.ok(!String(crumb.data.url).includes('api_key=secret'), 'query string stripped');
  });

  it('uses the stellar.horizon category for Horizon and Soroban RPC calls', () => {
    assert.equal(
      sentry._buildHttpCrumb({
        method: 'GET',
        url: 'https://horizon.stellar.org/ledgers?cursor=1',
        status: 200,
        startMs: Date.now(),
      }).category,
      'stellar.horizon',
    );
    assert.equal(
      sentry._buildHttpCrumb({
        method: 'GET',
        url: 'https://soroban-rpc.testnet.stellar.gateway.fm',
        status: 200,
        startMs: Date.now(),
      }).category,
      'stellar.horizon',
    );
  });

  it('classifies anything else as external', () => {
    assert.equal(
      sentry._buildHttpCrumb({ method: 'GET', url: 'https://example.com/x', status: 200 }).category,
      'http.external',
    );
  });

  it('maps status codes to levels, including the no-response case', () => {
    const levelFor = (status) =>
      sentry._buildHttpCrumb({ method: 'GET', url: 'https://example.com/x', status }).level;

    assert.equal(levelFor(404), 'debug');
    assert.equal(levelFor(429), 'warning');
    assert.equal(levelFor(500), 'error');
    assert.equal(levelFor(undefined), 'error'); // network failure
  });

  it('redacts sensitive extra fields and records no status when absent', () => {
    const crumb = sentry._buildHttpCrumb({
      method: 'GET',
      url: 'https://example.com/x',
      startMs: Date.now(),
      extra: { token: 'abc123', label: 'vcc', attempt: 2 },
    });

    assert.equal(crumb.data.token, '[redacted]');
    assert.equal(crumb.data.label, 'vcc');
    assert.equal(crumb.data.attempt, 2);
    assert.equal(crumb.data.status_code, undefined);
  });

  it('records nothing while Sentry is disabled', () => {
    const original = sentry.Sentry.addBreadcrumb;
    let calls = 0;
    sentry.Sentry.addBreadcrumb = () => {
      calls += 1;
    };

    try {
      sentry.addHttpBreadcrumb({
        method: 'GET',
        url: 'https://horizon.stellar.org/ledgers',
        status: 200,
        startMs: Date.now(),
      });
      assert.equal(calls, 0);
    } finally {
      sentry.Sentry.addBreadcrumb = original;
    }
  });
});

// ── attachment to captured errors ────────────────────────────────────────────

describe('breadcrumbs - attachment to error events', () => {
  it('keeps db.query and http crumbs on the event and redacts their data', () => {
    const dbCrumb = sentry._buildDbQueryCrumb({ sql: 'SELECT 1', durationMs: 4 });
    const httpCrumb = sentry._buildHttpCrumb({
      method: 'GET',
      url: 'https://horizon.stellar.org/ledgers',
      status: 200,
      startMs: Date.now(),
      extra: { api_key: 'should-not-appear' },
    });

    const event = sentry._scrubEvent({
      message: 'boom',
      breadcrumbs: [dbCrumb, httpCrumb],
    });

    assert.equal(event.breadcrumbs.length, 2);
    assert.equal(event.breadcrumbs[0].category, 'db.query');
    assert.equal(event.breadcrumbs[1].category, 'stellar.horizon');
    assert.equal(event.breadcrumbs[1].data.api_key, '[redacted]');
    assert.ok(!JSON.stringify(event).includes('should-not-appear'));
  });
});

// ── db-helpers wiring ────────────────────────────────────────────────────────

describe('breadcrumbs - db-helpers instrumentation', () => {
  // Inject a fake `src/db` so requiring db-helpers never opens better-sqlite3.
  const dbPath = require.resolve('../../src/db');
  const originalDbModule = require.cache[dbPath];
  const statements = [];

  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    children: [],
    paths: [],
    exports: {
      prepare(sql) {
        statements.push(sql);
        return {
          get: () => ({ id: 1 }),
          all: () => [{ id: 1 }, { id: 2 }],
          run: () => ({ changes: 1 }),
          iterate: () => [][Symbol.iterator](),
        };
      },
    },
  };

  const helpers = require('../../src/lib/db-helpers');
  const sentryConfig = require('../../src/lib/sentry-config');

  if (originalDbModule) {
    require.cache[dbPath] = originalDbModule;
  } else {
    delete require.cache[dbPath];
  }

  /** Replace the recorder with a spy for the duration of one test. */
  function spyOnRecorder(run) {
    const calls = [];
    const original = sentryConfig.addDbQueryBreadcrumb;
    sentryConfig.addDbQueryBreadcrumb = (opts) => {
      calls.push(opts);
    };
    try {
      run(calls);
    } finally {
      sentryConfig.addDbQueryBreadcrumb = original;
    }
  }

  it('records a crumb per statement with duration and row count', () => {
    spyOnRecorder((calls) => {
      helpers.getOne('SELECT * FROM merchants WHERE id = ?', 'm-1');
      helpers.getAll('SELECT * FROM orders WHERE merchant_id = ?', 'm-1');
      helpers.run('UPDATE orders SET status = ? WHERE id = ?', 'paid', 'o-1');

      assert.equal(calls.length, 3);
      assert.equal(calls[0].sql, 'SELECT * FROM merchants WHERE id = ?');
      assert.equal(calls[0].rowCount, 1);
      assert.equal(calls[1].rowCount, 2);
      assert.equal(calls[2].rowCount, 1);
      for (const call of calls) {
        assert.ok(typeof call.durationMs === 'number');
        assert.ok(!('failed' in call) || call.failed === false);
      }
    });
  });

  it('never forwards bound parameters to the recorder', () => {
    spyOnRecorder((calls) => {
      helpers.getOne('SELECT * FROM merchants WHERE email = ?', 'buyer@example.com');

      assert.equal(calls.length, 1);
      assert.deepEqual(Object.keys(calls[0]).sort(), ['durationMs', 'rowCount', 'sql']);
      assert.ok(!JSON.stringify(calls).includes('buyer@example.com'));
    });
  });

  it('records a failed statement and re-throws the original error', () => {
    const helpers2 = require('../../src/lib/db-helpers');
    const boom = new Error('no such table: missing');

    spyOnRecorder((calls) => {
      assert.throws(
        () =>
          helpers2._withQueryBreadcrumb('SELECT * FROM missing', () => {
            throw boom;
          }),
        /no such table: missing/,
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0].sql, 'SELECT * FROM missing');
      assert.equal(calls[0].failed, true);
      assert.ok(typeof calls[0].durationMs === 'number');
    });
  });

  it('leaves iterate() uninstrumented (a lazy iterator has no meaningful duration)', () => {
    spyOnRecorder((calls) => {
      const iterator = helpers.iterate('SELECT * FROM orders');
      assert.ok(iterator);
      assert.equal(calls.length, 0);
    });
  });
});
