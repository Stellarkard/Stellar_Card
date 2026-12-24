// @ts-check
// @ts-check
// VCC client — dispatches fulfillment jobs to the VCC service (vcc.ctx.com).
// Auto-registers with VCC on first use — no manual secret sharing needed.

const crypto = require('crypto');
const db = require('./db');
const { event: bizEvent } = require('./lib/logger');
const { normalizeCardholderAddress } = require('./lib/normalize-card');

const VCC_API_BASE = process.env.VCC_API_BASE;

// Token encryption key resolution. CARDS402_SECRET_BOX_KEY is the
// canonical key for at-rest encryption across stellar_card (see
// lib/secret-box.js); VCC_TOKEN_KEY was the legacy name and is kept
// solely as a decrypt-only fallback so existing tokens encrypted with
// the legacy key can still be opened during a one-time rotation. New
// tokens are always sealed under CARDS402_SECRET_BOX_KEY.
if (
  !process.env.CARDS402_SECRET_BOX_KEY &&
  !process.env.VCC_TOKEN_KEY &&
  process.env.NODE_ENV !== 'test'
) {
  console.warn(
    '[vcc-client] WARNING: neither CARDS402_SECRET_BOX_KEY nor VCC_TOKEN_KEY is set — VCC API token will be stored in plaintext',
  );
}

// ── VCC HTTP request timeout and retry policy (#955) ─────────────────────────
//
// All upstream VCC API calls must be resilient to transient server errors and
// network timeouts. Policy:
//   - 8-second timeout on every HTTP call.
//   - Retry on 502, 503, 504, and network-level failures (timeout, ECONNREFUSED)
//     up to 3 times total (1 original + 2 retries → 3 attempts).
//   - Randomized exponential jitter between attempts: ~1s, ~2.5s, ~5s.
//   - Do NOT retry client errors: 400, 401, 403, 422 (and all 4xx in general).
//     Client errors indicate a request the server understood but rejected; retrying
//     would just repeat the same rejected call.
//
// Callers use `fetchVcc(url, fetchOpts, label)` which wraps the raw `fetch`
// with the timeout, retry, and circuit-breaker integration.

const VCC_REQUEST_TIMEOUT_MS = 8_000;
const VCC_MAX_ATTEMPTS = 3;

// Base jitter delays (ms) per retry attempt — actual delay is base ± 20% random jitter.
// Attempt 1 → ~1 000 ms, Attempt 2 → ~2 500 ms, Attempt 3 would exceed max retries.
const VCC_RETRY_BASE_MS = [0, 1_000, 2_500, 5_000];

/**
 * Determine whether a failed fetch should be retried.
 * Network-level errors (no status) → retry.
 * 502, 503, 504 → retry.
 * Any other 4xx / 5xx → no retry (treat 4xx as final, other 5xx as unknown).
 *
 * @param {{ status?: number } | null} res  null means a network/timeout error
 * @returns {boolean}
 */
function isRetryableVccError(res) {
  if (res === null) return true; // network/timeout
  const { status } = res;
  if (status === 502 || status === 503 || status === 504) return true;
  return false; // includes 4xx (400, 401, 403, 422, etc.) and other 5xx
}

/**
 * Sleep for `ms` milliseconds with ±20% random jitter so concurrent retries
 * don't all fire at the same instant (thundering-herd mitigation).
 * @param {number} ms base delay
 */
function sleepWithJitter(ms) {
  if (ms <= 0) return Promise.resolve();
  const jitter = ms * 0.2 * (Math.random() * 2 - 1); // ±20%
  const actual = Math.max(0, Math.round(ms + jitter));
  return new Promise((r) => setTimeout(r, actual));
}

