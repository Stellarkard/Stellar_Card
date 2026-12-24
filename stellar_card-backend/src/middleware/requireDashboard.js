// @ts-check
// requireDashboard middleware — looks up the dashboard for req.user.
// Must be used after requireAuth. Attaches req.dashboard on success.
//
// Adversarial audit 2026-04-15:
//
//   F1-requireDashboard: guard req.user before dereferencing req.user.id.
//     Pre-fix, if the middleware order was wrong (or a future refactor
//     removed requireAuth from a router chain), the call `req.user.id`
//     would throw TypeError: Cannot read property 'id' of undefined and
//     cascade to a 500. The auth verdict at that point is ambiguous —
//     the user got a 500 (server error) when they should have gotten
//     a 401 (authentication required), which leaks implementation
//     detail and can mask a real config mistake. Fail closed to 401.
//
//   F2-requireDashboard: deterministic dashboard selection. The
//     `dashboards` table has only an index on user_id, no UNIQUE
//     constraint (src/db.js:287-294). Today the signup flow creates
//     exactly one row per user, but a retry in that flow, a future
//     multi-dashboard feature, or a migration quirk could leave a
//     user with two+ rows. Pre-fix, `.get()` with no ORDER BY returns
//     an arbitrary row — different requests from the same user could
//     see different dashboards and the user would silently oscillate
//     between them. Added ORDER BY created_at ASC, id ASC to pin the
//     earliest (primary) dashboard and console.warn if duplicates are
//     observed so ops can clean up the data.

const crypto = require('crypto');
const db = require('../db');
const { event: bizEvent } = require('../lib/logger');

// F2-requireDashboard: cap the duplicate-detection SELECT so a user
// with hundreds of accidental dashboard rows doesn't make ops logs
// explode. 2 is enough to prove "more than one exists" and trigger
// a single warn.
const DUP_CHECK_LIMIT = 2;

// Dashboard HMAC authentication (#607).
const SIGNATURE_HEADER = 'x-dashboard-signature';
const TIMESTAMP_HEADER = 'x-dashboard-timestamp';
const MAX_TIMESTAMP_DRIFT_SEC = 300;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const DIGITS_ONLY_RE = /^\d+$/;

/**
 * Resolve the configured dashboard HMAC shared secret from env.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | undefined}
 */
function getDashboardSharedSecret(env = process.env) {
  const raw = env.DASHBOARD_HMAC_SECRET || env.DASHBOARD_SHARED_SECRET;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

/**
 * Extract a single non-empty string header value.
 * @param {any} req
 * @param {string} name
 * @returns {string | undefined}
 */
function readHeader(req, name) {
  const headers = req && req.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  const val = headers[name];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

/**
 * Extract the canonical raw request body string for signing/verification.
 * @param {any} req
 * @returns {string}
 */
function resolveRawBody(req) {
  if (typeof req?.rawBody === 'string') return req.rawBody;
  if (Buffer.isBuffer(req?.rawBody)) return req.rawBody.toString('utf8');
  if (typeof req?.body === 'string') return req.body;
  if (req?.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
    return JSON.stringify(req.body);
  }
  return '';
}

/**
 * Parse a `sha256=<64-hex>` or bare `<64-hex>` signature header.
 * @param {string} header
 * @returns {string | null}
 */
function parseDashboardSignatureHeader(header) {
  if (typeof header !== 'string' || header.length === 0) return null;
  const trimmed = header.trim();
  const hex = trimmed.toLowerCase().startsWith('sha256=') ? trimmed.slice(7) : trimmed;
  if (!HEX_64_RE.test(hex)) return null;
  return hex.toLowerCase();
}

/**
 * Parse a Unix timestamp string in seconds (or milliseconds when >= 1e12)
 * into integer Unix seconds. Returns null on non-numeric input.
 * @param {string} raw
 * @returns {number | null}
 */
function parseTimestampSeconds(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!DIGITS_ONLY_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed >= 1e12 ? Math.floor(parsed / 1000) : parsed;
}

/**
 * Compute the HMAC-SHA256 signature for a dashboard API request.
 *
 * Canonical signing payload:
 *   `${timestamp}.${method}.${path}.${rawBody}`
 *
 * @param {{
 *   secret: string,
 *   timestamp: string | number,
 *   method?: string,
 *   path?: string,
 *   rawBody?: string,
 * }} args
 * @returns {string} `sha256=<hex>`
 */
function signDashboardRequest({ secret, timestamp, method = 'GET', path = '', rawBody = '' }) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('signDashboardRequest: secret is required');
  }
  const ts = String(timestamp);
  if (!DIGITS_ONLY_RE.test(ts)) {
    throw new Error('signDashboardRequest: timestamp must be digits only');
  }
  const payload = `${ts}.${String(method).toUpperCase()}.${path}.${rawBody}`;
  const hex = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `sha256=${hex}`;
}

