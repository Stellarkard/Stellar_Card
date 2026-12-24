// @ts-check
// Sentry error tracking — initialisation, PII scrubbing, and the Express
// middleware pair.
//
// Design notes, because a few choices here are deliberate and look odd
// without the reasoning:
//
//   1. Everything is gated on "did init actually succeed", not on
//      NODE_ENV. An earlier revision gated every export on
//      `NODE_ENV === 'production'`, which meant captureException() was a
//      hard no-op anywhere else — including in the test suite, so none of
//      the scrubbing logic below could be exercised at all. It also meant
//      a developer pointing SENTRY_DSN at a scratch project to reproduce
//      an issue locally got silence. `initialized` is the single source
//      of truth: no DSN, a malformed DSN, or an init failure all leave
//      every export as a cheap no-op, and every call site can stay
//      unconditional.
//
//   2. Sentry's own OnUncaughtException / OnUnhandledRejection
//      integrations are removed. src/index.js already owns both signals:
//      it logs a structured bizEvent and runs the graceful-shutdown path
//      (drain the Soroban watcher, cancel jobs, close the HTTP server).
//      Sentry's uncaught-exception integration calls process.exit() on a
//      fatal error by default, which would kill in-flight orders before
//      that drain completes. index.js reports to Sentry explicitly
//      instead, so we get the event AND the clean shutdown.
//
//   3. The DSN is shape-validated before it reaches Sentry.init(). A
//      malformed DSN makes Sentry.init() throw, and since initSentry()
//      runs as the first statement in the entrypoint that throw would
//      take down the whole process — turning a typo in an *optional*
//      observability variable into a total outage. A bad DSN now logs
//      loudly and leaves Sentry disabled.
//
//   4. Profiling is opt-in and its native module is loaded optionally.
//      @sentry/profiling-node is a native addon that is not a declared
//      dependency of this package; requiring it unconditionally at module
//      load threw MODULE_NOT_FOUND for every consumer of this file.

const Sentry = require('@sentry/node');

// A Sentry DSN looks like https://<publicKey>@<host>/<projectId>, with an
// optional legacy :<secretKey> after the public key. Anything else is a
// copy-paste error (a full project URL, a truncated value, a quoted
// string that kept its quotes).
const DSN_SHAPE = /^https?:\/\/[^:@/\s]+(:[^@/\s]+)?@[^/\s]+\/\d+$/;

// Header names that must never leave the process. Lower-cased for
// comparison; Sentry normalises header keys but we defensively check
// both cases.
const REDACTED_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-vcc-signature',
  'x-signature',
  'idempotency-key',
  'proxy-authorization',
]);

// Field names whose values are secrets or cardholder data. Matched
// case-insensitively against object keys at any depth of `extra`,
// `contexts`, and breadcrumb data.
const REDACTED_FIELDS = [
  'card_number',
  'cardnumber',
  'card_cvv',
  'cvv',
  'cvc',
  'pan',
  'card_expiry',
  'api_key',
  'apikey',
  'webhook_secret',
  'callback_secret',
  'sealed_payload',
  'secret',
  'password',
  'token',
  'code_hash',
  'key_hash',
];

const REDACTED = '[redacted]';

/** @type {boolean} */
let initialized = false;
/** @type {boolean} */
let warnedAboutProfiling = false;

/** True once Sentry has been successfully initialised. */
function isEnabled() {
  return initialized;
}

/**
 * Recursively replace the values of sensitive keys with a redaction
 * marker. Returns a new object; the input is not mutated, because Sentry
 * hands us live references to objects the caller may still be using.
 *
 * Depth-bounded: a hostile or accidentally-circular payload must not be
 * able to blow the stack inside beforeSend, which runs on the hot path
 * of every captured error.
 *
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
function redactDeep(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));

  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (REDACTED_FIELDS.some((f) => lower === f || lower.endsWith(`_${f}`))) {
      out[key] = REDACTED;
    } else {
      out[key] = redactDeep(val, depth + 1);
    }
  }
  return out;
}

/**
 * Strip credentials and cardholder data out of an event before it is
 * transmitted.
 *
 * Exported (as `_scrubEvent`) so the scrubbing rules can be unit-tested
 * directly rather than through a live Sentry transport.
 *
 * @param {any} event
 * @returns {any} the same event object, mutated in place (Sentry's
 *   beforeSend contract expects the event back)
 */