/**
 * Fetch a VCC API endpoint with timeout, retry, and circuit-breaker
 * integration. Wraps the global `fetch` with:
 *   - AbortSignal.timeout(VCC_REQUEST_TIMEOUT_MS)
 *   - Up to VCC_MAX_ATTEMPTS total attempts on retryable errors
 *   - Exponential jitter backoff between attempts
 *   - recordVccFailure / recordVccSuccess for circuit-breaker accounting
 *
 * Returns the Response on success. Throws on final failure, 4xx, or
 * circuit open.
 *
 * @param {string} url
 * @param {RequestInit} opts
 * @param {string} [label]  for log lines
 * @returns {Promise<Response>}
 */
async function fetchVcc(url, opts, label = 'vcc') {
  vccCircuitGuard();

  let lastErr = null;
  let lastRes = null;

  for (let attempt = 1; attempt <= VCC_MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      await sleepWithJitter(VCC_RETRY_BASE_MS[attempt - 1] ?? 5_000);
      vccCircuitGuard(); // re-check after the sleep in case another call tripped the breaker
    }

    const requestStartedAt = Date.now();
    try {
      const res = await fetch(url, {
        ...opts,
        signal: AbortSignal.timeout(VCC_REQUEST_TIMEOUT_MS),
      });

      // Issue #632: one `http.vcc` crumb per attempt, carrying the status
      // code and duration. The recorder strips the query string and runs
      // every `extra` field through the event redaction rules, so no
      // request parameter can leave the process in a breadcrumb.
      addHttpBreadcrumb({
        method: opts.method || 'GET',
        url,
        status: res.status,
        startMs: requestStartedAt,
        extra: { label, attempt },
      });

      if (res.ok) {
        recordVccSuccess();
        return res;
      }

      // Non-OK response — decide whether to retry.
      lastRes = res;
      lastErr = null;

      if (!isRetryableVccError(res)) {
        // Client error or non-retryable server error — count failure only on
        // 5xx (a 4xx is a request problem, not an infrastructure problem).
        if (res.status >= 500) recordVccFailure();
        return res; // let the caller handle the status code
      }

      // Retryable server error (502/503/504).
      recordVccFailure();
      bizEvent(`${label}.retry`, {
        url,
        attempt,
        status: res.status,
        max_attempts: VCC_MAX_ATTEMPTS,
      });
    } catch (err) {
      // Network-level error (timeout / ECONNREFUSED / AbortError).
      // No status code: the recorder maps the missing status to `error`
      // level so a dead upstream still shows up in the breadcrumb trail.
      addHttpBreadcrumb({
        method: opts.method || 'GET',
        url,
        startMs: requestStartedAt,
        extra: { label, attempt },
      });
      recordVccFailure();
      lastErr = err;
      lastRes = null;

      if (attempt < VCC_MAX_ATTEMPTS) {
        bizEvent(`${label}.retry`, {
          url,
          attempt,
          error: err.message,
          max_attempts: VCC_MAX_ATTEMPTS,
        });
      }
    }
  }

  // All attempts exhausted.
  if (lastErr) throw lastErr;
  // lastRes is a retryable non-ok response — return it so the caller can inspect.
  return /** @type {Response} */ (lastRes);
}

// Audit C-7: simple circuit breaker on the stellar_card → vcc path. If vcc is
// unhealthy (3+ consecutive errors in the last 60s), trip the breaker for
// 30s so the watcher doesn't hammer a known-down vcc and stall every
// payment event. Restarts reset state; this is intentionally in-memory.
//
// Adversarial audit 2026-04-15:
//
//   F1-vcc-client: recordVccSuccess no longer unconditionally clears
//     openedUntil. Pre-fix, a call that was already in flight when the
//     breaker opened (because 3 other concurrent calls tripped it)
//     could complete successfully, call recordVccSuccess, and wipe
//     openedUntil to 0 — reopening the gate for subsequent callers
//     even though VCC was still broken. Now recordVccSuccess leaves
//     openedUntil intact if the breaker is actively in cooldown; only
//     the in-window success case clears the timestamp.
//
//   F2-vcc-client: recordVccFailure now enforces the 60s window that
//     the spec promised. Pre-fix, `failures++` had no time bound —
//     failures accumulated forever until either a success or a
//     threshold trip. A low-traffic caller (e.g. a watcher that hits
//     VCC once per hour) would trip the breaker after N hours with
//     no intervening success, which is the opposite of "rate-bounded
//     failure detection". Now a failure more than VCC_CIRCUIT_WINDOW_MS
//     after the previous one resets the counter to 1 (this one).

