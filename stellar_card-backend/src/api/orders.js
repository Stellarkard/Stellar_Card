// @ts-check
// Agent-facing order API
// POST /orders      — create an order; VCC payment instructions are returned
// GET  /orders/:id  — poll order status (and retrieve card details when delivered)

const { Router } = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const {
  validate,
  patternString,
  boundedString,
  jsonObject,
  boundedIntQuery,
  optionalIsoTimestamp,
  orderIdParam,
} = require('../lib/validate');
const db = require('../db');
const { decodeCursor, slicePage } = require('../lib/cursor-pagination');
const { isFrozen } = require('../fulfillment');
const { assertSafeUrl } = require('../lib/ssrf');
const { checkPolicy, recordDecision } = require('../policy');
const { usdToXlm } = require('../payments/xlm-price');
const { sendApprovalEmail, sendSpendAlertEmail } = require('../lib/email');
const { event: bizEvent } = require('../lib/logger');
const { insertPendingPaymentOrder, createBatchOrders, MAX_BATCH_ORDERS } = require('../orders/core');
const { auditLog } = require('../lib/audit');
const vccClient = require('../vcc-client');
const { requireScope } = require('../middleware/requireAuth');
const { asyncHandler } = require('../middleware/async-handler');

const router = Router();

// Canonical JSON — stable serialisation of an arbitrary JSON-able value
// so that two semantically-identical inputs always produce the same
// string. Object keys are recursively sorted (lexicographic); arrays
// preserve order (arrays are ordered by definition); primitives are
// passed through to JSON.stringify. Used by the idempotency fingerprint
// so that a retry with a differently-iterated nested metadata object
// still hashes identically. Bounded recursion depth prevents a hostile
// body with a 10k-deep nested object from blowing the stack.
function canonicalJson(value, depth = 0) {
  if (depth > 32) {
    throw new Error('canonicalJson: nesting depth exceeds 32');
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v, depth + 1)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    const v = value[k];
    if (v === undefined) continue; // match JSON.stringify's own undefined-skip semantics
    parts.push(`${JSON.stringify(k)}:${canonicalJson(v, depth + 1)}`);
  }
  return `{${parts.join(',')}}`;
}

// Size caps on caller-supplied fields that end up persisted in the
// orders row. Without these, a hostile caller can bloat the DB by
// sending ~100KB metadata / webhook_url on every order request. Picks
// are generous enough for real clients: 8KB of serialised metadata is
// ~250 fields at 32-char values, and 2048 chars is the industry URL
// length ceiling (IE historical limit; modern servers accept more but
// nothing reasonable needs it).
const MAX_METADATA_JSON_BYTES = 8 * 1024;
const MAX_WEBHOOK_URL_CHARS = 2048;

// ── Request schemas ────────────────────────────────────────────────────────
//
// The declaration order of the keys below is load-bearing: Zod reports
// object issues in schema order and the middleware surfaces the first
// one, so a request that is invalid in several ways still receives the
// same error it received when these were sequential `if` statements.
//
// Every field is declared with a non-coercing primitive (see
// lib/validate.js) because POST /v1/orders hashes the raw request body
// for its idempotency fingerprint — a schema that stripped or rewrote
// anything would silently change which retries count as identical. The
// schema is `.passthrough()` for the same reason: clients may send
// forward-compatible fields, and those fields are part of the
// fingerprint.

// Amounts are integer-cents-clean by construction. The regex rejects
// "10abc" (which parseFloat would happily read as 10) and "10.12345"
// (sub-cent precision the issuer cannot represent — every Visa Reward
// Card balance is an integer number of cents).
const AMOUNT_USDC_SHAPE = /^\d+(\.\d{1,2})?$/;

// Platform order bounds. Min is $0.01, the smallest value the issuer can
// represent; max is $10,000, Pathward's ceiling on a single prepaid card
// balance. Agents needing more should issue multiple cards —
// blast-radius containment is a feature.
const MIN_ORDER_USDC = 0.01;
const MAX_ORDER_USDC = 10000;

const CreateOrderBody = z
  .object({
    amount_usdc: patternString(
      AMOUNT_USDC_SHAPE,
      'amount_usdc must be a decimal with at most 2 decimal places (e.g. "10.00")',
      { trim: true },
    ).superRefine((value, ctx) => {
      // Range is checked separately from shape because the two failures
      // need different messages. Zod runs chained refinements even after
      // an earlier one fails, so this may add a second issue for a value
      // that already failed the shape check — harmless, because the
      // middleware surfaces the first issue and the shape issue is
      // reported first. `String(value)` keeps the parse total for the
      // non-string case that reaches here.
      const amount = parseFloat(String(value));
      if (!amount || amount <= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'amount_usdc must be a positive number',
        });
        return;
      }
      if (amount < MIN_ORDER_USDC) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `amount_usdc must be at least $${MIN_ORDER_USDC.toFixed(2)}`,
        });
        return;
      }
      if (amount > MAX_ORDER_USDC) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `amount_usdc cannot exceed $${MAX_ORDER_USDC.toFixed(2)}`,
        });
      }
    }),

    // Shape and length only. Reachability (the SSRF check) needs DNS and
    // stays in the handler.
    webhook_url: boundedString(
      MAX_WEBHOOK_URL_CHARS,
      'webhook_url must be a string',
      `webhook_url must be at most ${MAX_WEBHOOK_URL_CHARS} characters`,
    )
      .nullable()
      .optional(),

    metadata: jsonObject(
      MAX_METADATA_JSON_BYTES,
      'metadata must be a JSON object',
      'metadata could not be serialized',
      `metadata serialized size must be at most ${MAX_METADATA_JSON_BYTES} bytes`,
    ).optional(),
  })
  .passthrough();

const CreateOrderErrorCodes = {
  amount_usdc: 'invalid_amount',
  webhook_url: 'invalid_webhook_url',
  metadata: 'invalid_metadata',
};

// Statuses an agent may filter its own order list by. Whitelisted rather
// than passed through: an unknown status silently returns an empty list,
// which reads to the caller as "my orders disappeared" rather than "you
// typo'd the filter".
const ORDER_STATUSES = [
  'pending_payment',
  'partially_paid',
  'awaiting_approval',
  'payment_confirmed',
  'claim_received',
  'stage1_done',
  'ordering',
  'delivered',
  'failed',
  'refund_pending',
  'refunded',
  'expired',
  'rejected',
  'pending_manual_recovery',
];

const ListOrdersQuery = z
  .object({
    status: z
      .unknown()
      .optional()
      .superRefine((value, ctx) => {
        if (value === undefined || value === '') return;
        if (typeof value !== 'string' || !ORDER_STATUSES.includes(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `status must be one of: ${ORDER_STATUSES.join(', ')}`,
          });
        }
      })
      .transform((value) => (value === undefined || value === '' ? undefined : String(value))),
    since_created_at: optionalIsoTimestamp(
      'since_created_at must be an ISO-8601 timestamp (e.g. 2026-04-16T00:00:00.000Z)',
    ),
    since_updated_at: optionalIsoTimestamp(
      'since_updated_at must be an ISO-8601 timestamp (e.g. 2026-04-16T00:00:00.000Z)',
    ),
    limit: boundedIntQuery({ default: 20, min: 1, max: 100 }),
    offset: boundedIntQuery({ default: 0, min: 0, max: Number.MAX_SAFE_INTEGER }),
    starting_after: z
      .string()
      .optional()
      .transform((v) => (v === '' ? undefined : v)),
  })
  .passthrough();