/**
 * Verify `X-Dashboard-Signature` and `X-Dashboard-Timestamp` against a shared
 * secret with +/- 300s replay-protection drift window.
 *
 * @param {any} req
 * @param {{
 *   secret: string,
 *   maxDriftSec?: number,
 *   nowMs?: () => number,
 * }} opts
 * @returns {{ ok: true } | { ok: false, error: string, message: string }}
 */
function verifyDashboardSignature(
  req,
  { secret, maxDriftSec = MAX_TIMESTAMP_DRIFT_SEC, nowMs = Date.now },
) {
  const sigHeader = readHeader(req, SIGNATURE_HEADER);
  if (!sigHeader) {
    return {
      ok: false,
      error: 'missing_signature',
      message: 'Missing X-Dashboard-Signature header.',
    };
  }

  const tsHeader = readHeader(req, TIMESTAMP_HEADER);
  if (!tsHeader) {
    return {
      ok: false,
      error: 'missing_timestamp',
      message: 'Missing X-Dashboard-Timestamp header.',
    };
  }

  const tsSec = parseTimestampSeconds(tsHeader);
  if (tsSec === null) {
    return {
      ok: false,
      error: 'invalid_timestamp',
      message: 'X-Dashboard-Timestamp must be a valid Unix timestamp.',
    };
  }

  const nowSec = Math.floor(nowMs() / 1000);
  if (Math.abs(nowSec - tsSec) > maxDriftSec) {
    return {
      ok: false,
      error: 'expired_signature',
      message: `Dashboard request timestamp exceeds allowed +/-${maxDriftSec}s drift window.`,
    };
  }

  const providedHex = parseDashboardSignatureHeader(sigHeader);
  if (!providedHex) {
    return {
      ok: false,
      error: 'invalid_signature',
      message: 'Malformed X-Dashboard-Signature header.',
    };
  }

  const method = (req.method || 'GET').toUpperCase();
  const path = req.originalUrl || req.url || '';
  const rawBody = resolveRawBody(req);
  const expectedSig = signDashboardRequest({
    secret,
    timestamp: tsHeader.trim(),
    method,
    path,
    rawBody,
  });
  const expectedHex = expectedSig.slice(7);

  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(providedHex, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return {
      ok: false,
      error: 'invalid_signature',
      message: 'Dashboard request HMAC signature verification failed.',
    };
  }

  return { ok: true };
}

/**
 * Create a standalone Express middleware enforcing dashboard HMAC verification.
 * @param {{
 *   getSecret?: () => string | undefined,
 *   maxDriftSec?: number,
 *   nowMs?: () => number,
 * }} [options]
 * @returns {import('express').RequestHandler}
 */