const VCC_CIRCUIT_THRESHOLD = 3;
const VCC_CIRCUIT_COOLDOWN_MS = 30_000;
// F2-vcc-client: time window for "N failures in a row" — beyond this,
// a stale failure no longer counts toward the threshold.
const VCC_CIRCUIT_WINDOW_MS = 60_000;

let _vccCircuit = { failures: 0, openedUntil: 0, lastFailureAt: 0 };

function vccCircuitGuard() {
  if (Date.now() < _vccCircuit.openedUntil) {
    throw new Error('vcc circuit open — backing off after recent failures');
  }
}
function recordVccFailure() {
  const now = Date.now();
  // F2-vcc-client: reset counter if the previous failure was too long
  // ago to count as "consecutive" in a 60s window.
  if (now - _vccCircuit.lastFailureAt > VCC_CIRCUIT_WINDOW_MS) {
    _vccCircuit.failures = 1;
  } else {
    _vccCircuit.failures++;
  }
  _vccCircuit.lastFailureAt = now;
  if (_vccCircuit.failures >= VCC_CIRCUIT_THRESHOLD) {
    _vccCircuit.openedUntil = now + VCC_CIRCUIT_COOLDOWN_MS;
    _vccCircuit.failures = 0;
    bizEvent('vcc.circuit_opened', { reopen_at: new Date(_vccCircuit.openedUntil).toISOString() });
  }
}
function recordVccSuccess() {
  // F1-vcc-client: during active cooldown, an in-flight success must
  // NOT reopen the gate. The breaker is tripped for a reason; one
  // lucky pre-trip call completing should not invalidate the trip.
  // Zero `failures` unconditionally (the counter is per-window) but
  // leave `openedUntil` alone until the cooldown expires naturally.
  _vccCircuit.failures = 0;
  if (Date.now() >= _vccCircuit.openedUntil) {
    _vccCircuit.openedUntil = 0;
    _vccCircuit.lastFailureAt = 0;
  }
}

/**
 * Test-only: reset the circuit breaker state.
 */
function _resetVccCircuit() {
  _vccCircuit = { failures: 0, openedUntil: 0, lastFailureAt: 0 };
}

/**
 * Test-only: peek at current breaker state.
 */
function _getVccCircuitState() {
  return { ..._vccCircuit };
}

// ── Token encryption (B-7) ────────────────────────────────────────────────────
// VCC token is encrypted at rest with AES-256-GCM. Stored format:
//   "enc:iv_hex:tag_hex:ciphertext_hex"
// Empty/missing key → plaintext storage (graceful degradation — see
// startup warning above).
//
// Key resolution: CARDS402_SECRET_BOX_KEY is the canonical key (matches
// lib/secret-box.js). VCC_TOKEN_KEY is the legacy name; we accept it as
// a decrypt-only fallback so tokens encrypted under the legacy key
// during an upgrade window can still be opened. New encryption ALWAYS
// uses CARDS402_SECRET_BOX_KEY when set, so the legacy key fades out as
// tokens rotate. Once all tokens have been re-encrypted (or
// re-registered after a decrypt failure) the legacy env var can be
// safely unset.

function parseHexKey(hex) {
  if (!hex || hex.length !== 64) return null;
  return Buffer.from(hex, 'hex');
}

function getEncryptKey() {
  // Encryption: prefer the canonical key. Falls back to legacy only so
  // a host that has *only* the legacy var keeps working (the warning
  // at startup nudges ops to migrate).
  return parseHexKey(process.env.CARDS402_SECRET_BOX_KEY) || parseHexKey(process.env.VCC_TOKEN_KEY);
}