function scrubEvent(event) {
  if (!event || typeof event !== 'object') return event;

  if (event.request) {
    const req = event.request;

    if (req.headers && typeof req.headers === 'object') {
      for (const name of Object.keys(req.headers)) {
        if (REDACTED_HEADERS.has(name.toLowerCase())) {
          req.headers[name] = REDACTED;
        }
      }
    }

    // Request bodies on this API carry claim codes, login codes, and
    // webhook payloads. None of it is needed to triage an error and all
    // of it is sensitive, so it is dropped wholesale rather than
    // field-filtered.
    if (req.data !== undefined) req.data = REDACTED;

    // Query strings can carry an api key on misconfigured clients.
    if (req.query_string) req.query_string = REDACTED;

    if (req.cookies) req.cookies = REDACTED;

    // The URL may embed a claim code or receipt id path segment; keep
    // the path (needed for triage) but drop any query component.
    if (typeof req.url === 'string') {
      const q = req.url.indexOf('?');
      if (q !== -1) req.url = `${req.url.slice(0, q)}?${REDACTED}`;
    }
  }

  if (event.extra) event.extra = redactDeep(event.extra);
  if (event.contexts) event.contexts = redactDeep(event.contexts);

  if (Array.isArray(event.breadcrumbs)) {
    event.breadcrumbs = event.breadcrumbs.map((crumb) =>
      crumb && crumb.data ? { ...crumb, data: redactDeep(crumb.data) } : crumb,
    );
  }

  return event;
}

/**
 * Load the optional profiling integration.
 *
 * @sentry/profiling-node is a native addon and is not a declared
 * dependency, so it is loaded defensively: if profiling is off (the
 * default) we never touch it, and if it is on but the module is absent
 * we warn once and continue without profiling rather than refusing to
 * boot.
 *
 * @param {number} profilesSampleRate
 * @returns {any[]} zero or one integration
 */
function optionalProfilingIntegration(profilesSampleRate) {
  if (profilesSampleRate <= 0) return [];
  try {
    // Resolved through a variable so neither the type checker nor a
    // bundler treats this optional native addon as a hard dependency —
    // it is intentionally absent from package.json.
    const moduleName = '@sentry/profiling-node';
    const { nodeProfilingIntegration } = require(moduleName);
    return [nodeProfilingIntegration()];
  } catch {
    if (!warnedAboutProfiling) {
      warnedAboutProfiling = true;
      console.warn(
        '[sentry] SENTRY_PROFILES_SAMPLE_RATE is set but @sentry/profiling-node is not ' +
          'installed — continuing without profiling. Run `npm install @sentry/profiling-node` ' +
          'to enable it.',
      );
    }
    return [];
  }
}

/**
 * Parse a sample rate env var, clamped to [0, 1].
 *
 * An out-of-range or non-numeric value falls back to the default rather
 * than throwing — a typo in a sampling knob should never stop the
 * process from booting.
 *
 * @param {string|undefined} raw
 * @param {number} fallback
 * @returns {number}
 */
function sampleRate(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    console.warn(
      `[sentry] ignoring out-of-range sample rate ${JSON.stringify(raw)} — using ${fallback}`,
    );
    return fallback;
  }
  return n;
}

/**
 * Build the options object handed to Sentry.init().
 *
 * Split out from initSentry() so the configuration can be asserted in
 * tests without standing up a live client and transport.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Record<string, any>}
 */