const ListOrdersErrorCodes = {
  status: 'invalid_status',
  since_created_at: 'invalid_since_created_at',
  since_updated_at: 'invalid_since_updated_at',
};

const validateCreateOrder = validate({
  body: CreateOrderBody,
  errorCodes: CreateOrderErrorCodes,
});
const validateListOrders = validate({
  query: ListOrdersQuery,
  errorCodes: ListOrdersErrorCodes,
});

/**
 * Factory for creating order creation rate limiters.
 *
 * keyGenerator prefers the authenticated api key id so a single agent's
 * budget follows them across IPs (NAT, proxies, IPv6 rotation); it only
 * falls back to the request IP for the rare case this runs before auth
 * middleware has attached req.apiKey. standardHeaders uses the draft-7
 * RateLimit-* headers (not legacy X-RateLimit-*) to match the rest of
 * this API's header conventions.
 *
 * @param {Partial<import('express-rate-limit').Options>} [overrideOptions]
 */
function createOrderCreateLimiter(overrideOptions = {}) {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: (req) => {
      const rpm = req.apiKey?.rate_limit_rpm;
      if (rpm && rpm > 0) return rpm * 60; // convert rpm → per-hour
      // Env-overridable, so ops can tighten/loosen the ceiling without a
      // redeploy. This used to be a hardcoded 60 here while the inline
      // production limiter below used the env-aware version — i.e. the
      // tested factory and the limiter actually mounted on POST / behaved
      // differently, and only the inline one was real.
      return defaultCreateLimitPerHour();
    },
    keyGenerator: (req) => req.apiKey?.id || /** @type {any} */ (ipKeyGenerator)(req),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) =>
      res.status(429).json({
        error: 'rate_limit_exceeded',
        message: "Too many orders created. Check your key's rate_limit_rpm setting.",
      }),
    ...overrideOptions,
  });
}
// `:id` is the only path parameter on the two order read endpoints, and
// both of them interpolate it straight into a `WHERE id = ?` bind. Length
// is the only property worth asserting (see orderIdParam for why we can't
// narrow further), so a 400 here is strictly better than binding an
// attacker-sized string to prepare().
//
// `validate()` parses the whole target, so the field primitive has to be
// wrapped in an object. `.passthrough()` matches every other schema here:
// the middleware assigns its parse output back onto `req.params`, and a
// stripping object would drop any sibling param a future sub-route adds.
const validateOrderIdParam = validate({
  params: z.object({ id: orderIdParam() }).passthrough(),
});

// Rate limit order creation per API key — default 60/hour, overridable per key via rate_limit_rpm.
// req.apiKey is set by the auth middleware before this runs.
//
// Part 5: the hourly default is env-overridable via
// ORDER_CREATE_LIMIT_PER_HOUR so ops can tighten/loosen the ceiling
// without a redeploy — and so tests can shrink it to single digits
// instead of firing 61 requests to prove the 429 trip. Read live per
// request (not captured at module load) so a config change applies
// without a restart. Non-numeric / non-positive values fall back to
// 60; a typo in an optional tuning variable must never disable the
// limiter (fail closed) or clamp it to 1ms-style degenerate values.
function defaultCreateLimitPerHour() {
  const raw = parseInt(process.env.ORDER_CREATE_LIMIT_PER_HOUR || '60', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 60;
}
// Built from the tested factory rather than a second, near-identical inline
// rateLimit() call. The inline copy was the one mounted on POST /, which
// meant the factory's own test coverage described a limiter that was not
// the one serving traffic.
const orderCreateLimiter = createOrderCreateLimiter();

// Concurrent-stream tracking. Each open SSE connection on
// /v1/orders/:id/stream or /dashboard/stream increments the relevant
// bucket; the req.on('close') handler decrements. Two purposes:
//
//   1. Cap per-api-key concurrent streams so a hostile or buggy
//      agent can't open thousands of streams against their own
//      api key and pin ~5-10KB + two setInterval timers per
//      connection in memory.
//   2. Expose `openSSEStreamCount()` to /status so ops can see the
//      number of live SSE connections at any given moment. Without
//      this, an accidental stream leak is invisible until the
//      process starts growing RSS.
//
// Map lives at module scope so both /:id/stream (orders router) and
// /dashboard/stream (dashboard router) can share the same per-key
// ceiling and the same /status counter.
const MAX_STREAMS_PER_KEY = parseInt(process.env.MAX_SSE_STREAMS_PER_KEY || '20', 10);
const MAX_STREAMS_TOTAL = parseInt(process.env.MAX_SSE_STREAMS_TOTAL || '1000', 10);
const openStreamsByKey = new Map(); // api_key_id → count
let openStreamsTotal = 0;

function tryAcquireStreamSlot(apiKeyId) {
  if (openStreamsTotal >= MAX_STREAMS_TOTAL) {
    return { ok: false, reason: 'server_stream_limit' };
  }
  const current = openStreamsByKey.get(apiKeyId) || 0;
  if (current >= MAX_STREAMS_PER_KEY) {
    return { ok: false, reason: 'key_stream_limit' };
  }
  openStreamsByKey.set(apiKeyId, current + 1);
  openStreamsTotal += 1;
  return { ok: true };
}

function releaseStreamSlot(apiKeyId) {
  const current = openStreamsByKey.get(apiKeyId) || 0;
  if (current <= 1) openStreamsByKey.delete(apiKeyId);
  else openStreamsByKey.set(apiKeyId, current - 1);
  if (openStreamsTotal > 0) openStreamsTotal -= 1;
}

// Exported so /status + dashboard.js can read the same counters.
function openSSEStreamCount() {
  return { total: openStreamsTotal, unique_keys: openStreamsByKey.size };
}

// Rate limit status polling — 600/min per API key (10/s, generous but capped)
const orderPollLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  keyGenerator: (req) => req.apiKey?.id || /** @type {any} */ (ipKeyGenerator)(req),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req, res) =>
    res.status(429).json({
      error: 'rate_limit_exceeded',
      message: 'Too many status polls. Slow down to at most 10 requests/second.',
    }),
});

// ── Policy preview (exported for use in app.js) ─────────────────────────────

function policyCheck(apiKeyId, amount) {
  // Preview mode: do NOT persist the decision to policy_decisions. The
  // preview endpoint (GET /v1/policy/check) is read-only from the user's
  // perspective and is rate-limited at 600/min — without this flag every
  // preview call would bloat policy_decisions with fake "decision" rows
  // that never corresponded to a real order and would also pollute the
  // post-incident forensic trail. See checkPolicy's persist option.
  const result = checkPolicy(apiKeyId, String(amount), { persist: false });
  const key = /** @type {any} */ (db.prepare(`SELECT * FROM api_keys WHERE id = ?`).get(apiKeyId));
  let remaining_daily = null;
  if (key?.policy_daily_limit_usdc) {
    const row = /** @type {any} */ (
      db
        .prepare(
          `
      SELECT COALESCE(SUM(CAST(amount_usdc AS REAL)), 0) AS total
      FROM orders
      WHERE api_key_id = ? AND status NOT IN ('expired', 'rejected') AND date(created_at) = date('now')
    `,
        )
        .get(apiKeyId)
    );
    remaining_daily = Math.max(
      0,
      parseFloat(key.policy_daily_limit_usdc) - parseFloat(row.total),
    ).toFixed(2);
  }
  return { ...result, remaining_daily };
}