function createDashboardSignatureMiddleware(options = {}) {
  const {
    getSecret = () => getDashboardSharedSecret(),
    maxDriftSec = MAX_TIMESTAMP_DRIFT_SEC,
    nowMs = Date.now,
  } = options;

  return function dashboardSignatureMiddleware(req, res, next) {
    const secret = getSecret();
    if (!secret) {
      bizEvent('dashboard.auth_rejected', {
        reason: 'missing_dashboard_secret',
        path: req.originalUrl || req.url || '',
      });
      return res.status(401).json({
        error: 'invalid_signature',
        message: 'Dashboard signature verification is not configured.',
        req_id: /** @type {any} */ (req).id || null,
      });
    }

    const verdict = verifyDashboardSignature(req, { secret, maxDriftSec, nowMs });
    if (!verdict.ok) {
      bizEvent('dashboard.auth_rejected', {
        reason: verdict.error,
        path: req.originalUrl || req.url || '',
      });
      return res.status(401).json({
        error: verdict.error,
        message: verdict.message,
        req_id: /** @type {any} */ (req).id || null,
      });
    }

    /** @type {any} */ (req).dashboardSignatureVerified = true;
    return next();
  };
}

function requireDashboard(req, res, next) {
  // F1-requireDashboard: fail closed on missing or malformed req.user
  // rather than letting the undefined.id crash cascade to 500.
  if (!req.user || typeof req.user.id !== 'string' || req.user.id.length === 0) {
    return res.status(401).json({
      error: 'unauthenticated',
      message: 'This endpoint requires an authenticated user session.',
      req_id: req.id || null,
    });
  }

  // #607: Verify HMAC signature when a dashboard shared secret is configured
  // (or when a client sends X-Dashboard-Signature without a configured secret,
  // failing closed to 401).
  const secret = getDashboardSharedSecret();
  const hasSigHeader = Boolean(readHeader(req, SIGNATURE_HEADER));
  if (secret || hasSigHeader) {
    if (!secret) {
      bizEvent('dashboard.auth_rejected', {
        reason: 'missing_dashboard_secret',
        path: req.originalUrl || req.url || '',
      });
      return res.status(401).json({
        error: 'invalid_signature',
        message: 'Dashboard signature verification is not configured.',
        req_id: req.id || null,
      });
    }
    const verdict = verifyDashboardSignature(req, { secret });
    if (!verdict.ok) {
      bizEvent('dashboard.auth_rejected', {
        reason: verdict.error,
        path: req.originalUrl || req.url || '',
      });
      return res.status(401).json({
        error: verdict.error,
        message: verdict.message,
        req_id: req.id || null,
      });
    }
    req.dashboardSignatureVerified = true;
  }

  // F2-requireDashboard: ORDER BY created_at ASC, id ASC pins the
  // earliest-created dashboard as the user's primary. created_at is
  // stored with second-granularity text so a tiebreak on `id` (UUID
  // text, stable across process restarts) ensures determinism even
  // within the same second.
  const rows = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT * FROM dashboards
         WHERE user_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .all(req.user.id, DUP_CHECK_LIMIT)
  );

  if (rows.length === 0) {
    return res.status(404).json({
      error: 'no_dashboard',
      message: 'No dashboard found. Please contact support.',
      req_id: req.id || null,
    });
  }

  if (rows.length > 1) {
    // F2: surface duplicate dashboards to ops. Don't throw — the user
    // still has a valid primary row to use — but log loudly so the
    // underlying data integrity issue is visible.
    console.warn(
      `[requireDashboard] user ${req.user.id} has multiple dashboard rows ` +
        `(detected ${rows.length}+). Using earliest: id=${rows[0].id}. ` +
        `Ops: investigate duplicates in dashboards table.`,
    );
  }

  req.dashboard = rows[0];
  next();
}

requireDashboard.SIGNATURE_HEADER = SIGNATURE_HEADER;
requireDashboard.TIMESTAMP_HEADER = TIMESTAMP_HEADER;
requireDashboard.MAX_TIMESTAMP_DRIFT_SEC = MAX_TIMESTAMP_DRIFT_SEC;
requireDashboard.signDashboardRequest = signDashboardRequest;
requireDashboard.verifyDashboardSignature = verifyDashboardSignature;
requireDashboard.createDashboardSignatureMiddleware = createDashboardSignatureMiddleware;
requireDashboard.getDashboardSharedSecret = getDashboardSharedSecret;

module.exports = requireDashboard;