function buildSentryOptions(env = process.env) {
  const profilesSampleRate = sampleRate(env.SENTRY_PROFILES_SAMPLE_RATE, 0);
  return {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'development',
    release: env.SENTRY_RELEASE || undefined,
    tracesSampleRate: sampleRate(env.SENTRY_TRACES_SAMPLE_RATE, 0.1),
    profilesSampleRate,
    sendDefaultPii: false,
    attachStacktrace: true,
    // See note 2 at the top of the file: index.js owns the process-level
    // signals so the graceful-shutdown path is not short-circuited by
    // Sentry's own exit-on-fatal behaviour.
    integrations: (/** @type {any[]} */ defaults) => [
      ...defaults.filter(
        (integration) =>
          integration.name !== 'OnUncaughtException' && integration.name !== 'OnUnhandledRejection',
      ),
      ...optionalProfilingIntegration(profilesSampleRate),
    ],
    ignoreErrors: ['NetworkError: Failed to fetch', 'NotSupportedError', 'AbortError'],
    beforeSend: (/** @type {any} */ event) => scrubEvent(event),
    beforeBreadcrumb: (/** @type {any} */ crumb) =>
      crumb && crumb.data ? { ...crumb, data: redactDeep(crumb.data) } : crumb,
  };
}

/**
 * Initialise Sentry. Safe to call more than once — subsequent calls are
 * no-ops.
 *
 * Must run before any other module is required so the SDK's
 * auto-instrumentation can patch http/express before they are used.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean} whether error tracking is now active
 */
function initSentry(env = process.env) {
  if (initialized) return true;

  const dsn = (env.SENTRY_DSN || '').trim();

  if (!dsn) {
    // Not an error: Sentry is optional. Say so once in production, where
    // running without error tracking is a decision worth surfacing, and
    // stay quiet in dev/test where it is the norm.
    if (env.NODE_ENV === 'production') {
      console.warn('[sentry] SENTRY_DSN not configured — error tracking is disabled');
    }
    return false;
  }

  if (!DSN_SHAPE.test(dsn)) {
    console.error(
      '[sentry] SENTRY_DSN is malformed — expected https://<publicKey>@<host>/<projectId>. ' +
        'Error tracking is disabled; the process will continue.',
    );
    return false;
  }

  try {
    Sentry.init(buildSentryOptions({ ...env, SENTRY_DSN: dsn }));
    initialized = true;
  } catch (err) {
    console.error(
      `[sentry] initialisation failed: ${err instanceof Error ? err.message : String(err)} — ` +
        'error tracking is disabled; the process will continue.',
    );
    return false;
  }

  // Log the host and project id only. The public key is not a secret in
  // the strict sense (it ships in browser bundles) but it is a write
  // credential for the project, and log aggregators are a wider audience
  // than the deploy environment.
  const projectRef = dsn.slice(dsn.indexOf('@') + 1);
  console.log(
    `[sentry] error tracking active (project=${projectRef}, env=${
      env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'development'
    })`,
  );
  return true;
}

/**
 * Report an exception.
 *
 * @param {unknown} error
 * @param {{ tags?: Record<string, string>, extra?: Record<string, unknown>,
 *           level?: 'fatal'|'error'|'warning'|'info'|'debug' }} [context]
 * @returns {string|undefined} the Sentry event id, if one was created
 */
function captureException(error, context = {}) {
  if (!initialized) return undefined;
  return Sentry.captureException(error, {
    tags: context.tags,
    extra: context.extra,
    level: context.level,
  });
}

/**
 * Report a message.
 *
 * @param {string} message
 * @param {'fatal'|'error'|'warning'|'info'|'debug'} [level]
 * @param {{ tags?: Record<string, string>, extra?: Record<string, unknown> }} [context]
 * @returns {string|undefined} the Sentry event id, if one was created
 */
function captureMessage(message, level = 'info', context = {}) {
  if (!initialized) return undefined;
  return Sentry.captureMessage(message, {
    level,
    tags: context.tags,
    extra: context.extra,
  });
}

/**
 * Attach the request correlation id to the active scope so a Sentry
 * event can be joined against the structured logs for the same request.
 *
 * @param {string} requestId
 */
function setRequestId(requestId) {
  if (!initialized || !requestId) return;
  Sentry.getCurrentHub().configureScope((scope) => scope.setTag('request_id', requestId));
}

/**
 * Identify the acting principal on the current scope. Only the opaque
 * api key / user id is sent — never the email, which is PII we have no
 * need for in a stack trace.
 *
 * @param {string} userId
 * @param {Record<string, unknown>} [metadata]
 */