// ── Budget helper (exported for use in /v1/usage) ─────────────────────────────
//
// Adversarial audit F1-usage: buildBudget previously reported
// remaining_usdc = limit - total_spent_usdc, counting only SETTLED
// spend. But the POST /v1/orders spend-limit check uses
// settled + in_flight + amount > limit — so an agent with
// settled=$50 and two $30 pending_payment orders saw
// remaining="$50.00" on /v1/usage and then got spend_limit_exceeded
// on the next order. Fixed by querying the in-flight total inside
// buildBudget and subtracting it from remaining_usdc, matching the
// exact calculation POST /v1/orders uses (including awaiting_approval
// after the earlier approval-flow audit). The legacy spent_usdc
// field stays settled-only for backwards compatibility; new
// in_flight_usdc and committed_usdc fields expose the breakdown.

const IN_FLIGHT_STATUSES_SQL = `('pending_payment','ordering','refund_pending','awaiting_approval')`;

function buildBudget(apiKey) {
  const settled = parseFloat(apiKey.total_spent_usdc || '0');
  const limit = apiKey.spend_limit_usdc ? parseFloat(apiKey.spend_limit_usdc) : null;
  const inFlightRow = /** @type {any} */ (
    db
      .prepare(
        `SELECT COALESCE(SUM(CAST(amount_usdc AS REAL)), 0) AS total
         FROM orders
         WHERE api_key_id = ? AND status IN ${IN_FLIGHT_STATUSES_SQL}`,
      )
      .get(apiKey.id)
  );
  const inFlight = parseFloat(inFlightRow?.total || '0');
  const committed = settled + inFlight;
  return {
    spent_usdc: settled.toFixed(2),
    in_flight_usdc: inFlight.toFixed(2),
    committed_usdc: committed.toFixed(2),
    limit_usdc: limit !== null ? limit.toFixed(2) : null,
    // remaining now subtracts committed (settled + in-flight) so it
    // matches what the next POST /v1/orders spend check will see.
    remaining_usdc: limit !== null ? Math.max(0, limit - committed).toFixed(2) : null,
  };
}