function getDecryptKeys() {
  // Decryption: try every key we know about, in preference order. This
  // is the bridge that lets us flip the encrypt side to the new key
  // while still being able to open tokens written under the old one.
  const keys = [];
  const canonical = parseHexKey(process.env.CARDS402_SECRET_BOX_KEY);
  const legacy = parseHexKey(process.env.VCC_TOKEN_KEY);
  if (canonical) keys.push(canonical);
  if (legacy && (!canonical || !legacy.equals(canonical))) keys.push(legacy);
  return keys;
}

function encryptToken(plaintext) {
  const key = getEncryptKey();
  if (!key) return plaintext; // no key configured — store as-is
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`;
}

function decryptToken(stored) {
  // F3-vcc-client (2026-04-15): defensive typeof check. Pre-fix, if the
  // system_state.value column ever held a non-string (legacy migration,
  // ops manual UPDATE, schema drift), `stored.startsWith` threw
  // TypeError and the token path wedged with a crypto error message
  // flowing into orders.error columns downstream. Fail closed with a
  // labelled error so getVccToken's catch drops the row and falls
  // through to re-registration.
  if (typeof stored !== 'string') {
    throw new Error(`vcc_token_decrypt_failed: non_string_stored type=${typeof stored}`);
  }
  if (!stored.startsWith('enc:')) return stored; // plaintext (pre-encryption or no key)
  const keys = getDecryptKeys();
  if (keys.length === 0) return stored; // can't decrypt without key — let caller handle the error
  const parts = stored.split(':');
  if (parts.length !== 4) throw new Error('stored token has invalid enc: format');
  const [, ivHex, tagHex, ctHex] = parts;
  // Try each key in preference order. AES-GCM authenticated decryption
  // throws on tag mismatch, so a wrong key fails fast with no plaintext
  // exposure. We try the canonical key first; the legacy fallback only
  // matters for tokens written before the migration.
  let lastErr;
  for (const key of keys) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'), {
        authTagLength: 16,
      });
      decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
      return decipher.update(Buffer.from(ctHex, 'hex')) + decipher.final('utf8');
    } catch (err) {
      lastErr = err;
    }
  }
  // Wrap the raw crypto message so it doesn't leak tag/iv internals
  // into the order error column. The ops signal stays intact via
  // bizEvent at the call site (getVccToken) which handles the
  // re-registration fallback.
  throw new Error(`vcc_token_decrypt_failed: ${lastErr?.code || lastErr?.name || 'crypto'}`);
}

// ── Registration ──────────────────────────────────────────────────────────────

// Returns the stored VCC token, registering with VCC if not yet done.
//
// F3 fix: if the stored token fails to decrypt (wrong key after rotation,
// corrupted ciphertext, truncated enc: envelope), drop the row and fall
// through to auto-registration. Without this the instance wedges forever
// with raw crypto error strings surfacing through every order's error
// column on the next getInvoice attempt.
async function getVccToken() {
  const stored = /** @type {{ value: string } | undefined} */ (
    db.prepare(`SELECT value FROM system_state WHERE key = 'vcc_token'`).get()
  )?.value;
  if (stored) {
    try {
      return decryptToken(stored);
    } catch (err) {
      bizEvent('vcc.token_decrypt_failed', { error: err.message });
      db.prepare(`DELETE FROM system_state WHERE key = 'vcc_token'`).run();
      // fall through to re-register
    }
  }

  // F4 fix: registration shares the circuit breaker with invoice/paid/status.
  // If vcc is down, repeated first-call registration attempts would otherwise
  // bypass the breaker and hammer the endpoint on every order event.
  vccCircuitGuard();

  // First time — auto-register. Registration uses fetchVcc for consistency
  // but with a slightly longer initial timeout (registration is rare and
  // the server may need to allocate resources).
  const label = process.env.VCC_INSTANCE_LABEL || `stellar_card-${process.env.NODE_ENV || 'prod'}`;
  let res;
  try {
    res = await fetchVcc(
      `${VCC_API_BASE}/api/register`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label }),
      },
      'vcc.register',
    );
  } catch (err) {
    throw err;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`VCC registration failed: HTTP ${res.status} ${text}`.trim());
  }

  const body = await res.json();
  if (!body || typeof body.token !== 'string' || !body.token) {
    throw new Error('VCC registration response missing token field');
  }
  db.prepare(`INSERT OR REPLACE INTO system_state (key, value) VALUES ('vcc_token', ?)`).run(
    encryptToken(body.token),
  );
  bizEvent('vcc.registered', { label });
  return body.token;
}

// ── Invoice + payment notification ───────────────────────────────────────────

// Asks VCC to create a CTX gift card order. Returns { vccJobId, paymentUrl }
// where paymentUrl is a web+stellar:pay URI that stellar_card must pay directly.
//
// Audit C-1: the caller's `requestId` (from the original POST /v1/orders)
// flows to vcc as `X-Request-ID` so every log line and callback can be
// joined back to the same trace. It's optional — background jobs without a
// request ID pass null and vcc will synthesize its own.
async function getInvoice(orderId, amountUsdc, requestId = null, callbackNonce = null) {
  vccCircuitGuard();
  const token = await getVccToken();

  const callbackBase =
    process.env.CARDS402_BASE_URL || `http://localhost:${process.env.PORT || 4000}`;
  const callbackUrl = `${callbackBase}/vcc-callback`;

  // Audit F2: per-order callback secret. The historical model used a single
  // shared VCC_CALLBACK_SECRET for every job, which meant one leak forged
  // callbacks for every past and future order. We now mint a fresh 32-byte
  // random secret per order, seal it via secret-box (so a DB dump alone
  // doesn't grant forge ability), and ship it to vcc as the per-job
  // callback_secret. The vcc-callback handler reads this column for the
  // matching order before verifying signatures.
  //
  // If a row already has a sealed callback_secret (idempotent retry of
  // getInvoice for the same order), reuse it so vcc doesn't see a fresh
  // secret on the second invoice request.
  const { seal, open } = require('./lib/secret-box');
  /** @type {any} */
  const existingRow = db.prepare(`SELECT callback_secret FROM orders WHERE id = ?`).get(orderId);
  let callbackSecret;
  if (existingRow?.callback_secret) {
    try {
      callbackSecret = open(existingRow.callback_secret);
    } catch (err) {
      console.warn(
        `[vcc-client] failed to open existing callback_secret for ${orderId}: ${err.message}`,
      );
      callbackSecret = crypto.randomBytes(32).toString('hex');
      db.prepare(`UPDATE orders SET callback_secret = ? WHERE id = ?`).run(
        seal(callbackSecret),
        orderId,
      );
    }
  } else {
    callbackSecret = crypto.randomBytes(32).toString('hex');
    db.prepare(`UPDATE orders SET callback_secret = ? WHERE id = ?`).run(
      seal(callbackSecret),
      orderId,
    );
  }

  // Audit C-3: per-job nonce. Generated by stellar_card at invoice time, stored
  // on the order, and sent to vcc. vcc includes it in the HMAC payload so a
  // leaked shared secret alone can't forge a callback for any specific order.
  const nonce = callbackNonce || crypto.randomUUID();

  const headers = {
    'Content-Type': 'application/json',
    'X-VCC-Token': token,
  };
  if (requestId) headers['X-Request-ID'] = requestId;

  let res;
  try {
    res = await fetchVcc(
      `${VCC_API_BASE}/api/jobs/invoice`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          order_id: orderId,
          amount_usdc: amountUsdc,
          callback_url: callbackUrl,
          callback_secret: callbackSecret,
          callback_nonce: nonce,
        }),
      },
      'vcc.invoice',
    );
  } catch (err) {
    throw err;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 401) {
      bizEvent('vcc.token_rotated', {
        reason: 'invoice_401',
        order_id: orderId,
        response_snippet: text.slice(0, 120),
      });
      db.prepare(`DELETE FROM system_state WHERE key = 'vcc_token'`).run();
    }
    // fetchVcc already called recordVccFailure for 5xx/502/503/504.
    throw new Error(`VCC invoice failed: HTTP ${res.status} ${text}`.trim());
  }

  recordVccSuccess();
  const body = await res.json();

  // F1 + F2: validate the invoice response shape before we trust the fields.
  // job_id ends up in orders.vcc_job_id (used to poll/reconcile), and
  // payment_url is the Stellar URI that stellar_card pays next — a malformed
  // or hostile value here would silently redirect funds or corrupt the
  // order row. VCC is trusted in the normal flow, but a compromised/broken
  // VCC deployment or a MITM with token is exactly the failure mode this
  // defence is for. Reject any response that doesn't match the shape we
  // expect, and require payment_url to be a stellar: / web+stellar: URI
  // so an attacker can't swap the scheme to something the wallet layer
  // would redirect to a different destination.
  if (!body || typeof body !== 'object') {
    throw new Error('VCC invoice response was not a JSON object');
  }
  if (typeof body.job_id !== 'string' || body.job_id.length === 0) {
    throw new Error('VCC invoice response missing job_id');
  }
  if (typeof body.payment_url !== 'string' || body.payment_url.length === 0) {
    throw new Error('VCC invoice response missing payment_url');
  }
  if (!/^(web\+)?stellar:/i.test(body.payment_url)) {
    // Don't echo the raw URL into the exception — an attacker-controlled
    // string shouldn't end up verbatim in orders.error.
    throw new Error('VCC invoice response has invalid payment_url scheme');
  }

  bizEvent('vcc.invoice', { order_id: orderId, amount_usdc: amountUsdc, vcc_job_id: body.job_id });

  return { vccJobId: body.job_id, paymentUrl: body.payment_url, callbackNonce: nonce };
}