function setUserContext(userId, metadata = {}) {
  if (!initialized) return;
  Sentry.setUser({ id: userId, ...metadata });
}

/** Clear the identified principal from the current scope. */
function clearUserContext() {
  if (!initialized) return;
  Sentry.setUser(null);
}

/**
 * Flush buffered events. Called from the graceful-shutdown path so a
 * crash report is not lost when the process exits moments later.
 *
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>} true if the queue drained within the timeout
 */
async function flush(timeoutMs = 2000) {
  if (!initialized) return true;
  try {
    return await Sentry.flush(timeoutMs);
  } catch {
    return false;
  }
}

/**
 * Express request handler. Establishes the per-request Sentry scope.
 * Mount before any route.
 *
 * @returns {import('express').RequestHandler}
 */
function sentryRequestHandler() {
  if (!initialized) return (_req, _res, next) => next();
  return Sentry.Handlers.requestHandler();
}

/**
 * Decide whether an Express error is worth reporting.
 *
 * Sentry's default predicate captures anything without a numeric status,
 * which would include the CORS rejection app.js raises for a disallowed
 * origin. That is a client mistake, it arrives at whatever rate the open
 * internet decides, and it would bury real 500s in noise. Same for any
 * error carrying a 4xx status: by definition the caller got a useful
 * response and there is nothing for an engineer to fix.
 *
 * Errors with no status at all ARE reported — an unexpected throw out of
 * a route handler is exactly the case this integration exists for.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function shouldReportError(error) {
  const message = /** @type {any} */ (error)?.message;
  if (typeof message === 'string' && message.startsWith('CORS:')) return false;
  const raw = /** @type {any} */ (error)?.status ?? /** @type {any} */ (error)?.statusCode;
  const status = Number(raw);
  if (raw !== undefined && raw !== null && Number.isFinite(status) && status < 500) return false;
  return true;
}

/**
 * Express error handler. Mount after every route but before the
 * application's own error responder, which terminates the chain.
 *
 * @returns {import('express').ErrorRequestHandler}
 */
function sentryErrorHandler() {
  if (!initialized) return (err, _req, _res, next) => next(err);
  return Sentry.Handlers.errorHandler({ shouldHandleError: shouldReportError });
}

// ── Breadcrumb helpers ───────────────────────────────────────────────────────
//
// Sentry's Node SDK auto-instruments the built-in `http` module and records
// outbound requests as breadcrumbs automatically.  The helpers below add an
// explicit, structured breadcrumb for VCC API calls, Stellar Horizon RPC
// requests and better-sqlite3 statements so each has a consistent shape,
// predictable PII scrubbing, and an accurate duration field that the
// auto-instrumentation does not always capture.
//
// Suppression rules (issue #1009):
//   - 404 responses from external upstreams are transient "not found" results,
//     not actionable errors — they are downgraded to "debug" level so they do
//     not add noise to the breadcrumb trail.
//   - 4xx responses in general are client-side validation failures that the
//     caller already handles; they are recorded at "warning" rather than
//     "error" level.
//
// DB rules (issue #632):
//   - `db.query` crumbs record the normalised statement text and timing
//     only; bound parameters are never accepted by the recorder.
//   - A statement slower than SLOW_QUERY_MS (500ms) is raised to "warning".

// URL prefixes that classify a request as a VCC API call or a Horizon call.
// Used by addHttpBreadcrumb to set the breadcrumb category.
const VCC_API_PREFIX = process.env.VCC_API_BASE || 'https://vcc.ctx.com';
const HORIZON_PREFIXES = ['https://horizon', 'https://soroban-rpc'];

/**
 * Redact a URL for breadcrumb recording: strip the query string (may carry
 * tokens or keys) and redact any path segment that looks like a secret
 * (hex strings ≥ 32 chars, UUIDs, JWT fragments).
 *
 * The path itself is kept so the breadcrumb is useful for routing triage.
 *
 * @param {string} url
 * @returns {string}
 */