// POST /orders — create order, dispatch to VCC, return payment instructions
// Supports Idempotency-Key header: same key within 24h returns the original response.
//
// Concurrency model: the DB write path runs inside a single synchronous
// better-sqlite3 transaction (db.transaction). SQLite opens writes with
// BEGIN IMMEDIATE, which acquires an exclusive write lock for the whole
// txn — so two concurrent POST /orders on the same api_key serialise on
// the lock, and the second request sees the first one's committed state
// when it reads in-flight totals and the daily policy budget.
//
// This closes three TOCTOU races the adversarial audit found:
//
//   1. spend_limit_usdc — SELECT sum of in-flight + settled, compare to
//      limit, INSERT new row. Previously a gap between the SELECT and
//      the INSERT let two concurrent requests both pass the check.
//   2. policy_daily_limit_usdc — same shape, inside checkPolicy().
//   3. Idempotency-Key replay — SELECT cached row, INSERT OR IGNORE
//      after doing the work. Two concurrent requests with the same
//      key both saw "no cache", both did the work, both wrote orphan
//      order rows.
//
// All async work (assertSafeUrl, usdToXlm) happens BEFORE the txn; the
// txn is pure DB reads + writes so it can stay synchronous. Side-effect
// notifications (approval email / Discord ping / spend-alert email)
// fire AFTER commit out-of-band.
// The body schema (CreateOrderBody, above) covers the non-object-body
// guard from adversarial audit F3-orders as well as every field-level
// check. The non-object case matters beyond tidiness: a request with no
// body left `req.body` undefined, which flowed into
// `canonicalJson(req.body)` for the idempotency fingerprint, returned a
// literal `undefined` (not a string), and made
// `crypto.createHash('sha256').update(undefined)` throw an opaque
// TypeError — an Express 500 for what is plainly a bad request.
router.post('/', requireScope('orders:create'), orderCreateLimiter, validateCreateOrder, asyncHandler(async (req, res, next) => {
  // Idempotency-Key handling — hardening from the adversarial audit:
  //
  // F2: express parses repeated headers into an array. The previous
  // code used `req.headers['idempotency-key']` directly, which would
  // stringify `['a','b']` into the DB on a duplicated header. Reject
  // the duplicate with 400 so the caller can't accidentally persist
  // junk keys. Also cap the key length at 255 chars — long keys bloat
  // the idempotency_keys table indefinitely (every retry writes a new
  // row) and no real client needs more than that.
  const rawIdemHeader = req.headers['idempotency-key'];
  if (Array.isArray(rawIdemHeader)) {
    return res.status(400).json({
      error: 'invalid_idempotency_key',
      message: 'Idempotency-Key header may appear at most once.',
    });
  }
  const idempotencyKey = typeof rawIdemHeader === 'string' ? rawIdemHeader : null;
  if (idempotencyKey && idempotencyKey.length > 255) {
    return res.status(400).json({
      error: 'invalid_idempotency_key',
      message: 'Idempotency-Key must be at most 255 characters.',
    });
  }

  // F1: canonical JSON stringify for the fingerprint. The previous
  // implementation passed `Object.keys(body).sort()` as JSON.stringify's
  // replacer, which only restricts top-level key order — nested objects
  // still serialise in whatever iteration order their reference client
  // happened to produce. Two semantically-identical retries from
  // different clients would therefore produce different fingerprints
  // and spuriously 409 on retry. Recursively sorting every object's
  // keys before stringify is the deterministic fix.
  const requestFingerprint = idempotencyKey
    ? crypto.createHash('sha256').update(canonicalJson(req.body)).digest('hex')
    : null;

  if (isFrozen()) {
    throw new AppError(503, 'service_temporarily_unavailable', 'Card fulfillment is temporarily suspended. Please try again later.');
  }

  // Shape, range, and size are already guaranteed by validateCreateOrder.
  const { amount_usdc, webhook_url, metadata } = req.body;
  const rawAddress = req.body.billing_address || req.body.address;
  if (rawAddress !== undefined) {
    try {
      const normalizedAddress = normalizeCardholderAddress(rawAddress, {
        issuingPolicy: req.body.issuing_policy,
      });
      req.body.billing_address = normalizedAddress;
    } catch (err) {
      return res.status(400).json({
        error: 'invalid_billing_address',
        message: err.message,
        invalid_fields: err.invalidFields || ['address'],
        field_errors: err.fieldErrors,
      });
    }
  }
  const amount = parseFloat(amount_usdc);

  // Reachability, on the other hand, is not a shape check: it resolves
  // DNS and rejects anything pointing at a private range, so it is async
  // and belongs here rather than in the schema. The length cap in the
  // schema runs first, so a 100KB URL is rejected before it can cost a
  // resolution.
  if (webhook_url) {
    try {
      await assertSafeUrl(webhook_url);
    } catch (err) {
      return res.status(400).json({ error: 'invalid_webhook_url', message: err.message });
    }
  }

  const metadataStr = metadata === undefined ? null : JSON.stringify(metadata);

  // ── Async pre-work (must happen BEFORE the db.transaction) ─────────────────
  // usdToXlm is a Horizon fetch; we resolve it up-front and then let
  // the synchronous transaction below decide what to do with the
  // result. If the price oracle is down we simply don't advertise an
  // XLM payment branch for this order.
  let xlmAmount = null;
  try {
    xlmAmount = await usdToXlm(String(amount));
  } catch (err) {
    console.warn(`[orders] XLM price lookup failed: ${err.message}`);
  }

  // Stable USDC issuer for the Soroban payment envelope.
  const USDC_ISSUER =
    process.env.STELLAR_USDC_ISSUER || 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

  // ── Atomic DB work — closes the spend/policy/idempotency TOCTOUs ───────────
  //
  // Returns a discriminated union so all post-commit branching lives
  // outside the transaction. Anything that needs to be retried without
  // holding the write lock (HTTP response, outbound notifications,
  // spend-alert emails) runs AFTER the transaction commits.
  const txnResult = db.transaction(() => {
    // Re-check the idempotency cache inside the txn. If another
    // concurrent request finished and wrote the cache while we were
    // waiting on the BEGIN IMMEDIATE lock, we see their response here
    // and return it without double-creating an order.
    if (idempotencyKey) {
      const cached = /** @type {any} */ (
        db
          .prepare(
            `SELECT response_status, response_body, request_fingerprint
             FROM idempotency_keys WHERE key = ? AND api_key_id = ?`,
          )
          .get(idempotencyKey, req.apiKey.id)
      );
      if (cached) {
        if (cached.request_fingerprint && cached.request_fingerprint !== requestFingerprint) {
          return { kind: 'idem_conflict' };
        }
        return {
          kind: 'idem_hit',
          status: cached.response_status,
          body: JSON.parse(cached.response_body),
        };
      }
    }

    // Spend-limit check. SELECT + INSERT are now both inside the
    // same txn, so concurrent writers see each other's in-flight
    // totals.
    //
    // Adversarial audit F1-approval: 'awaiting_approval' MUST be in
    // the in-flight status list. Without it, an agent past their
    // approval threshold can submit N orders whose combined amount
    // exceeds spend_limit — each order's spend check sees zero
    // in-flight (because every prior submission is sitting in
    // awaiting_approval) and passes. When the owner sequentially
    // approves, the spend limit is quietly breached. The daily_limit
    // query in policy.js already counts awaiting_approval via its
    // `status NOT IN ('expired','rejected')` filter; the two
    // enforcement paths were just inconsistent. Rejected awaiting-
    // approval rows flip to 'rejected' and correctly drop out of the
    // sum.
    if (req.apiKey.spend_limit_usdc) {
      const settled = parseFloat(req.apiKey.total_spent_usdc || '0');
      const inFlightRow = /** @type {any} */ (
        db
          .prepare(
            `SELECT COALESCE(SUM(CAST(amount_usdc AS REAL)), 0) AS total
             FROM orders
             WHERE api_key_id = ?
               AND status IN ('pending_payment','ordering','refund_pending','awaiting_approval')`,
          )
          .get(req.apiKey.id)
      );
      const inFlight = inFlightRow ? parseFloat(inFlightRow.total) : 0;
      const limit = parseFloat(req.apiKey.spend_limit_usdc);
      if (settled + inFlight + amount > limit) {
        return {
          kind: 'spend_limit_exceeded',
          limit: req.apiKey.spend_limit_usdc,
          spent: req.apiKey.total_spent_usdc,
        };
      }
    }

    // Policy engine — its daily_limit query is now ALSO inside the txn,
    // so daily_limit can't be breached by concurrent POSTs either.
    const policyResult = checkPolicy(req.apiKey.id, amount_usdc, { mcc: req.body.mcc });
    if (policyResult.decision === 'blocked') {
      return {
        kind: 'policy_blocked',
        rule: policyResult.rule,
        message: policyResult.reason,
      };
    }

    const id = uuidv4();

    // Approval required branch.
    if (policyResult.decision === 'pending_approval') {
      db.prepare(
        `INSERT INTO orders (id, status, amount_usdc, api_key_id, webhook_url, request_id)
         VALUES (@id, 'awaiting_approval', @amount_usdc, @api_key_id, @webhook_url, @request_id)`,
      ).run({
        id,
        amount_usdc: String(amount),
        api_key_id: req.apiKey.id,
        webhook_url: webhook_url || null,
        request_id: req.id || null,
      });

      const approvalId = uuidv4();
      // Configurable approval TTL. Default 2 hours.
      const approvalTtlMs =
        Math.max(5, parseInt(process.env.APPROVAL_TTL_MINUTES || '120', 10)) * 60 * 1000;
      const expiresAt = new Date(Date.now() + approvalTtlMs).toISOString();
      db.prepare(
        `INSERT INTO approval_requests (id, api_key_id, order_id, amount_usdc, agent_note, expires_at)
         VALUES (@id, @api_key_id, @order_id, @amount_usdc, @agent_note, @expires_at)`,
      ).run({
        id: approvalId,
        api_key_id: req.apiKey.id,
        order_id: id,
        amount_usdc: String(amount),
        agent_note:
          typeof req.body.note === 'string' && req.body.note.length > 0
            ? req.body.note.slice(0, 1000)
            : null,
        expires_at: expiresAt,
      });

      recordDecision(
        req.apiKey.id,
        id,
        String(amount),
        'pending_approval',
        policyResult.rule,
        policyResult.reason,
      );

      const approvalBody = {
        order_id: id,
        phase: 'awaiting_approval',
        approval_request_id: approvalId,
        amount_usdc: String(amount),
        message: policyResult.reason,
        note: `The account owner has been notified. Poll GET /v1/orders/${id} to check status.`,
        expires_at: expiresAt,
      };

      if (idempotencyKey) {
        db.prepare(
          `INSERT OR IGNORE INTO idempotency_keys
           (key, api_key_id, request_fingerprint, response_status, response_body)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(idempotencyKey, req.apiKey.id, requestFingerprint, 202, JSON.stringify(approvalBody));
      }

      return {
        kind: 'approval',
        status: 202,
        body: approvalBody,
        approvalId,
        id,
        reason: policyResult.reason,
      };
    }

    // Sandbox mode — insert 'delivered' row with sealed fake card.
    if (req.apiKey.mode === 'sandbox') {
      const { sealCard } = require('../lib/card-vault');
      const sealed = sealCard({
        number: '4111111111111111',
        cvv: '123',
        expiry: '12/99',
        brand: 'Visa',
      });
      db.prepare(
        `INSERT INTO orders (id, status, amount_usdc, api_key_id, webhook_url, metadata, request_id,
                             card_number, card_cvv, card_expiry, card_brand)
         VALUES (@id, 'delivered', @amount_usdc, @api_key_id, @webhook_url, @metadata, @request_id,
                 @num, @cvv, @expiry, @brand)`,
      ).run({
        id,
        amount_usdc: String(amount),
        api_key_id: req.apiKey.id,
        webhook_url: webhook_url || null,
        metadata: metadataStr,
        request_id: req.id || null,
        num: sealed.number,
        cvv: sealed.cvv,
        expiry: sealed.expiry,
        brand: sealed.brand,
      });
      const sandboxBody = {
        order_id: id,
        status: 'delivered',
        phase: 'ready',
        amount_usdc: String(amount),
        sandbox: true,
        card: { number: '4111111111111111', cvv: '123', expiry: '12/99', brand: 'Visa' },
      };
      if (idempotencyKey) {
        db.prepare(
          `INSERT OR IGNORE INTO idempotency_keys
           (key, api_key_id, request_fingerprint, response_status, response_body)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(idempotencyKey, req.apiKey.id, requestFingerprint, 201, JSON.stringify(sandboxBody));
      }
      return { kind: 'order', status: 201, body: sandboxBody };
    }

    // Real mode — real Soroban contract payment instructions.
    const contractPayment = {
      type: 'soroban_contract',
      contract_id: process.env.RECEIVER_CONTRACT_ID,
      order_id: id,
      usdc: { amount: String(amount), asset: `USDC:${USDC_ISSUER}` },
      ...(xlmAmount && { xlm: { amount: xlmAmount } }),
    };
    insertPendingPaymentOrder({
      id,
      amount_usdc: String(amount),
      expected_xlm_amount: xlmAmount || null,
      api_key_id: req.apiKey.id,
      webhook_url: webhook_url || null,
      metadata: metadataStr,
      vcc_payment_json: JSON.stringify(contractPayment),
      request_id: req.id || null,
    });
    const freshKey = /** @type {any} */ (
      db.prepare(`SELECT * FROM api_keys WHERE id = ?`).get(req.apiKey.id)
    );
    const budget = buildBudget(freshKey);
    const responseBody = {
      order_id: id,
      status: 'pending_payment',
      phase: 'awaiting_payment',
      amount_usdc: String(amount),
      payment: contractPayment,
      poll_url: `/v1/orders/${id}`,
      budget,
    };
    if (idempotencyKey) {
      db.prepare(
        `INSERT OR IGNORE INTO idempotency_keys
         (key, api_key_id, request_fingerprint, response_status, response_body)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(idempotencyKey, req.apiKey.id, requestFingerprint, 201, JSON.stringify(responseBody));
    }
    return { kind: 'order', status: 201, body: responseBody };
  })();

  // ── Post-commit dispatch ────────────────────────────────────────────────────
  switch (txnResult.kind) {
    case 'idem_conflict':
      bizEvent('idempotency.conflict', {
        api_key_id: req.apiKey.id,
        idempotency_key: idempotencyKey.slice(0, 16),
      });
      return res.status(409).json({
        error: 'idempotency_conflict',
        message: 'Idempotency-Key reused with a different request body.',
      });
    case 'idem_hit':
      bizEvent('idempotency.cache_hit', {
        api_key_id: req.apiKey.id,
        idempotency_key: idempotencyKey.slice(0, 16),
        cached_status: txnResult.status,
      });
      return res.status(txnResult.status).json(txnResult.body);
    case 'spend_limit_exceeded':
      return res.status(403).json({
        error: 'spend_limit_exceeded',
        limit: txnResult.limit,
        spent: txnResult.spent,
      });
    case 'policy_blocked':
      return res.status(403).json({
        error: 'policy_blocked',
        rule: txnResult.rule,
        message: txnResult.message,
      });
    case 'approval':
      // Fire the owner notification AFTER commit so the email/Discord
      // ping doesn't hold the write lock on slow SMTP.
      notifyOwnerApprovalNeeded({
        approvalId: txnResult.approvalId,
        orderId: txnResult.id,
        amountUsdc: amount_usdc,
        apiKeyId: req.apiKey.id,
        keyLabel: req.apiKey.label,
        reason: txnResult.reason,
      });
      return res.status(txnResult.status).json(txnResult.body);
    case 'order':
      // Spend alert — notify owner if key is near daily or total limit.
      checkSpendAlert(req.apiKey.id, amount).catch(() => {});
      return res.status(txnResult.status).json(txnResult.body);
    default:
      // Exhaustiveness check — should never hit.
      throw new AppError(500, 'internal_error');
  }
}));

// Batch order body envelope schema. Individual order specs are validated
// in parallel inside createBatchOrders so the response can return every
// failing index at once rather than stopping at the first Zod issue.
const CreateBatchOrdersBody = z
  .object({
    orders: z.unknown(),
  })
  .passthrough();

const validateCreateBatchOrders = validate({
  body: CreateBatchOrdersBody,
});

// POST /orders/batch — create up to MAX_BATCH_ORDERS orders atomically.
// Mounted at /v1/orders/batch (which has a dedicated 500kb body parser in app.js).
router.post('/batch', orderCreateLimiter, validateCreateBatchOrders, async (req, res, next) => {
  try {
    if (isFrozen()) {
      return res.status(503).json({
        error: 'service_temporarily_unavailable',
        message: 'Card fulfillment is temporarily suspended. Please try again later.',
      });
    }

    const result = await createBatchOrders({
      apiKeyId: req.apiKey.id,
      orders: req.body.orders,
      requestId: req.id || null,
    });

    const { _approvalNotifications, _keyLabel, status, ok, ...responseBody } = result;

    if (!ok) {
      bizEvent('orders.batch_rejected', {
        api_key_id: req.apiKey.id,
        batch_id: responseBody.batch_id,
        error: responseBody.error,
        total: responseBody.summary?.total ?? 0,
        failed: responseBody.summary?.failed ?? 0,
      });
      return res.status(status).json(responseBody);
    }

    // Fire post-commit notifications out-of-band so SMTP / Discord never
    // hold the SQLite write lock.
    if (Array.isArray(_approvalNotifications)) {
      for (const note of _approvalNotifications) {
        notifyOwnerApprovalNeeded({
          approvalId: note.approvalId,
          orderId: note.orderId,
          amountUsdc: note.amountUsdc,
          apiKeyId: req.apiKey.id,
          keyLabel: _keyLabel,
          reason: note.reason,
        });
      }
    }

    const totalAmount = parseFloat(responseBody.total_amount_usdc);
    if (Number.isFinite(totalAmount) && totalAmount > 0) {
      checkSpendAlert(req.apiKey.id, totalAmount).catch(() => {});
    }

    bizEvent('orders.batch_created', {
      api_key_id: req.apiKey.id,
      batch_id: responseBody.batch_id,
      created: responseBody.summary.created,
      awaiting_approval: responseBody.summary.awaiting_approval,
      total_amount_usdc: responseBody.total_amount_usdc,
      max_batch_orders: MAX_BATCH_ORDERS,
    });

    return res.status(status).json(responseBody);
  } catch (err) {
    return next(err);
  }
});

// GET /orders — list agent's own orders.
// Audit A-19: supports `since_created_at` / `since_updated_at` ISO-8601
// timestamps so agents can poll for new orders without re-fetching the
// whole history, plus `offset` for simple pagination and a tighter hard
// cap on `limit` (200 from the previous 100 to support larger polling
// windows without exceeding DB response size).
// validateListOrders whitelists `status`, rejects malformed ISO
// timestamps, and clamps `limit` / `offset` into range, so everything
// below is already a trusted value of the right type. Before it, an
// unknown status returned an empty list — indistinguishable from "you
// have no orders" — and a malformed `since_*` value was compared
// lexically against an ISO column, silently matching everything or
// nothing.
router.get('/', requireScope('orders:read'), orderPollLimiter, validateListOrders, (req, res) => {
  const { status, limit, offset, since_created_at, since_updated_at, starting_after } = req.query;

  if (starting_after !== undefined) {
    // Cursor path: keyset pagination — O(log N + limit) regardless of depth.
    const anchor = decodeCursor(/** @type {string} */ (starting_after));
    if (starting_after && !anchor) {
      return res
        .status(400)
        .json({ error: 'invalid_cursor', message: 'starting_after is not a valid cursor' });
    }
    const rows = db.listOrdersCursor({
      apiKeyId: req.apiKey.id,
      status: /** @type {string | undefined} */ (status),
      sinceCreatedAt: /** @type {string | undefined} */ (since_created_at),
      sinceUpdatedAt: /** @type {string | undefined} */ (since_updated_at),
      limit: /** @type {number} */ (limit) + 1,
      startingAfter: anchor,
    });
    return res.json(slicePage(rows, /** @type {number} */ (limit)));
  }

  // Legacy OFFSET path: preserved for backward compatibility with existing clients.
  const orders = db.listOrders({
    apiKeyId: req.apiKey.id,
    status,
    limit,
    offset,
    sinceCreatedAt: since_created_at,
    sinceUpdatedAt: since_updated_at,
  });
  res.json(orders);
});

// Map internal pipeline statuses → stable agent-facing phase
const PHASE = {
  awaiting_approval: 'awaiting_approval',
  pending_payment: 'awaiting_payment',
  partially_paid: 'partially_paid',
  expired: 'expired',
  rejected: 'rejected',
  ordering: 'processing',
  delivered: 'ready',
  failed: 'failed',
  refund_pending: 'failed',
  refunded: 'refunded',
  // Quarantined for manual recovery: VCC failed AFTER stellar_card paid CTX,
  // so the gift card exists upstream and is being recovered manually.
  // Distinct phase 'pending_recovery' so agents that branch on phase
  // can differentiate from a clean 'failed' (refunded).
  pending_manual_recovery: 'pending_recovery',
};

// Build the public-facing payload for an order row. Shared by GET /:id and
// GET /:id/stream so both return exactly the same shape.
function buildOrderResponse(order) {
  const response = {
    order_id: order.id,
    status: order.status,
    phase: PHASE[order.status] ?? 'processing',
    amount_usdc: order.amount_usdc,
    payment_asset: order.payment_asset,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };

  if (order.status === 'awaiting_approval') {
    const approval = /** @type {any} */ (
      db
        .prepare(`SELECT id, expires_at, status FROM approval_requests WHERE order_id = ?`)
        .get(order.id)
    );
    response.approval_request_id = approval?.id ?? null;
    response.note = 'Awaiting owner approval. The account owner has been notified.';
    response.expires_at = approval?.expires_at ?? null;
  }

  if (order.status === 'pending_payment' && order.vcc_payment_json) {
    try {
      response.payment = JSON.parse(order.vcc_payment_json);
    } catch {
      /* malformed JSON — omit payment */
    }
  }

  if (order.status === 'delivered') {
    // Terminated cards must never be revealed again — the card is dead
    // at the issuer, so returning its PAN/CVV would only leak a secret
    // that has no legitimate use. Surface the lifecycle status instead
    // of the card payload.
    const cardStatus = order.card_status || 'active';
    response.card_status = cardStatus;
    if (cardStatus === 'terminated') {
      response.card = null;
      response.note = 'This card has been terminated and its details are no longer available.';
    } else {
      // F1: card_number/cvv/expiry are sealed at rest. openCard pass-throughs
      // plaintext rows during the upgrade window so legacy orders still work.
      const { openCard } = require('../lib/card-vault');
      const { normalizeCardBrand } = require('../lib/normalize-card');
      const card = openCard(order);
      if (card) {
        // Replace the raw upstream brand (e.g. "Visa® Reward Card, 6-Month
        // Expiration [ITNL] eGift Card") with a stable agent-facing label
        // before sending to the agent. The raw brand stays in the DB row
        // for ops/audit but never reaches the agent transcript.
        card.brand = normalizeCardBrand(card.brand);
      }
      response.card = card;
    }
  }

  if (order.status === 'expired') {
    response.note = 'Payment window expired. No funds were taken.';
  }

  if (order.status === 'rejected') {
    response.error = order.error ?? 'rejected_by_owner';
    response.note = 'This transaction was rejected. No funds were taken.';
  }

  if (['failed', 'refund_pending', 'refunded', 'pending_manual_recovery'].includes(order.status)) {
    response.error = order.error;
    if (order.status === 'refunded') {
      response.refund = { stellar_txid: order.refund_stellar_txid };
    }
    if (order.status === 'pending_manual_recovery') {
      response.note =
        'Your payment was received and the gift card was issued, but extraction failed. ' +
        'An operator is recovering it manually — do not retry. Support will update you with a resolution.';
    }
  }

  if (order.metadata) {
    try {
      response.metadata = JSON.parse(order.metadata);
    } catch {
      /* skip malformed */
    }
  }

  return response;
}

const TERMINAL_STATUSES = new Set([
  'delivered',
  'failed',
  'refunded',
  'expired',
  'rejected',
  'pending_manual_recovery',
]);

// GET /orders/:id/stream — SSE stream of phase transitions.
//
// Replaces HTTP polling for long-lived agents: one open connection gets
// pushed every state change until the order reaches a terminal phase, at
// which point the server closes the stream. Internal implementation is a
// 500ms SQLite tick per connection (cheap at our current scale; swap for an
// in-process EventEmitter later if fanout grows).
//
// Client protocol (standard SSE):
//   event: phase
//   id: <ms-since-epoch of updated_at>
//   data: <same JSON body as GET /orders/:id>
//
// Reconnection: each event carries the full current state, so a client can
// reopen the stream at any time and rebuild its view from the first event
// without needing Last-Event-ID replay.
// Adversarial audit F2-orders (2026-04-15): the stream endpoint must
// share the same per-key rate budget as the polling endpoints. Before
// this limiter was wired in, an attacker could rapid-cycle
// open-close-open against a terminal-status order: each open ran
// SELECT *, acquired a slot, flushed headers, emitted, released the
// slot on terminal-check. The per-key concurrent-stream cap
// (MAX_STREAMS_PER_KEY=20) never tripped because the slot was released
// immediately. A tight loop could hit 1000+ opens/sec, hammering
// SQLite and socket setup without breaching any counter. Using the
// existing 600/min poll limiter caps that axis correctly.
router.get('/:id/stream', requireScope('orders:read'), orderPollLimiter, validateOrderIdParam, (req, res) => {
  const orderId = req.params.id;
  const keyId = req.apiKey.id;

  const initial = /** @type {any} */ (
    db.prepare(`SELECT * FROM orders WHERE id = ? AND api_key_id = ?`).get(orderId, keyId)
  );
  if (!initial) {
    return res.status(404).json({ error: 'order_not_found' });
  }

  // Acquire a concurrent-stream slot before flushing headers. If the
  // api key is at its MAX_STREAMS_PER_KEY ceiling or the backend is at
  // its global MAX_STREAMS_TOTAL, reject with 429 so the agent backs
  // off. A legitimate SDK opens exactly one stream per outstanding
  // order; hitting this limit means the agent is leaking streams or
  // trying a DoS.
  const slot = tryAcquireStreamSlot(keyId);
  if (!slot.ok) {
    return res.status(429).json({
      error: 'too_many_streams',
      reason: slot.reason,
      message:
        'This api key has too many concurrent SSE streams open. Close some before opening more.',
    });
  }

  // Adversarial audit F1-orders-stream (2026-04-15): forward-declare
  // the two intervals and the `closed` flag so `closeStream` can be
  // defined and WIRED TO req.on('close') BEFORE the initial
  // emit. Previously the initial-emit path ran synchronously between
  // slot acquisition and req.on('close') registration — so if
  // buildOrderResponse threw (corrupt sealed card blob, malformed
  // metadata JSON, openCard() vault miss) or res.write threw (socket
  // already dead after flushHeaders), the exception propagated to
  // Express without ever releasing the slot. The counter leaked
  // permanently until process restart; after enough errors the
  // per-key or global stream cap blocked legitimate traffic with no
  // recovery path. Now the close handler is live from the moment the
  // slot is taken, so any throw in the initial emit lands in its own
  // try/catch that calls closeStream() and releases the slot.
  let lastUpdated = '';
  let closed = false;
  /** @type {NodeJS.Timeout | null} */
  let tick = null;
  /** @type {NodeJS.Timeout | null} */
  let keepalive = null;

  // Close-and-cleanup helper. Single source of truth for stream
  // teardown — the terminal-state branch inside the tick, the
  // req.on('close') handler, the initial-emit error branch, and any
  // error path inside the interval callbacks all route through here.
  // Idempotent via the `closed` flag so a double-call (e.g., tick
  // hits terminal and then req.on('close') fires right after) doesn't
  // under-count the per-key slot total.
  //
  // res.end() is safe to call on an already-closed response: Node's
  // HTTP module treats it as a no-op / ERR_STREAM_WRITE_AFTER_END
  // (non-fatal) so we can invoke it unconditionally.
  function closeStream() {
    if (closed) return;
    closed = true;
    if (tick) clearInterval(tick);
    if (keepalive) clearInterval(keepalive);
    releaseStreamSlot(keyId);
    try {
      res.end();
    } catch {
      /* socket already dead */
    }
  }

  // Register the close handler IMMEDIATELY after acquiring the slot
  // so every exit path — including an exception thrown between this
  // line and the interval setup below — releases the slot exactly
  // once. Without this, the body of the handler had ~40 lines of
  // synchronous work (flushHeaders, initial emit, interval setup)
  // during which a thrown exception would bypass cleanup entirely.
  req.on('close', () => {
    closeStream();
  });

  try {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // tell nginx to pass bytes straight through
    });
    res.flushHeaders?.();
    res.write(': connected\n\n');
  } catch (err) {
    console.error(
      `[orders.stream] header flush error for ${orderId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    closeStream();
    return;
  }

  function emit(row) {
    const payload = buildOrderResponse(row);
    const id = Date.parse(row.updated_at) || Date.now();
    res.write(`id: ${id}\nevent: phase\ndata: ${JSON.stringify(payload)}\n\n`);
    return TERMINAL_STATUSES.has(row.status);
  }

  // Initial state — so reconnects always see current phase on first
  // message. Wrap in try/catch because buildOrderResponse can throw
  // from openCard() (sealed blob decryption failure, missing vault
  // key) or metadata JSON.parse, and res.write can throw on a dead
  // socket. Any throw must close the stream cleanly, not leak the
  // slot into a global counter.
  let terminal;
  try {
    lastUpdated = initial.updated_at;
    terminal = emit(initial);
  } catch (err) {
    console.error(
      `[orders.stream] initial emit error for ${orderId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    closeStream();
    return;
  }
  if (terminal) {
    closeStream();
    return;
  }

  // F1-sse-stream: wrap the tick in try/catch. Previously a SQLite
  // throw (transient lock, disk error, corrupt row) or a res.write()
  // throw (socket closed before Node emits the 'close' event — e.g.,
  // abrupt TCP reset) escaped the setInterval callback as an
  // uncaught exception, landed in the index.js global handler, and
  // kicked a graceful shutdown — taking the whole process down from
  // a single bad row or racy disconnect. Now we log the error to
  // stderr, close just this stream, and let the other ~999
  // concurrent streams and every background job keep running.
  tick = setInterval(() => {
    if (closed) return;
    try {
      const row = /** @type {any} */ (
        db.prepare(`SELECT * FROM orders WHERE id = ? AND api_key_id = ?`).get(orderId, keyId)
      );
      if (!row) {
        closeStream();
        return;
      }
      if (row.updated_at !== lastUpdated) {
        lastUpdated = row.updated_at;
        if (emit(row)) closeStream();
      }
    } catch (err) {
      console.error(
        `[orders.stream] tick error for ${orderId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      closeStream();
    }
  }, 500);

  // SSE comment ping every 15s so intermediate proxies don't idle-kill.
  // Same catch-and-close discipline as the tick — a dead socket can
  // surface as a res.write() throw between Node's 'close' event and
  // our handler running. Don't take the process down for it.
  keepalive = setInterval(() => {
    if (closed) return;
    try {
      res.write(': keepalive\n\n');
    } catch (err) {
      console.error(
        `[orders.stream] keepalive error for ${orderId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      closeStream();
    }
  }, 15000);

  // F1-orders-stream (2026-04-15): the req.on('close') registration
  // that used to live here moved up to immediately after slot
  // acquisition, so every early-exit path (initial-emit throw, header
  // flush throw, interval setup throw) also triggers a slot release.
});

// GET /orders/:id — poll status, returns card details when delivered
router.get('/:id', requireScope('orders:read'), orderPollLimiter, validateOrderIdParam, (req, res) => {
  const order = /** @type {any} */ (
    db
      .prepare(`SELECT * FROM orders WHERE id = ? AND api_key_id = ?`)
      .get(req.params.id, req.apiKey.id)
  );
  if (!order) return res.status(404).json({ error: 'order_not_found' });
  res.json(buildOrderResponse(order));
});

// ── Virtual card lifecycle (freeze / terminate) ─────────────────────────────
//
// POST /cards/:id/freeze   — suspend a delivered card instantly
// POST /cards/:id/terminate — permanently cancel a delivered card
//
// Both routes authenticate the caller (req.apiKey is set by the auth
// middleware mounted ahead of this router), verify ownership by scoping
// the SELECT to api_key_id, call the upstream VCC issuer, persist the
// new status, and append an audit-trail entry. Terminated cards are
// blocked from subsequent reveal calls (see buildOrderResponse, which
// refuses to open the sealed card blob once status is 'terminated').

// Card lifecycle statuses. Kept separate from ORDER_STATUSES because
// these describe the *card* rather than the order pipeline, and an
// order can be 'delivered' while its card is 'frozen' or 'terminated'.
const CARD_STATUS = {
  ACTIVE: 'active',
  FROZEN: 'frozen',
  TERMINATED: 'terminated',
};

// Statuses from which a freeze is legal. A frozen card can be re-frozen
// (idempotent no-op at the issuer); a terminated card cannot be frozen.
const FREEZABLE_STATUSES = new Set([CARD_STATUS.ACTIVE, CARD_STATUS.FROZEN]);
// Only an active or frozen card can be terminated. Terminating an
// already-terminated card is a no-op returning the current state.
const TERMINABLE_STATUSES = new Set([CARD_STATUS.ACTIVE, CARD_STATUS.FROZEN]);

// Resolve the caller's card row, or send the appropriate error and
// return null. Ownership is enforced by the api_key_id predicate — a
// card belonging to another key returns 404 (not 403) so an attacker
// cannot probe for the existence of other keys' cards.
function loadOwnedCard(req, res) {
  const card = /** @type {any} */ (
    db
      .prepare(`SELECT * FROM orders WHERE id = ? AND api_key_id = ?`)
      .get(req.params.id, req.apiKey.id)
  );
  if (!card) {
    res.status(404).json({ error: 'card_not_found' });
    return null;
  }
  if (card.status !== 'delivered') {
    res.status(409).json({
      error: 'card_not_delivered',
      message: 'Only delivered cards can be frozen or terminated.',
      status: card.status,
    });
    return null;
  }
  return card;
}

// Current card lifecycle status, defaulting to 'active' for legacy rows
// that predate the card_status column.
function currentCardStatus(card) {
  return card.card_status || CARD_STATUS.ACTIVE;
}

// Shared handler body for freeze and terminate. `action` is either
// 'freeze' or 'terminate'; the two flows differ only in which upstream
// call is made, which statuses are legal, and the resulting status.
async function handleCardLifecycle(req, res, action) {
  const card = loadOwnedCard(req, res);
  if (!card) return;

  const fromStatus = currentCardStatus(card);
  const isFreeze = action === 'freeze';
  const allowed = isFreeze ? FREEZABLE_STATUSES : TERMINABLE_STATUSES;
  const targetStatus = isFreeze ? CARD_STATUS.FROZEN : CARD_STATUS.TERMINATED;

  // Idempotent short-circuit: terminating an already-terminated card
  // returns the current state without a second upstream call.
  if (!isFreeze && fromStatus === CARD_STATUS.TERMINATED) {
    return res.json({
      card_id: card.id,
      card_status: CARD_STATUS.TERMINATED,
      already_terminated: true,
    });
  }

  if (!allowed.has(fromStatus)) {
    return res.status(409).json({
      error: 'invalid_card_state',
      message: `Cannot ${action} a card in status '${fromStatus}'.`,
      card_status: fromStatus,
    });
  }

  // Call the upstream issuer. A failure here must NOT change the local
  // status — the card is still whatever the issuer says it is.
  try {
    if (isFreeze) {
      await vccClient.freezeCard(card.id);
    } else {
      await vccClient.terminateCard(card.id);
    }
  } catch (err) {
    bizEvent('card.lifecycle.upstream_failed', {
      api_key_id: req.apiKey.id,
      card_id: card.id,
      action,
      error: err instanceof Error ? err.message : String(err),
    });
    return res.status(502).json({
      error: 'upstream_error',
      message: `The card issuer could not ${action} this card. Please retry.`,
    });
  }

  // Persist the new status and append the audit-trail entry atomically.
  db.transaction(() => {
    db.prepare(`UPDATE orders SET card_status = ?, updated_at = datetime('now') WHERE id = ?`).run(
      targetStatus,
      card.id,
    );
    auditLog({
      api_key_id: req.apiKey.id,
      action: `card.${action}`,
      target_type: 'card',
      target_id: card.id,
      metadata: { from_status: fromStatus, to_status: targetStatus },
      request_id: req.id || null,
    });
  })();

  bizEvent('card.lifecycle', {
    api_key_id: req.apiKey.id,
    card_id: card.id,
    action,
    from_status: fromStatus,
    to_status: targetStatus,
  });

  return res.json({
    card_id: card.id,
    card_status: targetStatus,
    previous_status: fromStatus,
  });
}

router.post('/:id/freeze', orderPollLimiter, validateOrderIdParam, (req, res) =>
  handleCardLifecycle(req, res, 'freeze'),
);

router.post('/:id/terminate', orderPollLimiter, validateOrderIdParam, (req, res) =>
  handleCardLifecycle(req, res, 'terminate'),
);

// Notify owner via Discord + email when an approval is needed
async function notifyOwnerApprovalNeeded({
  approvalId,
  orderId,
  amountUsdc,
  apiKeyId,
  keyLabel,
  reason,
}) {
  const label = keyLabel ? `"${keyLabel}"` : apiKeyId.slice(0, 8);

  // Discord
  const discordUrl = process.env.DISCORD_WEBHOOK_OWNER;
  if (discordUrl) {
    fetch(discordUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [
          {
            title: `⏳ Approval required — $${amountUsdc}`,
            description: reason,
            color: 0xfbbf24,
            fields: [
              { name: 'Agent', value: label, inline: true },
              { name: 'Amount', value: `$${amountUsdc} USDC`, inline: true },
              { name: 'Order', value: orderId.slice(0, 8), inline: true },
            ],
            footer: { text: `Approval ID: ${approvalId} · Expires in 2h` },
          },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    }).catch(() => {});
  }

  // Email to owner
  try {
    const ownerRow = /** @type {any} */ (
      db.prepare(`SELECT email FROM users WHERE role = 'owner' LIMIT 1`).get()
    );
    if (ownerRow?.email) {
      await sendApprovalEmail(ownerRow.email, {
        approvalId,
        orderId,
        amountUsdc,
        keyLabel: label,
        reason,
      });
    }
  } catch {
    /* non-critical */
  }
}

// Fire-and-forget spend alert when an order is placed.
// Alerts at 80% and 90% of daily and total limits.
// Uses system_state to debounce — only alerts once per threshold crossing.
async function checkSpendAlert(apiKeyId, newAmount) {
  const key = /** @type {any} */ (db.prepare(`SELECT * FROM api_keys WHERE id = ?`).get(apiKeyId));
  if (!key) return;
  const ownerRow = /** @type {any} */ (
    db.prepare(`SELECT email FROM users WHERE role = 'owner' LIMIT 1`).get()
  );
  if (!ownerRow?.email) return;

  const label = key.label || apiKeyId.slice(0, 8);
  const THRESHOLDS = [80, 90, 100];

  // Total spend limit
  if (key.spend_limit_usdc) {
    const limit = parseFloat(key.spend_limit_usdc);
    const spent = parseFloat(key.total_spent_usdc || '0') + parseFloat(newAmount);
    const pct = Math.floor((spent / limit) * 100);
    for (const threshold of THRESHOLDS) {
      if (pct >= threshold) {
        const alertKey = `spend_alert:${apiKeyId}:total:${threshold}`;
        const already = db.prepare(`SELECT value FROM system_state WHERE key = ?`).get(alertKey);
        if (!already) {
          db.prepare(`INSERT OR IGNORE INTO system_state (key, value) VALUES (?, '1')`).run(
            alertKey,
          );
          sendSpendAlertEmail(ownerRow.email, {
            keyLabel: label,
            pct: threshold,
            spentUsdc: spent.toFixed(2),
            limitUsdc: key.spend_limit_usdc,
            limitType: 'total',
          }).catch(() => {});
        }
        break;
      }
    }
  }

  // Daily limit
  if (key.policy_daily_limit_usdc) {
    const limit = parseFloat(key.policy_daily_limit_usdc);
    const row = /** @type {any} */ (
      db
        .prepare(
          `
      SELECT COALESCE(SUM(CAST(amount_usdc AS REAL)), 0) AS total
      FROM orders
      WHERE api_key_id = ? AND status NOT IN ('expired', 'rejected') AND date(created_at) = date('now')
    `,
        )
        .get(apiKeyId)
    );
    // The SUM already includes the just-inserted order, so don't add
    // newAmount again — that would double-count the current order.
    const spentToday = parseFloat(row.total);
    const pct = Math.floor((spentToday / limit) * 100);
    const today = new Date().toISOString().slice(0, 10);
    for (const threshold of THRESHOLDS) {
      if (pct >= threshold) {
        const alertKey = `spend_alert:${apiKeyId}:daily:${threshold}:${today}`;
        const already = db.prepare(`SELECT value FROM system_state WHERE key = ?`).get(alertKey);
        if (!already) {
          db.prepare(`INSERT OR IGNORE INTO system_state (key, value) VALUES (?, '1')`).run(
            alertKey,
          );
          sendSpendAlertEmail(ownerRow.email, {
            keyLabel: label,
            pct: threshold,
            spentUsdc: spentToday.toFixed(2),
            limitUsdc: key.policy_daily_limit_usdc,
            limitType: 'daily',
          }).catch(() => {});
        }
        break;
      }
    }
  }
}

module.exports = router;
module.exports.buildBudget = buildBudget;
module.exports.policyCheck = policyCheck;
module.exports.openSSEStreamCount = openSSEStreamCount;
module.exports.tryAcquireStreamSlot = tryAcquireStreamSlot;
module.exports.releaseStreamSlot = releaseStreamSlot;
// Exported so api/usage.js can reuse the same per-key bucket on the small
// read endpoints (/v1/policy/check, /v1/usage). Keeping a single limiter
// for "agent reads" means one noisy key can't steal its own poll budget
// by spamming preview endpoints.
module.exports.orderPollLimiter = orderPollLimiter;
module.exports.orderCreateLimiter = orderCreateLimiter;
module.exports.createOrderCreateLimiter = createOrderCreateLimiter;
module.exports.CARD_STATUS = CARD_STATUS;
