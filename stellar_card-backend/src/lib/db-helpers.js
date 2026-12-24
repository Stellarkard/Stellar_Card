// @ts-check
// Typed wrappers around better-sqlite3 queries. The raw db.prepare().get()
// returns `unknown` under checkJs, which forces `/** @type {any} */` casts
// on every query call site. These helpers centralise the cast so route
// handlers can be type-clean without annotation noise.
//
// Every statement that runs through these wrappers also records a
// `db.query` Sentry breadcrumb (issue #632): the normalised statement text
// and its duration, never the bound parameters. `iterate` is deliberately
// excluded — it returns a lazy iterator, so timing the call would measure
// statement preparation rather than query execution.

const db = require('../db');
// Required as a namespace (not destructured) so tests can spy on the
// recorder by replacing the property on this object.
const sentryConfig = require('./sentry-config');

/**
 * Time one statement and record a `db.query` breadcrumb for it, whether it
 * succeeds or throws.
 *
 * Only `sql` and the timing reach Sentry; the bound `params` are never
 * passed on, so no parameter value can leave the process through a crumb.
 *
 * @template T
 * @param {string} sql
 * @param {() => T} execute runs the statement
 * @param {(result: T) => number} [count] derives the row/change count, when one exists
 * @returns {T} whatever the statement returned
 */
function withQueryBreadcrumb(sql, execute, count) {
  const startedAt = Date.now();
  try {
    const result = execute();
    sentryConfig.addDbQueryBreadcrumb({
      sql,
      durationMs: Date.now() - startedAt,
      rowCount: count ? count(result) : undefined,
    });
    return result;
  } catch (err) {
    sentryConfig.addDbQueryBreadcrumb({ sql, durationMs: Date.now() - startedAt, failed: true });
    throw err;
  }
}

/**
 * Run a SELECT that returns a single row (or undefined).
 * @param {string} sql
 * @param  {...any} params
 * @returns {any}
 */
function getOne(sql, ...params) {
  return withQueryBreadcrumb(
    sql,
    () => db.prepare(sql).get(...params),
    (row) => (row === undefined || row === null ? 0 : 1),
  );
}

/**
 * Run a SELECT that returns an array of rows.
 * @param {string} sql
 * @param  {...any} params
 * @returns {any[]}
 */
function getAll(sql, ...params) {
  return withQueryBreadcrumb(
    sql,
    () => db.prepare(sql).all(...params),
    (rows) => rows.length,
  );
}

/**
 * Run a mutating statement (INSERT/UPDATE/DELETE).
 * @param {string} sql
 * @param  {...any} params
 * @returns {import('better-sqlite3').RunResult}
 */
function run(sql, ...params) {
  return withQueryBreadcrumb(
    sql,
    () => db.prepare(sql).run(...params),
    (result) => result.changes,
  );
}

/**
 * Return an iterator for streaming rows (e.g. CSV export).
 * @param {string} sql
 * @param  {...any} params
 * @returns {IterableIterator<any>}
 */
function iterate(sql, ...params) {
  return db.prepare(sql).iterate(...params);
}

module.exports = { getOne, getAll, run, iterate, _withQueryBreadcrumb: withQueryBreadcrumb };