// Tells VCC that stellar_card has paid CTX. VCC transitions the job to queued and
// begins scraping for the card details.
async function notifyPaid(vccJobId) {
  // F4: share the breaker with getInvoice. A dead VCC must not drain the
  // watcher budget via notifyPaid retries while the breaker is keeping
  // getInvoice calls cheap.
  vccCircuitGuard();
  const token = await getVccToken();

  let res;
  try {
    res = await fetchVcc(
      `${VCC_API_BASE}/api/jobs/${vccJobId}/paid`,
      {
        method: 'POST',
        headers: { 'X-VCC-Token': token },
      },
      'vcc.notify_paid',
    );
  } catch (err) {
    throw err;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 401) {
      bizEvent('vcc.token_rotated', {
        reason: 'notify_paid_401',
        vcc_job_id: vccJobId,
        response_snippet: text.slice(0, 120),
      });
      db.prepare(`DELETE FROM system_state WHERE key = 'vcc_token'`).run();
    }
    // fetchVcc already called recordVccFailure for 5xx.
    throw new Error(`VCC notifyPaid failed: HTTP ${res.status} ${text}`.trim());
  }
  recordVccSuccess();
}

// ── Job status polling ────────────────────────────────────────────────────────

// Polls VCC for current job status — used as a fallback when the callback fails to deliver.
async function getVccJobStatus(vccJobId) {
  // F4: status polling is called from the recovery job on a timer. Without
  // the breaker a dead VCC would burn every polling tick on failed fetches.
  vccCircuitGuard();
  const token = await getVccToken();

  let res;
  try {
    res = await fetchVcc(
      `${VCC_API_BASE}/api/jobs/${vccJobId}`,
      {
        headers: { 'X-VCC-Token': token },
      },
      'vcc.job_status',
    );
  } catch (err) {
    throw err;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 401) {
      bizEvent('vcc.token_rotated', {
        reason: 'job_status_401',
        vcc_job_id: vccJobId,
        response_snippet: text.slice(0, 120),
      });
      db.prepare(`DELETE FROM system_state WHERE key = 'vcc_token'`).run();
    }
    // fetchVcc already called recordVccFailure for 5xx.
    throw new Error(`VCC job status failed: HTTP ${res.status} ${text}`.trim());
  }

  recordVccSuccess();
  return res.json();
}