function sanitizeBreadcrumbUrl(url) {
  if (typeof url !== 'string') return '[invalid-url]';
  let clean;
  try {
    const parsed = new URL(url);
    // Strip query string — may carry api_key, token, etc.
    parsed.search = '';
    clean = parsed.toString();
  } catch {
    // Not a fully-qualified URL — strip from '?' onward.
    const q = url.indexOf('?');
    clean = q === -1 ? url : url.slice(0, q);
  }
  // Redact path segments that look like secrets (hex ≥ 32 chars, UUIDs).
  return clean
    .replace(/\/[0-9a-f]{32,}/gi, '/[redacted]')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '/[uuid]');
}

/**
 * Classify the breadcrumb category from the request URL.
 *
 * @param {string} url
 * @returns {'http.vcc' | 'stellar.horizon' | 'http.external'}
 */
function classifyUrl(url) {
  if (typeof url === 'string' && url.startsWith(VCC_API_PREFIX)) return 'http.vcc';
  if (typeof url === 'string' && HORIZON_PREFIXES.some((p) => url.startsWith(p)))
    return 'stellar.horizon';
  return 'http.external';
}

/**
 * Map an HTTP status code to a Sentry breadcrumb level.
 *
 * 404 and 4xx are expected/transient; 5xx and network failures are errors.
 *
 * @param {number | undefined} status
 * @returns {'debug' | 'info' | 'warning' | 'error'}
 */
function statusToLevel(status) {
  if (status === undefined || status === null) return 'error'; // network failure
  if (status === 404) return 'debug';
  if (status >= 400 && status < 500) return 'warning';
  if (status >= 500) return 'error';
  return 'info';
}

/**
 * Build the HTTP breadcrumb (pure — no Sentry dependency).
 *
 * Split out from addHttpBreadcrumb so the shape, level and sanitisation
 * can be asserted in tests without initialising a client.
 *
 * @param {object} opts
 * @param {string}  opts.method   HTTP verb (GET, POST, …)
 * @param {string}  opts.url      Full request URL (query string will be stripped)
 * @param {number}  [opts.status] HTTP response status code (omit on network failure)
 * @param {number}  [opts.startMs] `Date.now()` value captured before the call; used to compute duration
 * @param {Record<string, unknown>} [opts.extra] Additional fields (will be PII-scrubbed)
 * @returns {{type: string, category: string, level: string, data: Record<string, unknown>}}
 */
function buildHttpCrumb({ method, url, status, startMs, extra = {} }) {
  const durationMs = startMs !== undefined ? Date.now() - startMs : undefined;
  return {
    type: 'http',
    category: classifyUrl(url),
    level: statusToLevel(status),
    data: redactDeep({
      method: (method || 'GET').toUpperCase(),
      url: sanitizeBreadcrumbUrl(url),
      status_code: status,
      duration_ms: durationMs,
      ...extra,
    }),
  };
}

/**
 * Record a structured Sentry breadcrumb for an outbound HTTP call.
 *
 * Call this after the fetch/response resolves:
 *
 *   const start = Date.now();
 *   const res = await fetch(url, opts);
 *   addHttpBreadcrumb({ method: 'POST', url, status: res.status, startMs: start });
 *
 * Categories: `http.vcc` for the VCC API, `stellar.horizon` for Horizon and
 * Soroban RPC, `http.external` for everything else. The query string and any
 * secret-shaped path segment are stripped before the crumb is recorded, and
 * the caller's `extra` fields pass through the same redaction used for
 * events, so no parameter value can leave the process in a breadcrumb.
 *
 * Breadcrumbs are recorded on the active Sentry scope, which
 * Sentry.Handlers.requestHandler() isolates per request — so they are
 * attached to any error the global error handler captures for that same
 * request, and dropped when it ends.
 *
 * @param {object} opts
 * @param {string}  opts.method   HTTP verb (GET, POST, …)
 * @param {string}  opts.url      Full request URL (query string will be stripped)
 * @param {number}  [opts.status] HTTP response status code (omit on network failure)
 * @param {number}  [opts.startMs] `Date.now()` value captured before the call; used to compute duration
 * @param {Record<string, unknown>} [opts.extra] Additional fields (will be PII-scrubbed)
 */
function addHttpBreadcrumb(opts) {
  if (!initialized) return;
  Sentry.addBreadcrumb(buildHttpCrumb(opts));
}