// ── Card balance sync ─────────────────────────────────────────────────────────

// Fetches authorized balances for a batch of cards from the upstream issuer.
// Returns an array of { card_id, remaining_balance, settled_spend } entries.
// The provider endpoint accepts up to VCC_BALANCE_BATCH_SIZE ids per call;
// callers (jobs.js) are expected to chunk larger sets before invoking this.
async function getCardBalances(cardIds) {
  if (!Array.isArray(cardIds) || cardIds.length === 0) return [];
  vccCircuitGuard();
  const token = await getVccToken();

  let res;
  const balancesStartedAt = Date.now();
  const balancesUrl = `${VCC_API_BASE}/api/cards/balances`;
  try {
    res = await fetch(balancesUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VCC-Token': token,
      },
      body: JSON.stringify({ card_ids: cardIds }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    // Issue #632: no status — the recorder maps that to `error` level so a
    // dead upstream shows up in the breadcrumb trail.
    addHttpBreadcrumb({
      method: 'POST',
      url: balancesUrl,
      startMs: balancesStartedAt,
      extra: { label: 'vcc.balances' },
    });
    // Network-level failure (timeout, DNS, ECONNREFUSED). Count it against
    // the breaker so a black-holed vcc doesn't soak up the sync budget.
    recordVccFailure();
    throw err;
  }

  // Issue #632: the query string is empty and the card ids travel in the
  // body (never forwarded to the recorder), so the crumb carries no PAN or
  // card identifier beyond the endpoint itself.
  addHttpBreadcrumb({
    method: 'POST',
    url: balancesUrl,
    status: res.status,
    startMs: balancesStartedAt,
    extra: { label: 'vcc.balances' },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 401) {
      bizEvent('vcc.token_rotated', {
        reason: 'card_balances_401',
        response_snippet: text.slice(0, 120),
      });
      db.prepare(`DELETE FROM system_state WHERE key = 'vcc_token'`).run();
    }
    if (res.status >= 500) recordVccFailure();
    throw new Error(`VCC card balances failed: HTTP ${res.status} ${text}`.trim());
  }

  recordVccSuccess();
  const body = await res.json();

  // Validate the response shape before trusting any field. A malformed or
  // hostile payload must not corrupt remaining_balance / settled_spend in
  // the database, so we drop entries that don't match the expected shape
  // rather than coercing them.
  const raw = body && Array.isArray(body.balances) ? body.balances : [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.card_id !== 'string' || entry.card_id.length === 0) continue;
    const remaining = Number(entry.remaining_balance);
    const settled = Number(entry.settled_spend);
    if (!Number.isFinite(remaining) || !Number.isFinite(settled)) continue;
    out.push({
      card_id: entry.card_id,
      remaining_balance: remaining,
      settled_spend: settled,
    });
  }
  return out;
}

// ── Card lifecycle (freeze / terminate) ───────────────────────────────────────

// Shared helper for the freeze/terminate endpoints. Both are POSTs with no
// body, share the token + circuit breaker, and only differ by path segment
// and the event name used for observability.
async function _cardLifecycleAction(cardId, action) {
  vccCircuitGuard();
  const token = await getVccToken();

  let res;
  const lifecycleStartedAt = Date.now();
  const lifecycleUrl = `${VCC_API_BASE}/api/cards/${encodeURIComponent(cardId)}/${action}`;
  try {
    res = await fetch(lifecycleUrl, {
      method: 'POST',
      headers: { 'X-VCC-Token': token },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    // Issue #632: no status — the recorder maps that to `error` level.
    addHttpBreadcrumb({
      method: 'POST',
      url: lifecycleUrl,
      startMs: lifecycleStartedAt,
      extra: { label: `vcc.card_${action}` },
    });
    // Network-level failure (timeout, DNS, ECONNREFUSED). Count it against
    // the breaker so a black-holed vcc doesn't soak up the request budget.
    recordVccFailure();
    throw err;
  }

  // Issue #632: card ids are already logged as bizEvent fields (not
  // secrets), and the recorder strips any query string regardless.
  addHttpBreadcrumb({
    method: 'POST',
    url: lifecycleUrl,
    status: res.status,
    startMs: lifecycleStartedAt,
    extra: { label: `vcc.card_${action}` },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 401) {
      bizEvent('vcc.token_rotated', {
        reason: `card_${action}_401`,
        card_id: cardId,
        response_snippet: text.slice(0, 120),
      });
      db.prepare(`DELETE FROM system_state WHERE key = 'vcc_token'`).run();
    }
    if (res.status >= 500) recordVccFailure();
    throw new Error(`VCC card ${action} failed: HTTP ${res.status} ${text}`.trim());
  }

  recordVccSuccess();
  bizEvent(`vcc.card_${action}`, { card_id: cardId });
  // The issuer may return the updated card record; tolerate an empty body.
  return res.json().catch(() => ({}));
}

// Freeze (suspend) a virtual card at the upstream issuer.
async function freezeCard(cardId) {
  return _cardLifecycleAction(cardId, 'freeze');
}

// Terminate (cancel) a virtual card at the upstream issuer.
async function terminateCard(cardId) {
  return _cardLifecycleAction(cardId, 'terminate');
}

// ── Callback verification ─────────────────────────────────────────────────────

// Verify an incoming VCC callback HMAC signature. VCC signs with the
// shared callback_secret. See lib/hmac.js for the wire format.
//
// Returns a rich result object so callers can log/metric the rejection
// reason instead of the old boolean-blind failure.
const { verifyCallback } = require('./lib/hmac');

function verifyVccSignature(
  rawBody,
  signature,
  timestamp,
  orderId,
  nonce,
  secret = null,
  { requireV3 = false } = {},
) {
  // Audit F2: callers (vcc-callback handler) look up the per-order
  // callback_secret first and pass it in here. Falls back to the global
  // VCC_CALLBACK_SECRET only when the per-order secret is unavailable
  // (legacy orders pre-F2, or first-receipt race where the order row
  // hasn't been flushed yet).
  //
  // Audit F1-vcc-callback (2026-04-15): the handler now sets requireV3
  // whenever the order row carries a stored nonce or per-order secret,
  // so a downgrade attack cannot reach v2 validation even if the
  // attacker omits the X-VCC-Nonce header.
  return verifyCallback({
    secret: secret || process.env.VCC_CALLBACK_SECRET,
    signatureHeader: signature,
    timestamp,
    orderId,
    nonce: nonce || undefined,
    rawBody,
    requireV3,
  });
}

module.exports = {
  normalizeBillingAddress: normalizeCardholderAddress,
  getInvoice,
  notifyPaid,
  getVccJobStatus,
  getCardBalances,
  freezeCard,
  terminateCard,
  verifyVccSignature,
  // Test-only exports for the circuit-breaker hardening audit.
  _resetVccCircuit,
  _getVccCircuitState,
  _recordVccFailure: recordVccFailure,
  _recordVccSuccess: recordVccSuccess,
  _vccCircuitGuard: vccCircuitGuard,
  _decryptToken: decryptToken,
  _encryptToken: encryptToken,
  // Test-only exports for the retry/timeout policy (#955).
  _fetchVcc: fetchVcc,
  _isRetryableVccError: isRetryableVccError,
  _sleepWithJitter: sleepWithJitter,
  _VCC_REQUEST_TIMEOUT_MS: VCC_REQUEST_TIMEOUT_MS,
  _VCC_MAX_ATTEMPTS: VCC_MAX_ATTEMPTS,
  _VCC_RETRY_BASE_MS: VCC_RETRY_BASE_MS,
};