// ── DB breadcrumb helpers ────────────────────────────────────────────────────
//
// better-sqlite3 is synchronous, so callers measure the duration around the
// statement itself. Query text is normalised rather than logged verbatim:
// literals are replaced with `?` (a literal is a bound value in disguise —
// an email, a wallet key, a claim code), comments are dropped and the text
// is truncated. Bound parameters are never passed to this module at all.

/** A query slower than this is recorded at `warning` instead of `info`. */
const SLOW_QUERY_MS = 500;

/** Longest normalised query text kept in a breadcrumb. */
const MAX_QUERY_TEXT = 200;

/**
 * Normalise SQL for breadcrumb recording.
 *
 * Line comments, block comments, string literals, hex literals and numeric
 * literals are removed before the text is collapsed and truncated, so no
 * value from the database can appear in a breadcrumb.
 *
 * @param {unknown} sql
 * @returns {string}
 */
function sanitizeBreadcrumbSql(sql) {
  if (typeof sql !== 'string') return '[invalid-sql]';
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/\b0x[0-9a-f]+\b/gi, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_QUERY_TEXT);
}

/**
 * Build the `db.query` breadcrumb (pure — no Sentry dependency).
 *
 * @param {object} opts
 * @param {string}  opts.sql         The statement text (bound params are not accepted here)
 * @param {number}  opts.durationMs  How long the statement took
 * @param {number}  [opts.rowCount]  Rows returned / changed, when known
 * @param {boolean} [opts.failed]    True when the statement threw
 * @returns {{type: string, category: string, level: string, data: Record<string, unknown>}}
 */
function buildDbQueryCrumb({ sql, durationMs, rowCount, failed = false }) {
  const slow = Number.isFinite(durationMs) && durationMs > SLOW_QUERY_MS;
  return {
    type: 'query',
    category: 'db.query',
    // `info` for a normal statement, `warning` for one that crossed the
    // slow-query threshold or threw. Failures are warnings rather than
    // errors because the throwing statement is still reported on its own
    // as a captured exception — the crumb is context, not the headline.
    level: failed || slow ? 'warning' : 'info',
    data: redactDeep({
      query: sanitizeBreadcrumbSql(sql),
      duration_ms: Number.isFinite(durationMs) ? Math.round(durationMs) : null,
      row_count: typeof rowCount === 'number' ? rowCount : null,
      ok: !failed,
      slow,
    }),
  };
}

/**
 * Record a `db.query` breadcrumb for one statement.
 *
 * No-op until Sentry is initialised, like every other recorder here.
 *
 * @param {object} opts
 * @param {string}  opts.sql
 * @param {number}  opts.durationMs
 * @param {number}  [opts.rowCount]
 * @param {boolean} [opts.failed]
 */
function addDbQueryBreadcrumb(opts) {
  if (!initialized) return;
  Sentry.addBreadcrumb(buildDbQueryCrumb(opts));
}

module.exports = {
  Sentry,
  initSentry,
  isEnabled,
  captureException,
  captureMessage,
  setRequestId,
  setUserContext,
  clearUserContext,
  flush,
  sentryRequestHandler,
  sentryErrorHandler,
  addHttpBreadcrumb,
  addDbQueryBreadcrumb,
  // Internal — exported so the scrubbing rules and option construction
  // can be unit-tested without a live transport. Not part of the module's
  // public surface.
  _scrubEvent: scrubEvent,
  _redactDeep: redactDeep,
  _shouldReportError: shouldReportError,
  _buildSentryOptions: buildSentryOptions,
  _DSN_SHAPE: DSN_SHAPE,
  _sanitizeBreadcrumbUrl: sanitizeBreadcrumbUrl,
  _classifyUrl: classifyUrl,
  _statusToLevel: statusToLevel,
  _buildHttpCrumb: buildHttpCrumb,
  _buildDbQueryCrumb: buildDbQueryCrumb,
  _sanitizeBreadcrumbSql: sanitizeBreadcrumbSql,
  _SLOW_QUERY_MS: SLOW_QUERY_MS,
  _MAX_QUERY_TEXT: MAX_QUERY_TEXT,
};
