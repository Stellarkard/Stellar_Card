// @ts-check
// Background jobs — run on startup and on a repeating interval.
// Handles order expiry, stuck-order recovery, and unmatched payment refunds.
// Scheduler failures (any sub-job, the funding-check guard, or the alert
// evaluator) are also mirrored to Sentry via reportSchedulerError below —
// see the comment on _reportError for why that hook exists.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const db = require('./db');
const logger = require('./lib/logger');
const { recordAudit } = require('./lib/audit');
const { withOpenedCard } = require('./lib/card-vault');
const {
  fireWebhook,
  getWebhookMaxAttempts,
  getWebhookRetryDelay,
  refundOrQuarantine,
} = require('./fulfillment');
const vccClient = require('./vcc-client');
// Import as a module object so tests can monkey-patch `xlmSender.payCtxOrder`
// at runtime the same way they already do with `vccClient.getVccJobStatus`.
// Destructuring captures a reference at module load time, which defeats any
// post-require patch and makes the reconciler's ambiguous-park branch
// untestable without a full patchCache refactor.
const xlmSender = require('./payments/xlm-sender');
const { recordDecision } = require('./policy');
const sentryConfig = require('./lib/sentry-config');

// Test hooks + scheduler error reporting (Part 4 of the Sentry
// monitoring rollout).
//
// Background jobs run outside any Express request scope, so the
// request/error middleware pair in app.js never sees them and index.js
// only captures process-level uncaught exceptions and unhandled
// rejections. A sub-job that throws inside _runSubJob's isolating
// try/catch therefore stayed invisible in Sentry — ops only had the
// `jobs.subjob_failed` bizEvent. reportSchedulerError closes that gap
// by forwarding the original error object (with its stack) plus a
// `subjob` tag to Sentry on every scheduler failure sink below.
//
// _reportError defaults to a thin delegate over
// sentryConfig.captureException, which is itself a no-op until
// initSentry() succeeds — so this costs one function call per failure
// when Sentry is off and needs no NODE_ENV branching at the call
// sites. Tests inject a recorder via _setErrorReporter (same precedent
// as src/mpp/verify.js::_setRpcServer): initializing the real SDK is a
// process-global, one-way side effect the suite deliberately never
// performs (see test/unit/sentry-config.test.js), so the production
// binding is unobservable in tests without the hook.
/** @type {(err: unknown, ctx: { tags?: Record<string, string>, extra?: Record<string, unknown> }) => unknown} */
let _reportError = (err, ctx) => sentryConfig.captureException(err, ctx);

/**
 * Inject a stub error reporter for tests. Not for production use.
 * @param {(err: unknown, ctx: { tags?: Record<string, string>, extra?: Record<string, unknown> }) => unknown} fn
 */
function _setErrorReporter(fn) {
  _reportError = fn;
}

/** Restore the production Sentry reporter. */
function _resetErrorReporter() {
  _reportError = (err, ctx) => sentryConfig.captureException(err, ctx);
}

/**
 * Forward a scheduler failure to Sentry. Never throws — reporting must
 * never crash the job loop, so callers can invoke this unconditionally
 * next to their existing console.error / bizEvent handling.
 * @param {unknown} err
 * @param {string} subjob
 */
function reportSchedulerError(err, subjob) {
  try {
    _reportError(err, {
      tags: { area: 'scheduler', subjob },
      extra: { message: err instanceof Error ? err.message : String(err) },
    });
  } catch {
    /* observability must never crash the job loop */
  }
}

// Reconciler timings. After RETRY_AFTER_MS we retry a stuck step. After
// FAIL_AFTER_MS **and** vcc confirms the job isn't making progress, we hard-
// fail and let scheduleRefund return funds. Both configurable via env so ops
// can bump the timeout without a redeploy when the scraper is slow.
const STUCK_RETRY_AFTER_MS = parseInt(
  process.env.STUCK_RETRY_AFTER_MS || String(2 * 60 * 1000),
  10,
);
const STUCK_FAIL_AFTER_MS = parseInt(process.env.STUCK_FAIL_AFTER_MS || String(30 * 60 * 1000), 10);
const MAX_FULFILLMENT_ATTEMPTS = parseInt(process.env.MAX_FULFILLMENT_ATTEMPTS || '3', 10);

// Non-terminal vcc job statuses. If vcc still reports one of these, the
// reconciler must NOT hard-fail and refund — vcc is still working on it and
// will fire its HMAC callback when it lands, or we can pick the result up via
// recoverStuckOrders on the next tick.
const VCC_IN_PROGRESS_STATUSES = new Set([
  'invoice_issued',
  'queued',
  'running',
  'delivered', // terminal-success — don't refund, let the callback flow finish
]);

const JOBS_INTERVAL_MS = 5 * 60 * 1000; // every 5 minutes

function log(msg) {
  console.log(`[jobs] ${msg}`);
}

// F1-jobs (2026-04-16): validate env-configurable setInterval delays.
// Pre-fix, `parseInt(process.env.FUNDING_CHECK_INTERVAL_MS || '15000', 10)`
// silently produced NaN on any non-numeric value. Per Node docs,
// setInterval(fn, NaN) clamps the delay to 1ms — meaning a single
// env-var typo like `FUNDING_CHECK_INTERVAL_MS=abc` would fire the
// funding-check callback ~1000 times per second, saturating CPU and
// hammering Horizon. Real DoS from a deploy mistake.
//
// This helper validates the parsed value is a finite integer within
// [minMs, maxMs]; falls back to defaultMs on anything else, with a
// one-shot console.warn so ops sees the bad config.
const _warnedEnvVars = new Set();
/**
 * @param {string} envVarName
 * @param {number} defaultMs
 * @param {number} [minMs]  clamp floor; default 1000 (1s)
 * @param {number} [maxMs]  clamp ceiling; default 24h
 */
function parsePositiveMs(envVarName, defaultMs, minMs = 1000, maxMs = 24 * 60 * 60 * 1000) {
  const raw = process.env[envVarName];
  if (raw === undefined || raw === '') return defaultMs;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < minMs || parsed > maxMs) {
    if (!_warnedEnvVars.has(envVarName)) {
      _warnedEnvVars.add(envVarName);
      console.warn(
        `[jobs] ${envVarName}=${JSON.stringify(raw)} is not a valid integer in ` +
          `[${minMs}, ${maxMs}] ms — falling back to default ${defaultMs}ms.`,
      );
    }
    return defaultMs;
  }
  return parsed;
}

// Test-only: reset the env-warn dedup cache. Not part of the public
// contract.
function _resetParsePositiveMsState() {
  _warnedEnvVars.clear();
}

// Sentinel return from callPayCtxOrderWithAmbiguousPark — signals to the
// caller that the ambiguous-outcome branch ran, the row was parked, and
// the caller MUST NOT proceed to mark xlm_sent_at (which would unpark
// the row on the next tick).
const AMBIGUOUS_PARKED = Symbol('ctx_payment_ambiguous_parked');

// Wrap a payCtxOrder call with the ambiguous-outcome park path. If the
// send throws with stellarStatus in {unknown, applied_failed} AND a
// txHash is attached, this helper:
//
//   1. Persists the hash to orders.ctx_stellar_txid so ops can verify
//      on-chain.
//   2. Marks the order 'failed' with the public 'payment_pending_review'
//      message (see lib/sanitize-error.js — added in the same commit).
//   3. Emits a loud bizEvent so alerting pipelines can page.
//   4. Does NOT call scheduleRefund — an auto-refund would be a double-
//      spend if the original tx actually landed.
//   5. Returns AMBIGUOUS_PARKED so the caller can skip its own post-send
//      DB update (setting xlm_sent_at would unpark the row on the next
//      reconciler tick).
//
// Any other error rethrows unchanged and the caller's existing reconcile
// catch handles it via the attempt-counter + timeout logic.
//
// Mirrors the identical logic in payment-handler.js::handlePayment so
// both the first-pass and the reconciler retry paths cannot
// double-spend treasury.
async function callPayCtxOrderWithAmbiguousPark(paymentUrl, opts, orderId, shortId) {
  try {
    return await xlmSender.payCtxOrder(paymentUrl, opts);
  } catch (err) {
    const status = /** @type {any} */ (err)?.stellarStatus;
    const txHash = /** @type {any} */ (err)?.txHash;
    if ((status === 'unknown' || status === 'applied_failed') && txHash) {
      const { publicMessage } = require('./lib/sanitize-error');

      db.prepare(
        `UPDATE orders
         SET status = 'failed',
             error = ?,
             ctx_stellar_txid = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(publicMessage('ctx_payment_ambiguous'), txHash, new Date().toISOString(), orderId);
      logger.event('ctx.payment_ambiguous', {
        order_id: orderId,
        stellar_status: status,
        tx_hash: txHash,
        via: 'reconcile',
        error: /** @type {Error} */ (err)?.message,
      });
      log(
        `  ${shortId} → ctx payment AMBIGUOUS [${status}] hash=${txHash} — parked, NO auto-refund`,
      );
      return AMBIGUOUS_PARKED;
    }
    throw err;
  }
}

// Expire pending_payment orders where the payment window has closed (2 hours).
// Fires webhooks to notify agents so they don't keep polling.
async function expireStaleOrders() {
  const { enqueueWebhook } = require('./fulfillment');

  // Adversarial audit F1-expire: SELECT-then-UPDATE-then-webhook used
  // to fire expired webhooks for rows from the initial SELECT without
  // confirming each row was actually flipped by the UPDATE. A
  // concurrent vcc-callback flipping pending_payment → delivered
  // between the SELECT and the UPDATE would leave the row in the
  // initial SELECT set (so we'd fire an 'expired' webhook) even
  // though the re-filtered UPDATE correctly skipped it. Agent ends
  // up with two contradictory notifications: "expired" followed by
  // "delivered".
  //
  // Fix: UPDATE first with a unique updated_at marker, then SELECT
  // rows matching status='expired' AND updated_at=@marker. That's
  // the exact set our UPDATE flipped, so the webhook fanout is
  // correct by construction — rows that raced to 'delivered' are
  // no longer in our result.
  const now = new Date().toISOString();
  const cutoff = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

  const result = db
    .prepare(
      `
    UPDATE orders SET status = 'expired', updated_at = ?
    WHERE status = 'pending_payment' AND datetime(created_at) < datetime(?)
  `,
    )
    .run(now, cutoff);

  if (result.changes === 0) return;

  const expired = /** @type {any[]} */ (
    db
      .prepare(
        `
    SELECT o.*, k.webhook_secret, k.default_webhook_url, k.webhook_event_filter
    FROM orders o
    LEFT JOIN api_keys k ON o.api_key_id = k.id
    WHERE o.status = 'expired' AND o.updated_at = ?
  `,
      )
      .all(now)
  );

  log(`expired ${result.changes} stale order(s)`);

  // Notify agents via webhook (fire-and-forget)
  for (const order of expired) {
    const webhookUrl = order.webhook_url || order.default_webhook_url;
    if (webhookUrl) {
      enqueueWebhook(
        webhookUrl,
        {
          order_id: order.id,
          status: 'expired',
          phase: 'expired',
          note: 'Payment window expired. No funds were taken.',
        },
        order.webhook_secret || null,
        order.webhook_event_filter ?? null,
      ).catch(() => {});
    }
  }
}

// ── Stale unconfirmed transaction sweep (#953) ───────────────────────────────
//
// pending_payment orders older than 30 minutes have almost certainly been
// abandoned by the agent (network hiccup, closed browser, stale wallet
// session). Keeping them open inflates the in-flight count, blocks
// idempotency keys, and confuses the reconcile path. This worker marks
// them EXPIRED so resources are released promptly.
//
// The 2-hour expiry in expireStaleOrders() is the final safety net.
// This 30-minute sweep is an earlier, faster release for unambiguously
// stale rows — ones that have never received any payment confirmation.
// We only target orders with NO vcc_job_id (the vcc job is created the
// moment the agent calls GET /v1/pay, so a non-null vcc_job_id means
// the agent at least started the payment path and deserves the full
// 2-hour window for the Stellar tx to confirm).
//
// Runs as a sub-job on the existing 5-minute JOBS_INTERVAL_MS tick so no
// new interval is needed.

const STALE_UNCONFIRMED_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

async function sweepStaleUnconfirmedTransactions() {
  const { emitOrderExpired } = require('./lib/event-bus');
  const { recordAudit } = require('./lib/audit');

  const now = new Date().toISOString();
  const cutoff = new Date(Date.now() - STALE_UNCONFIRMED_WINDOW_MS).toISOString();
  const reason = 'Unconfirmed payment window expired after 30 minutes — no payment received';

  // Atomic UPDATE-then-SELECT pattern (same as expireStaleOrders F1-expire):
  // UPDATE first with a unique marker timestamp, then SELECT on that marker
  // so we only process rows we actually flipped — not rows a concurrent
  // path already moved to a terminal state.
  const result = db
    .prepare(
      `UPDATE orders SET status = 'expired', updated_at = ?
       WHERE status = 'pending_payment'
         AND vcc_job_id IS NULL
         AND datetime(created_at) < datetime(?)`,
    )
    .run(now, cutoff);

  if (result.changes === 0) return;

  const expired = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT o.id, o.api_key_id, k.dashboard_id
         FROM orders o
         LEFT JOIN api_keys k ON o.api_key_id = k.id
         WHERE o.status = 'expired' AND o.updated_at = ?`,
      )
      .all(now)
  );

  log(`sweep: expired ${result.changes} stale unconfirmed order(s) (>30 min, no payment)`);

  for (const order of expired) {
    // Audit trail — permanent record of the system-initiated transition.
    if (order.dashboard_id) {
      recordAudit({
        dashboardId: order.dashboard_id,
        actor: null,
        action: 'order.expired.stale_unconfirmed',
        resourceType: 'order',
        resourceId: order.id,
        details: { reason, cutoff_iso: cutoff },
      });
    }

    // Emit order-expiration event so SSE subscribers and any future
    // webhook fan-out can react without polling.
    emitOrderExpired({
      order_id: order.id,
      api_key_id: order.api_key_id ?? null,
      reason,
      expired_at: now,
    });
  }
}

// Reconcile orders that crashed mid-fulfillment in handlePayment (index.js).
// These are orders in 'ordering' status where one of the steps didn't finish:
//
//   - getInvoice never ran         → vcc_job_id IS NULL
//   - payCtxOrder never ran/failed → vcc_job_id set, xlm_sent_at IS NULL
//   - notifyPaid never ran         → vcc_job_id set, xlm_sent_at set, vcc_notified_at IS NULL
//
// Each attempt is idempotent on the vcc side:
//   - getInvoice: UNIQUE(tenant_id, order_id) returns the existing job
//   - payCtxOrder: guarded by xlm_sent_at so a successful prior send is not retried
//   - notifyPaid: vcc returns {note: "already_queued"} if the job is past invoice_issued
//
// After STUCK_FAIL_AFTER_MS with no progress, or MAX_FULFILLMENT_ATTEMPTS retries,
// the order is marked failed and a refund is queued via scheduleRefund.
async function reconcileOrderingFulfillment() {
  // F2-reconcile: freeze-first short-circuit. Unlike the READ-only
  // recoverStuckOrders path (which just polls VCC status), reconcile
  // retries payCtxOrder — a real outbound treasury money movement.
  // The freeze flag is an emergency stop that also halts scheduleRefund
  // (via the freeze check I added earlier), so leaving reconcile
  // unconditional would let the retry path keep spending treasury
  // balance on every 5-minute tick while the refund path is blocked.
  // Stuck orders stay in 'ordering' until ops unfreezes, which is the
  // correct emergency-stop semantic.
  const { isFrozen } = require('./fulfillment');
  if (isFrozen()) {
    log('reconcileOrderingFulfillment skipped — system frozen');
    return;
  }

  const cutoff = new Date(Date.now() - STUCK_RETRY_AFTER_MS).toISOString();
  // Adversarial audit F1-jobs (2026-04-15): exclude rows where a prior
  // attempt parked an ambiguous CTX payment hash. Those rows are waiting
  // for operator verification — the outbound tx MAY have landed, and
  // re-firing payCtxOrder here would double-spend treasury. The parked
  // rows stay in status='ordering' but never re-enter the retry loop
  // until ops manually clears ctx_stellar_txid.
  const stuck = /** @type {any[]} */ (
    db
      .prepare(
        `
    SELECT * FROM orders
    WHERE status = 'ordering'
      AND (vcc_job_id IS NULL OR xlm_sent_at IS NULL OR vcc_notified_at IS NULL)
      AND ctx_stellar_txid IS NULL
      AND updated_at < ?
  `,
      )
      .all(cutoff)
  );

  if (stuck.length === 0) return;
  log(`reconciling ${stuck.length} ordering-stuck order(s)`);

  const failCutoff = new Date(Date.now() - STUCK_FAIL_AFTER_MS).toISOString();

  for (const order of stuck) {
    const shortId = order.id.slice(0, 8);

    // Hard-fail if we've either timed out or exhausted retry budget — but
    // only if vcc doesn't still have the job in flight. Without this guard
    // we'd race vcc: the scraper could be seconds from delivering a card
    // when we queue a refund, leaving the user with both a card and a
    // refund. Poll vcc's job status first; if it's still in progress or
    // already delivered, postpone the fail.
    const timedOut = order.updated_at < failCutoff;
    const attemptsExhausted = order.fulfillment_attempt >= MAX_FULFILLMENT_ATTEMPTS;
    if (timedOut || attemptsExhausted) {
      const reason = timedOut ? 'fulfillment_stuck_timeout' : 'fulfillment_retries_exhausted';

      if (order.vcc_job_id) {
        let vccStatus = null;
        try {
          const vccJob = await vccClient.getVccJobStatus(order.vcc_job_id);
          vccStatus = vccJob?.status ?? null;
        } catch (err) {
          log(`  ${shortId} → vcc status check failed: ${err.message} — postponing hard-fail`);
          // Treat as in-progress: bump updated_at so we don't hammer vcc on
          // every 5-minute tick when vcc is down, and wait until it's back.
          db.prepare(`UPDATE orders SET updated_at = ? WHERE id = ?`).run(
            new Date().toISOString(),
            order.id,
          );
          continue;
        }
        if (vccStatus && VCC_IN_PROGRESS_STATUSES.has(vccStatus)) {
          log(`  ${shortId} → vcc reports ${vccStatus}; postponing hard-fail (letting vcc finish)`);
          // F1-reconcile: emit the same stuck_delivered bizEvent that
          // recoverStuckOrders emits, so ops see the signal regardless
          // of which reconciler path processed the order first. Without
          // this, a "vcc has delivered but we never got the callback"
          // case could sit silently in reconcile's postpone loop
          // forever, bumping updated_at on every tick, while
          // recoverStuckOrders is being starved out because the
          // updated_at gets bumped before its 10-min cutoff kicks in.
          if (vccStatus === 'delivered') {
            logger.event('order.stuck_delivered', {
              order_id: order.id,
              vcc_job_id: order.vcc_job_id,
              age_minutes: Math.round((Date.now() - Date.parse(order.updated_at)) / 60000),
              via: 'reconcile',
            });
          }
          // Reset the clock so we give vcc another full FAIL_AFTER window
          // to land the card via its normal callback path.
          db.prepare(`UPDATE orders SET updated_at = ? WHERE id = ?`).run(
            new Date().toISOString(),
            order.id,
          );
          continue;
        }
      }

      log(`  ${shortId} → hard-fail (${reason}, attempt ${order.fulfillment_attempt})`);
      // Sanitise before storing — agents read this column.
      const { publicMessage } = require('./lib/sanitize-error');
      // F1-reconcile (2026-04-16): atomic claim on the hard-fail
      // transition. Pre-fix this was an unconditional UPDATE and
      // raced with vcc-callback's delivered claim: if vcc-callback
      // won its own atomic flip to 'delivered' between our SELECT
      // above and this UPDATE, we'd overwrite 'delivered' → 'failed'
      // here and then call scheduleRefund — meaning the agent got
      // both the card AND a refund. Treasury loss from a narrow
      // but reproducible race on every stuck-but-eventually-delivered
      // order. The guard `AND status = 'ordering'` restricts the
      // UPDATE to rows that are still in the pre-delivery state;
      // changes === 0 means the row was concurrently flipped to a
      // terminal state (delivered/failed/etc.) by another path and
      // we must NOT call scheduleRefund on it.
      const claimed = db
        .prepare(
          `UPDATE orders
             SET status = 'failed', error = ?, updated_at = ?
           WHERE id = ? AND status = 'ordering'`,
        )
        .run(publicMessage(reason), new Date().toISOString(), order.id);
      if (claimed.changes === 0) {
        // Another path won the race — most commonly vcc-callback
        // flipping to 'delivered'. Log loudly so ops can correlate
        // the near-miss with the delivery callback.

        log(
          `  ${shortId} → hard-fail aborted: row left 'ordering' concurrently; refund NOT queued`,
        );
        logger.event('reconcile.hard_fail_raced', {
          order_id: order.id,
          vcc_job_id: order.vcc_job_id,
          reason,
        });
        continue;
      }
      // refundOrQuarantine: route the failed order through the
      // ctx_stellar_txid check. If we'd already paid CTX, this becomes
      // a manual-recovery quarantine instead of a double-spend refund.
      refundOrQuarantine(order.id, publicMessage(reason)).catch((err) =>
        log(`  ${shortId} refund schedule failed: ${err.message}`),
      );
      continue;
    }

    // Claim this attempt atomically so two overlapping job ticks don't both retry.
    // #979: also require the updated_at version we read. If payment-handler
    // took the pay lock since our SELECT (it bumps updated_at), it owns the
    // payment and this claim must fail rather than pay CTX a second time.
    const claim = db
      .prepare(
        `
      UPDATE orders
      SET fulfillment_attempt = fulfillment_attempt + 1, updated_at = ?
      WHERE id = ? AND status = 'ordering' AND fulfillment_attempt = ? AND updated_at = ?
    `,
      )
      .run(new Date().toISOString(), order.id, order.fulfillment_attempt, order.updated_at);
    if (claim.changes === 0) {
      log(`  ${shortId} — skipped (claim lost to concurrent retry)`);
      continue;
    }

    try {
      let vccJobId = order.vcc_job_id;
      let paymentUrl = null;

      // Step 1: ensure we have a vcc job. getInvoice is idempotent per order_id.
      if (!vccJobId) {
        log(`  ${shortId} → retry getInvoice`);
        const inv = await vccClient.getInvoice(
          order.id,
          order.amount_usdc,
          order.request_id,
          order.callback_nonce,
        );
        vccJobId = inv.vccJobId;
        paymentUrl = inv.paymentUrl;
        db.prepare(
          `UPDATE orders SET vcc_job_id = ?, callback_nonce = ?, updated_at = ? WHERE id = ?`,
        ).run(vccJobId, inv.callbackNonce, new Date().toISOString(), order.id);
      }

      // Step 2: ensure the XLM payment was sent. If xlm_sent_at is null we
      // retry, fetching the payment URL from vcc if we don't already have it.
      //
      // F9: the retry MUST preserve the original payment asset and sendMax
      // cap. Without it, a USDC-funded order whose initial payCtxOrder call
      // failed after getInvoice would silently re-send as raw treasury XLM
      // (no cap, wrong asset), draining the treasury. The first-pass path
      // in payment-handler.js passes `{ paymentAsset, maxUsdc }`; we rebuild
      // the same opts from the order row here.
      const retryOpts = {
        paymentAsset: order.payment_asset,
        maxUsdc: order.amount_usdc,
      };
      if (!order.xlm_sent_at) {
        if (!paymentUrl) {
          const vccJob = await vccClient.getVccJobStatus(vccJobId);
          paymentUrl = vccJob.payment_url;
          if (!paymentUrl) throw new Error('vcc job has no payment_url to retry');
          // If vcc says the job is already beyond invoice_issued, a previous
          // run must have paid — don't double-send, just mark xlm_sent_at.
          if (vccJob.status && vccJob.status !== 'invoice_issued') {
            log(`  ${shortId} → vcc reports ${vccJob.status}; skipping payCtxOrder`);
            db.prepare(`UPDATE orders SET xlm_sent_at = ?, updated_at = ? WHERE id = ?`).run(
              new Date().toISOString(),
              new Date().toISOString(),
              order.id,
            );
          } else {
            log(`  ${shortId} → retry payCtxOrder (asset=${retryOpts.paymentAsset})`);
            const txHash = await callPayCtxOrderWithAmbiguousPark(
              paymentUrl,
              retryOpts,
              order.id,
              shortId,
            );
            if (txHash === AMBIGUOUS_PARKED) continue;
            db.prepare(
              `UPDATE orders SET xlm_sent_at = ?, ctx_stellar_txid = ?, updated_at = ? WHERE id = ?`,
            ).run(new Date().toISOString(), txHash || null, new Date().toISOString(), order.id);
          }
        } else {
          log(`  ${shortId} → retry payCtxOrder (asset=${retryOpts.paymentAsset})`);
          const txHash = await callPayCtxOrderWithAmbiguousPark(
            paymentUrl,
            retryOpts,
            order.id,
            shortId,
          );
          if (txHash === AMBIGUOUS_PARKED) continue;
          db.prepare(
            `UPDATE orders SET xlm_sent_at = ?, ctx_stellar_txid = ?, updated_at = ? WHERE id = ?`,
          ).run(new Date().toISOString(), txHash || null, new Date().toISOString(), order.id);
        }
      }

      // Step 3: tell vcc we paid. Idempotent on vcc side.
      if (!order.vcc_notified_at) {
        log(`  ${shortId} → retry notifyPaid`);
        await vccClient.notifyPaid(vccJobId);
        db.prepare(`UPDATE orders SET vcc_notified_at = ?, updated_at = ? WHERE id = ?`).run(
          new Date().toISOString(),
          new Date().toISOString(),
          order.id,
        );
      }

      log(`  ${shortId} → reconciled; waiting for vcc callback`);
    } catch (err) {
      log(`  ${shortId} reconcile failed: ${err.message}`);
      // Leave status = 'ordering' and let the next tick retry until we hit the
      // timeout or attempt cap above.
    }
  }
}

// Poll VCC for orders stuck in pending_payment or ordering where the callback
// may have been lost. Applies a 10-minute window — short enough to catch lost
// callbacks without hammering VCC.
//
// F8: vcc strips card_number/cvv/expiry from GET /api/jobs/:id by design, so
// this poll cannot recover the card itself. Its only job is to detect
// terminal failures (so we can schedule a refund) and to surface a
// stuck-delivered state for ops when vcc says "delivered" but our row is
// still 'ordering' — that means the callback was lost permanently and the
// card sits in vcc's encrypted store. Ops manually reconcile via the vcc
// admin, which has key access; stellar_card must NOT attempt to read card data
// from the job status endpoint.
//
// F10: the failure branch now calls scheduleRefund so the poll-recovery path
// matches the callback path — every terminal failure queues a refund, no
// split-brain between "failed-via-callback refunds" and "failed-via-poll
// doesn't".
async function recoverStuckOrders() {
  const stuck = /** @type {any[]} */ (
    db
      .prepare(
        `
    SELECT * FROM orders
    WHERE status IN ('pending_payment', 'ordering')
      AND vcc_job_id IS NOT NULL
      AND datetime(updated_at) < datetime('now', '-10 minutes')
  `,
      )
      .all()
  );

  if (stuck.length === 0) return;
  log(`polling VCC for ${stuck.length} possibly-stuck order(s)`);

  for (const order of stuck) {
    try {
      const vccJob = await vccClient.getVccJobStatus(order.vcc_job_id);
      const now = new Date().toISOString();

      if (vccJob.status === 'delivered') {
        // Callback never arrived but vcc has the card. We intentionally do
        // NOT read card data from the job status endpoint — vcc strips it.
        // Log a stuck-delivered alert so ops can force-replay the callback
        // from vcc admin or manually recover. Nudge updated_at so we don't
        // re-alert on every 5-minute tick.
        log(`  STUCK DELIVERED ${order.id.slice(0, 8)} — vcc has card, callback lost`);

        // `via` tags which reconciler surfaced the signal so ops can
        // tell whether reconcile's postpone branch or recoverStuckOrders
        // saw it first. Both paths now emit with identical shape.
        logger.event('order.stuck_delivered', {
          order_id: order.id,
          vcc_job_id: order.vcc_job_id,
          age_minutes: Math.round((Date.now() - Date.parse(order.updated_at)) / 60000),
          via: 'recover',
        });
        db.prepare(`UPDATE orders SET updated_at = ? WHERE id = ?`).run(now, order.id);
      } else if (vccJob.status === 'failed') {
        const { publicMessage } = require('./lib/sanitize-error');
        // Quarantine vs refund decision: if the CTX-side payment leg
        // ran (ctx_stellar_txid populated), the gift card exists on
        // CTX, so a refund here would orphan it. Use a distinct
        // sanitised message and target status. Same logic as
        // vcc-callback's failed branch.
        const ctxAlreadyPaid = Boolean(order.ctx_stellar_txid);
        const reasonKey = ctxAlreadyPaid ? 'ctx_paid_no_card' : vccJob.error || 'vcc_failed';
        const targetStatus = ctxAlreadyPaid ? 'pending_manual_recovery' : 'failed';
        // F1-recover (2026-04-16): atomic claim on the transition.
        // Same race rationale as F1-reconcile — the original
        // unconditional UPDATE would overwrite a concurrent
        // 'delivered' flip from vcc-callback. Guard restricts to
        // the pre-terminal states the reconciler owns.
        const claimed = db
          .prepare(
            `UPDATE orders
               SET status = ?, error = ?, updated_at = ?
             WHERE id = ? AND status IN ('pending_payment', 'ordering')`,
          )
          .run(targetStatus, publicMessage(reasonKey), now, order.id);
        if (claimed.changes === 0) {
          log(
            `  ${order.id.slice(0, 8)} → recover hard-fail aborted: row concurrently terminal; refund NOT queued`,
          );
          logger.event('recover.hard_fail_raced', {
            order_id: order.id,
            vcc_job_id: order.vcc_job_id,
          });
          continue;
        }
        // F10 + 2026-04-29: match the callback path — refundOrQuarantine
        // routes to scheduleRefund or quarantineForManualRecovery based
        // on ctx_stellar_txid. Idempotent vs the UPDATE above.
        refundOrQuarantine(order.id, publicMessage(reasonKey)).catch((err) =>
          log(`  ${order.id.slice(0, 8)} refund schedule failed: ${err.message}`),
        );
        log(`  recovered ${order.id.slice(0, 8)} → ${targetStatus} via VCC poll`);
      }
      // If still in-progress (awaiting_payment, queued, running) — leave it alone
    } catch (err) {
      log(`  VCC poll failed for ${order.id.slice(0, 8)}: ${err.message}`);
    }
  }
}

// ── Refund/quarantine reconciliation ─────────────────────────────────────────
//
// Belt-and-braces audit: walk the rows that should never have happened and
// alert ops if they have. Two queries:
//
//   A) status='refunded' AND ctx_stellar_txid IS NOT NULL
//      Pre-2026-04-29: this was the bug — auto-refund fired even after CTX
//      was paid, orphaning the gift card. Post-fix, this row should never
//      exist for orders created after the fix lands. Existing rows from
//      before the fix are flagged so ops can recover them manually.
//
//   B) status='pending_manual_recovery' AND age > QUARANTINE_ALERT_AFTER_MS
//      A quarantined order that has sat for too long without operator
//      action. Surfaces the case where the quarantine alert was missed
//      (e.g. Discord outage during the original notify, or ops backlog).
//
// Cheap, bounded, non-mutating. Runs once per job tick (5 min). Both use
// indexed columns so the scan is O(matches) not O(table).
const QUARANTINE_ALERT_AFTER_MS = parseInt(
  process.env.QUARANTINE_ALERT_AFTER_MS || String(60 * 60 * 1000), // 1 hour default
  10,
);

async function reconcileRefundQuarantine() {
  // (A) refunded but CTX was paid — pre-fix orphans, must never recur.
  const orphans = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT id, amount_usdc, payment_asset, ctx_stellar_txid, refund_stellar_txid, updated_at
         FROM orders
         WHERE status = 'refunded' AND ctx_stellar_txid IS NOT NULL`,
      )
      .all()
  );
  for (const row of orphans) {
    logger.event('reconcile.orphaned_gift_card', {
      order_id: row.id,
      amount_usdc: row.amount_usdc,
      payment_asset: row.payment_asset,
      ctx_stellar_txid: row.ctx_stellar_txid,
      refund_stellar_txid: row.refund_stellar_txid,
    });
  }
  if (orphans.length > 0) {
    log(
      `reconcile: ${orphans.length} orphaned gift card(s) detected (refunded with ctx_stellar_txid populated)`,
    );
  }

  // (B) quarantined orders sitting longer than the alert window.
  const cutoff = new Date(Date.now() - QUARANTINE_ALERT_AFTER_MS).toISOString();
  const stuckQuarantine = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT id, amount_usdc, ctx_stellar_txid, vcc_job_id, updated_at
         FROM orders
         WHERE status = 'pending_manual_recovery' AND updated_at < ?`,
      )
      .all(cutoff)
  );
  for (const row of stuckQuarantine) {
    logger.event('reconcile.quarantine_stuck', {
      order_id: row.id,
      amount_usdc: row.amount_usdc,
      ctx_stellar_txid: row.ctx_stellar_txid,
      vcc_job_id: row.vcc_job_id,
      age_minutes: Math.round((Date.now() - Date.parse(row.updated_at)) / 60000),
    });
  }
  if (stuckQuarantine.length > 0) {
    log(`reconcile: ${stuckQuarantine.length} quarantined order(s) waiting on operator action`);
  }
}

// Retry pending webhook deliveries with exponential backoff.
// Picks up rows where next_attempt <= now, attempts <= WEBHOOK_MAX_ATTEMPTS
// (env-tunable, default 3), delivered = 0.
async function retryWebhooks() {
  const now = new Date().toISOString();
  const rows = /** @type {any[]} */ (
    db
      .prepare(
        `
    SELECT * FROM webhook_queue
    WHERE delivered = 0
      AND attempts <= ?
      AND next_attempt <= ?
  `,
      )
      .all(getWebhookMaxAttempts(), now)
  );

  if (rows.length === 0) return;
  log(`retrying ${rows.length} webhook(s)`);

  // Fan out — don't block the job cycle on slow webhook endpoints
  await Promise.allSettled(
    rows.map(async (row) => {
      try {
        // The queued payload is stored card-redacted (fulfillment.js::
        // enqueueWebhook). Before refiring, re-hydrate PAN / CVV / expiry
        // by unsealing the canonical card data from the orders table.
        // If the order is gone or the card columns are empty, ship the
        // redacted payload as-is — the agent will at least know what
        // happened even without the card fields.
        const payload = JSON.parse(row.payload);
        if (
          payload &&
          typeof payload === 'object' &&
          payload.status === 'delivered' &&
          payload.order_id &&
          payload.card &&
          payload.card.number === null
        ) {
          const orderRow = /** @type {any} */ (
            db
              .prepare(
                `SELECT card_number, card_cvv, card_expiry, card_brand FROM orders WHERE id = ?`,
              )
              .get(payload.order_id)
          );
          if (orderRow && orderRow.card_number) {
            // F1-retry-webhooks: catch vault-decrypt failures separately
            // from delivery failures. Before this, an openCard() throw
            // (GCM tag mismatch, key rotation, corrupted ciphertext)
            // propagated out of this block, landed in the generic
            // delivery catch, and burned 3 retry attempts over ~35
            // minutes before marking the row "webhook failed" with a
            // cryptic "card-vault: failed to open card_number" as the
            // last_error. The on-call engineer would then debug the
            // customer's endpoint when the real problem was in our
            // vault. Now we mark the row permanently failed on the
            // first open() throw, emit a distinct bizEvent so ops can
            // alert on vault-specific failures, and do NOT attempt to
            // fire the webhook with half-baked data (shipping
            // {status:'delivered', card:null} to the customer would be
            // worse than no delivery — they'd have no idea whether to
            // retry or accept).
            const { openCard } = require('./lib/card-vault');
            try {
              payload.card = openCard(orderRow);
            } catch (vaultErr) {
              const vaultMsg = vaultErr instanceof Error ? vaultErr.message : String(vaultErr);
              log(`  webhook ${row.id.slice(0, 8)} abandoned: vault open failed — ${vaultMsg}`);
              logger.event('webhook.vault_open_failed', {
                id: row.id,
                order_id: payload.order_id,
                url: row.url,
                attempts: row.attempts,
                error: vaultMsg,
              });
              db.prepare(
                `UPDATE webhook_queue
                 SET attempts = ?, last_error = ?, next_attempt = ?
                 WHERE id = ?`,
              ).run(getWebhookMaxAttempts() + 1, `vault_open_failed: ${vaultMsg}`, now, row.id);
              return; // Skip the fire, skip the delivery catch path.
            }
          }
        }
        await fireWebhook(row.url, payload, row.secret, null);
        db.prepare(`UPDATE webhook_queue SET delivered = 1 WHERE id = ?`).run(row.id);
        log(`  webhook ${row.id.slice(0, 8)} delivered`);
      } catch (err) {
        const nextAttempts = row.attempts + 1;
        // Go through getWebhookRetryDelay rather than indexing the array
        // directly: the helper is the unit-tested backoff, and it is the only
        // one that guarantees a finite delay. `new Date(Date.now() + NaN)
        // .toISOString()` throws, and that throw is inside this catch — so the
        // UPDATE below would never run and the row would retry forever.
        //
        // The abandon ceiling comes from getWebhookMaxAttempts() (the same
        // env-tunable config the delays read), so the ladder length and its
        // delays can never disagree.
        //
        // The previous comment here claimed "attempts=1→5m, attempts=2→30m",
        // which has not matched WEBHOOK_RETRY_DELAYS_MS ([30s, 60s, 120s])
        // for some time. Actual default schedule: attempts=1→60s, 2→120s,
        // then abandoned.
        const delayMs =
          nextAttempts > getWebhookMaxAttempts() ? null : getWebhookRetryDelay(row.attempts);
        if (delayMs === null) {
          db.prepare(
            `
          UPDATE webhook_queue SET attempts = ?, last_error = ?, next_attempt = ? WHERE id = ?
        `,
          ).run(nextAttempts, err.message, now, row.id);
          log(`  webhook ${row.id.slice(0, 8)} failed permanently: ${err.message}`);
          // Surface abandoned deliveries via bizEvent + /status metric.
          // Before this, a permanently failed webhook was visible only by
          // querying webhook_queue directly — which is how we found the
          // outbound-TLS bug the hard way. Now ops see the count on the
          // public status endpoint and can alert on it.

          logger.event('webhook.failed_permanently', {
            id: row.id,
            url: row.url,
            attempts: nextAttempts,
            last_error: err.message,
          });
        } else {
          const nextAttempt = new Date(Date.now() + delayMs).toISOString();
          db.prepare(
            `
          UPDATE webhook_queue SET attempts = ?, last_error = ?, next_attempt = ? WHERE id = ?
        `,
          ).run(nextAttempts, err.message, nextAttempt, row.id);
          log(`  webhook ${row.id.slice(0, 8)} retry scheduled for ${nextAttempt}`);
        }
      }
    }),
  );
}

// Expire pending approval requests that have passed their 2-hour window.
// Transitions those orders to 'rejected' so agents get a clear terminal status.
function expireApprovalRequests() {
  const expired = /** @type {any[]} */ (
    db
      .prepare(
        `
    SELECT * FROM approval_requests
    WHERE status = 'pending'
      AND datetime(expires_at) < datetime('now')
  `,
      )
      .all()
  );

  if (expired.length === 0) return;
  log(`expiring ${expired.length} approval request(s)`);

  const now = new Date().toISOString();
  for (const approval of expired) {
    // Atomic compare-and-swap: only flip 'pending' → 'expired'. If an
    // operator raced us to 'approved' or 'rejected' between our SELECT
    // above and this UPDATE, leave their decision alone and skip the
    // order-state flip below.
    const approvalChanged = db
      .prepare(
        `UPDATE approval_requests
         SET status = 'expired', decided_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(now, approval.id);
    if (approvalChanged.changes === 0) {
      log(`  approval ${approval.id.slice(0, 8)} decided by operator in-flight — skipping expiry`);
      continue;
    }
    db.prepare(
      `UPDATE orders
       SET status = 'rejected', error = ?, updated_at = ?
       WHERE id = ? AND status = 'awaiting_approval'`,
    ).run(
      'Approval request expired — owner did not respond within 2 hours',
      now,
      approval.order_id,
    );
    recordDecision(
      approval.api_key_id,
      approval.order_id,
      approval.amount_usdc,
      'blocked',
      'approval_expired',
      'Approval request expired after 2 hours without a decision',
    );
    log(
      `  expired approval ${approval.id.slice(0, 8)} → order ${approval.order_id.slice(0, 8)} rejected`,
    );
  }
}

// PCI retention: card data is removed 90 days after the card's expiry month.
// card_expiry is sealed, so inspect it through withOpenedCard; that helper
// zeroizes the decrypted buffers immediately after the date check.
const CARD_DATA_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

function isPastCardRetention(expiryBuffer, nowMs) {
  if (!expiryBuffer) return false;
  const match = expiryBuffer
    .toString('utf8')
    .trim()
    .match(/^(0[1-9]|1[0-2])\/(\d{2}|\d{4})$/);
  if (!match) return false;

  const month = Number(match[1]);
  const year = match[2].length === 2 ? 2000 + Number(match[2]) : Number(match[2]);
  const expiresAt = Date.UTC(year, month, 0, 23, 59, 59, 999);
  return nowMs > expiresAt + CARD_DATA_RETENTION_MS;
}

async function purgeOldCards(now = new Date()) {
  const rows = db
    .prepare(
      `SELECT id, card_number, card_cvv, card_expiry
       FROM orders
       WHERE card_number IS NOT NULL OR card_cvv IS NOT NULL OR card_expiry IS NOT NULL`,
    )
    .all();
  const nowMs = now.getTime();
  const expiredRows = [];

  for (const row of rows) {
    const shouldPurge = await withOpenedCard(row, ({ expiry }) =>
      isPastCardRetention(expiry, nowMs),
    );
    if (shouldPurge) expiredRows.push(row);
  }

  const updateCard = db.prepare(
    `UPDATE orders
     SET card_number = NULL, card_cvv = NULL, card_expiry = NULL
     WHERE id = ? AND card_number IS ? AND card_cvv IS ? AND card_expiry IS ?`,
  );
  const countAudit = db.prepare(
    `SELECT COUNT(*) AS n FROM audit_log
     WHERE action = 'compliance.card_data_purged' AND resource_id = ?`,
  );
  const purgeAndAudit = db.transaction(() => {
    let purged = 0;
    for (const row of expiredRows) {
      const result = updateCard.run(row.id, row.card_number, row.card_cvv, row.card_expiry);
      if (result.changes === 0) continue;

      const before = countAudit.get(row.id).n;
      recordAudit({
        dashboardId: 'system',
        actor: { email: 'card-retention-job', role: 'system' },
        action: 'compliance.card_data_purged',
        resourceType: 'order',
        resourceId: row.id,
        details: {
          retention_days: 90,
          fields: ['card_number', 'card_cvv', 'card_expiry'],
        },
      });
      if (countAudit.get(row.id).n !== before + 1) {
        throw new Error(`card purge audit entry was not persisted for order ${row.id}`);
      }
      purged += 1;
    }
    return purged;
  });

  const purged = purgeAndAudit();
  if (purged > 0) log(`purged expired card data on ${purged} order(s)`);
  return purged;
}

// Clean up expired idempotency keys older than 24 hours
function pruneIdempotencyKeys() {
  const result = db
    .prepare(
      `
    DELETE FROM idempotency_keys
    WHERE datetime(created_at) < datetime('now', '-24 hours')
  `,
    )
    .run();
  if (result.changes > 0) log(`pruned ${result.changes} expired idempotency key(s)`);
}

// Delete sessions rows whose expires_at has passed. Without this the
// sessions table grows unboundedly — every login adds a row and
// nothing ever deletes one unless the user logs out explicitly. Prod
// was already carrying 3 expired rows out of 10; at pilot cadence
// that's fine, but at steady state the table grows at roughly
// (users × logins_per_day) per day.
function pruneExpiredSessions() {
  const result = db
    .prepare(`DELETE FROM sessions WHERE datetime(expires_at) < datetime('now')`)
    .run();
  if (result.changes > 0) log(`pruned ${result.changes} expired session(s)`);
}

// Delete auth_codes rows older than their 15-minute TTL. Keeping used
// or expired OTP rows indefinitely is pure DB bloat — the row carries
// no value once it's been used or expired and all brute-force
// protection uses the short active window.
function pruneExpiredAuthCodes() {
  const result = db
    .prepare(
      `DELETE FROM auth_codes
       WHERE datetime(expires_at) < datetime('now', '-1 hours')`,
    )
    .run();
  if (result.changes > 0) log(`pruned ${result.changes} expired auth code(s)`);
}

// Delete agent_claims rows that are either (a) already used and
// older than 24h, or (b) expired unused for more than 24h. The
// sealed_payload column is already wiped at redemption time so
// there's no secret leak from keeping the row around, but the row
// itself is still garbage.
function pruneExpiredAgentClaims() {
  const result = db
    .prepare(
      `DELETE FROM agent_claims
       WHERE (used_at IS NOT NULL AND datetime(used_at) < datetime('now', '-24 hours'))
          OR (used_at IS NULL AND datetime(expires_at) < datetime('now', '-24 hours'))`,
    )
    .run();
  if (result.changes > 0) log(`pruned ${result.changes} stale agent claim(s)`);
}

// Prune expired, unredeemed MPP payment challenges older than 24 hours and
// associated unredeemed authorization nonces (#608). Runs periodically on an
// hourly schedule and on the main reconciler tick.
function pruneExpiredMppChallenges(options) {
  const { pruneExpiredChallenges } = require('./mpp/challenge');
  const result = pruneExpiredChallenges(options);
  if (result.deleted > 0 || result.noncesPruned > 0) {
    log(
      `pruned ${result.deleted} expired MPP challenge(s) and ${result.noncesPruned} auth nonce(s)`,
    );
    logger.event('mpp.challenges_purged', {
      count: result.deleted,
      nonces_pruned: result.noncesPruned,
      via: 'scheduler',
    });
  }
  return result;
}

// Delete webhook_deliveries rows older than WEBHOOK_LOG_RETENTION_DAYS
// (default 30). The table is a debugging / replay surface for
// operators — the recent window is useful, the historical tail is
// noise. Cards are already redacted from request_body by fulfillment.js
// before persistence so there's no data-minimisation concern beyond
// the standard "small tables are faster to query" argument.
function pruneWebhookDeliveries() {
  const days = parseRetentionDays('WEBHOOK_LOG_RETENTION_DAYS', 30);
  const result = db
    .prepare(`DELETE FROM webhook_deliveries WHERE datetime(created_at) < datetime('now', ?)`)
    .run(`-${days} days`);
  if (result.changes > 0) log(`pruned ${result.changes} webhook delivery log row(s)`);
}

// Delete policy_decisions older than POLICY_DECISIONS_RETENTION_DAYS
// (default 90). Policy decisions are audit info for "why was this
// order blocked" — a 90-day window is plenty for operator follow-up
// questions, and the audit_log has its own history.
function prunePolicyDecisions() {
  const days = parseRetentionDays('POLICY_DECISIONS_RETENTION_DAYS', 90);
  const result = db
    .prepare(`DELETE FROM policy_decisions WHERE datetime(created_at) < datetime('now', ?)`)
    .run(`-${days} days`);
  if (result.changes > 0) log(`pruned ${result.changes} policy decision(s)`);
}

// Parse a retention-days env var. Rejects:
//   - non-numeric input (parseInt → NaN)
//   - zero or negative values (would either wipe everything on every
//     tick via `-0 days` / `--5 days` or silently disable the prune
//     via datetime() parse failure)
//   - values over MAX_RETENTION_DAYS (defense against an env typo
//     producing an astronomical value that flips the WHERE clause)
// Invalid input logs a one-time warning and falls back to `defaultDays`.
// This guards configurable retention jobs against destructive or disabled
// pruning when an environment value is malformed.
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 3650; // 10 years
const _warnedRetentionKeys = new Set();
function parseRetentionDays(envVarName, defaultDays) {
  const raw = process.env[envVarName];
  if (raw === undefined || raw === null || raw === '') return defaultDays;
  const parsed = parseInt(raw, 10);
  if (
    !Number.isFinite(parsed) ||
    parsed < MIN_RETENTION_DAYS ||
    parsed > MAX_RETENTION_DAYS ||
    String(parsed) !== raw.trim() // catches "3.14", "5abc", " 5", etc.
  ) {
    if (!_warnedRetentionKeys.has(envVarName)) {
      console.warn(
        `[jobs] ${envVarName}=${JSON.stringify(raw)} is not a valid retention ` +
          `day count (expected integer ${MIN_RETENTION_DAYS}-${MAX_RETENTION_DAYS}). ` +
          `Falling back to default ${defaultDays} days.`,
      );
      _warnedRetentionKeys.add(envVarName);
    }
    return defaultDays;
  }
  return parsed;
}

// Poll Horizon for every agent wallet sitting in 'awaiting_funding'.
// As soon as a wallet has enough XLM to pay the base reserve + any
// balance, transition the api_keys row to 'funded' and emit an
// agent_state event. Keeps the main dashboard pill in sync with
// on-chain reality without requiring the agent's CLI to keep
// reporting — the CLI disconnects after onboarding, so this is the
// only way the dashboard finds out funds landed.
// F1-funding (2026-04-16): read the USDC issuer from env.js's
// canonical STELLAR_USDC_ISSUER variable instead of hardcoding the
// mainnet issuer. Pre-fix, this function used the mainnet Circle
// issuer directly — so on a testnet deploy (STELLAR_NETWORK=testnet),
// the balance check never matched any entry in the `balances` array
// and agents who funded with USDC only (no XLM) got stuck in
// `awaiting_funding` forever. xlm-sender.js already reads from the
// same env var for signing; this function now matches that contract.
// The default value is still the mainnet Circle issuer so any
// deployment with the env var unset is unchanged.
const MAINNET_USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

// F2-funding (2026-04-16): track whether we've already emitted a
// horizon-down alert this process lifetime so a persistent outage
// doesn't spam the bizEvent stream with one signal per awaiting
// wallet per 15-second tick. Cleared automatically on the next
// successful fetch — see recordHorizonResult below.
let _horizonOutageAlerted = false;

// Horizon base URL picked by STELLAR_NETWORK. Testnet deployments
// point at horizon-testnet.stellar.org; mainnet at horizon.stellar.org.
// Pre-fix the mainnet URL was hardcoded too, which broke every testnet
// deploy at the same point the USDC issuer bug did.
function horizonBase() {
  return process.env.STELLAR_NETWORK === 'testnet'
    ? 'https://horizon-testnet.stellar.org'
    : 'https://horizon.stellar.org';
}

async function checkAgentFundingStatus() {
  const usdcIssuer = process.env.STELLAR_USDC_ISSUER || MAINNET_USDC_ISSUER;
  const awaiting = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT id, wallet_public_key
         FROM api_keys
         WHERE agent_state = 'awaiting_funding'
           AND wallet_public_key IS NOT NULL`,
      )
      .all()
  );
  if (awaiting.length === 0) return;

  const { emit: emitBusEvent } = require('./lib/event-bus');
  const base = horizonBase();
  for (const row of awaiting) {
    // Issue #632: captured before the attempt so both the success path and
    // the catch below can record a `stellar.horizon` breadcrumb with an
    // accurate duration.
    const horizonStartedAt = Date.now();
    const horizonUrl = `${base}/accounts/${row.wallet_public_key}`;
    try {
      // 5-second per-wallet timeout. Without this, a single slow /
      // dead Horizon response blocks the entire awaiting_funding
      // loop until Node's default socket-level timeout (which is
      // effectively never). A 5s cap means a Horizon incident can
      // only stretch one funding refresh tick by (num_awaiting × 5s)
      // worst case, and the guarded wrapper above won't stack
      // executions if the tick runs long.
      const res = await fetch(horizonUrl, {
        signal: AbortSignal.timeout(5000),
      });

      // Issue #632: one crumb per wallet check. Only the first 8 characters
      // of the account id are recorded — the same preview the funding
      // alerts use — so the trail stays useful for triage without carrying
      // a full account key into Sentry.
      sentryConfig.addHttpBreadcrumb({
        method: 'GET',
        url: `${base}/accounts/${(row.wallet_public_key || '').slice(0, 8)}`,
        status: res.status,
        startMs: horizonStartedAt,
      });
      if (!res.ok) {
        // F2-funding: differentiate 404 (expected "wallet unactivated")
        // from server-side failures (429/500/503). Pre-fix, every
        // non-2xx was silently `continue`d with zero ops signal — a
        // Horizon outage made funding detection silently break for
        // every awaiting agent with no alerting pipeline visibility.
        if (res.status === 404) {
          // Quiet path: unactivated wallet, retry next tick.
          continue;
        }
        // Noisy path: alert once per outage window so ops sees a
        // Horizon problem without spam on every awaiting row.
        if (!_horizonOutageAlerted) {
          _horizonOutageAlerted = true;
          logger.event('funding.horizon_error', {
            status: res.status,
            wallet_preview: row.wallet_public_key?.slice(0, 8) ?? null,
            awaiting_count: awaiting.length,
          });
          console.error(
            `[jobs] funding check: Horizon returned HTTP ${res.status} ` +
              `(first seen this outage; subsequent errors suppressed until recovery)`,
          );
        }
        continue;
      }
      // Success resets the outage flag so a future outage re-alerts.
      if (_horizonOutageAlerted) {
        _horizonOutageAlerted = false;
        logger.event('funding.horizon_recovered', {});
      }
      const data = /** @type {any} */ (await res.json());
      const balances = Array.isArray(data.balances) ? data.balances : [];
      const xlmStr = balances.find((b) => b.asset_type === 'native')?.balance ?? '0';
      const usdcStr =
        balances.find(
          (b) =>
            b.asset_type === 'credit_alphanum4' &&
            b.asset_code === 'USDC' &&
            b.asset_issuer === usdcIssuer,
        )?.balance ?? '0';
      const xlm = parseFloat(xlmStr);
      const usdc = parseFloat(usdcStr);
      // Funded = at least 1 XLM past the Stellar base reserve, OR any
      // spendable USDC. Both cases mean the wallet can actually
      // attempt a purchase. NaN from a malformed balance string is
      // fail-safe here because `NaN >= 2` and `NaN > 0` are both
      // false — a corrupt Horizon response leaves the wallet as
      // awaiting, not mis-flipped to funded.
      const funded = xlm >= 2 || usdc > 0;
      if (!funded) continue;

      db.prepare(
        `UPDATE api_keys
         SET agent_state = 'funded',
             agent_state_at = @at,
             agent_state_detail = @detail
         WHERE id = @id`,
      ).run({
        id: row.id,
        at: new Date().toISOString(),
        detail: `xlm=${xlm.toFixed(4)} usdc=${usdc.toFixed(2)}`,
      });
      emitBusEvent('agent_state', {
        api_key_id: row.id,
        state: 'funded',
        wallet_public_key: row.wallet_public_key,
        detail: `xlm=${xlm.toFixed(4)} usdc=${usdc.toFixed(2)}`,
      });
    } catch (err) {
      // Transient Horizon failure (network, timeout, JSON parse) —
      // retry next tick. These also participate in the outage alert
      // dedup so a persistent DNS failure doesn't spam.
      //
      // Issue #632: recorded with no status code, which the recorder maps
      // to `error` level, so a request that never completed is visible in
      // the breadcrumb trail rather than only in the alert log.
      sentryConfig.addHttpBreadcrumb({
        method: 'GET',
        url: `${base}/accounts/${(row.wallet_public_key || '').slice(0, 8)}`,
        startMs: horizonStartedAt,
      });
      if (!_horizonOutageAlerted) {
        _horizonOutageAlerted = true;
        logger.event('funding.horizon_error', {
          status: 'exception',
          error: err instanceof Error ? err.message : String(err),
          awaiting_count: awaiting.length,
        });
      }
      console.error(
        `[jobs] funding check failed for ${row.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

// Test-only: reset the Horizon outage alert dedup state.
function _resetFundingHorizonOutageState() {
  _horizonOutageAlerted = false;
}

// Mutex guard for runJobs. setInterval does NOT await async callbacks,
// so if runJobs exceeds JOBS_INTERVAL_MS (e.g. because retryWebhooks is
// waiting on a slow webhook target or reconcileOrderingFulfillment is
// polling a degraded VCC) the next interval tick will fire a second
// concurrent runJobs execution. That races every SELECT+UPDATE inside
// the job and has doubled webhook notifications + doubled refunds in
// manual testing. Simple in-memory boolean guard closes the window.
let jobsRunning = false;

// F2-jobs (2026-04-16): run a single sub-job inside an isolating
// try/catch + bizEvent + console.error. Pre-fix, runJobs wrapped the
// entire chain of 12 sub-jobs in one try/catch — so the FIRST job to
// throw (corrupt row, DB lock, transient VCC error) exited the
// function and silently skipped every subsequent job in the chain.
// One broken row in expireStaleOrders could wedge webhook retries,
// pruning, card expiry, etc. for the entire process lifetime. Now
// every sub-job runs under its own guard and an emitted
// `jobs.subjob_failed` bizEvent so ops alerting pipelines see the
// pattern before it becomes a midnight outage.
async function _runSubJob(name, fn) {
  try {
    await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[jobs] ${name} failed: ${msg}`);
    try {
      logger.event('jobs.subjob_failed', {
        subjob: name,
        error: msg,
      });
      // Part 4: mirror the failure into Sentry with the sub-job name
      // as a tag so per-job breakage is visible, groupable, and
      // alertable there — not just in the bizEvent stream.
      reportSchedulerError(err, name);
    } catch {
      /* observability must never crash the job loop */
    }
  }
}

async function runJobs() {
  if (jobsRunning) {
    log('previous tick still in flight — skipping');
    return;
  }
  jobsRunning = true;
  try {
    // F2-jobs: each sub-job runs independently so one failure can't
    // block the rest of the chain. Intentionally sequential (not
    // parallel) because several of these hold brief write locks and
    // we don't want them racing each other for BEGIN IMMEDIATE.
    await _runSubJob('expireStaleOrders', expireStaleOrders);
    await _runSubJob('sweepStaleUnconfirmedTransactions', sweepStaleUnconfirmedTransactions);
    await _runSubJob('expireApprovalRequests', async () => expireApprovalRequests());
    await _runSubJob('reconcileOrderingFulfillment', reconcileOrderingFulfillment);
    await _runSubJob('recoverStuckOrders', recoverStuckOrders);
    await _runSubJob('reconcileRefundQuarantine', reconcileRefundQuarantine);
    await _runSubJob('retryWebhooks', retryWebhooks);
    await _runSubJob('pruneIdempotencyKeys', async () => pruneIdempotencyKeys());
    await _runSubJob('pruneExpiredSessions', async () => pruneExpiredSessions());
    await _runSubJob('pruneExpiredAuthCodes', async () => pruneExpiredAuthCodes());
    await _runSubJob('pruneExpiredAgentClaims', async () => pruneExpiredAgentClaims());
    await _runSubJob('pruneWebhookDeliveries', async () => pruneWebhookDeliveries());
    await _runSubJob('prunePolicyDecisions', async () => prunePolicyDecisions());
    await _runSubJob('pruneExpiredMppChallenges', async () => pruneExpiredMppChallenges());
    await _runSubJob('purgeOldCards', async () => purgeOldCards());
  } finally {
    jobsRunning = false;
  }
}

// Same pattern for checkAgentFundingStatus. The per-wallet Horizon
// fetch used to have no timeout (an invalid / dead / slow wallet would
// pile up concurrent executions on the FUNDING_INTERVAL_MS tick). Now
// the fetch has an AbortSignal timeout AND a mutex so a stuck one
// doesn't stack.
let fundingCheckRunning = false;

async function checkAgentFundingStatusGuarded() {
  if (fundingCheckRunning) return;
  fundingCheckRunning = true;
  try {
    await checkAgentFundingStatus();
  } catch (err) {
    console.error(`[jobs] funding check error: ${err.message}`);
    // Part 4: same Sentry mirroring as _runSubJob — the funding check
    // runs on its own fast interval outside the sub-job chain.
    reportSchedulerError(err, 'checkAgentFundingStatus');
  } finally {
    fundingCheckRunning = false;
  }
}

// ── Database backup (#993) ────────────────────────────────────────────────────

const BACKUP_DIR = process.env.BACKUP_DIR || path.join(process.cwd(), 'backups');
const BACKUP_RETENTION_DAYS = 14;
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 h

/**
 * Create a timestamped Gzip-compressed snapshot of the SQLite database.
 * Uses better-sqlite3's non-blocking .backup() API so reads/writes on the
 * main connection continue while the snapshot is taken. The raw snapshot is
 * piped through zlib.createGzip() and written to
 * backups/db-backup-YYYY-MM-DD.sqlite.gz.
 *
 * Returns the path of the archive on success, throws on any I/O failure.
 */
async function backupDatabase() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const tmpPath = path.join(BACKUP_DIR, `db-backup-${date}.sqlite.tmp`);
  const gzPath = path.join(BACKUP_DIR, `db-backup-${date}.sqlite.gz`);

  // Non-blocking online snapshot via better-sqlite3.
  await db.backup(tmpPath);

  // Compress the snapshot and remove the uncompressed temp file.
  await new Promise((resolve, reject) => {
    const src = fs.createReadStream(tmpPath);
    const dst = fs.createWriteStream(gzPath);
    const gz = zlib.createGzip();
    src.on('error', reject);
    gz.on('error', reject);
    dst.on('error', reject);
    dst.on('finish', resolve);
    src.pipe(gz).pipe(dst);
  });

  fs.unlinkSync(tmpPath);
  return gzPath;
}

/**
 * Remove backup archives older than BACKUP_RETENTION_DAYS from BACKUP_DIR.
 * Returns the list of pruned file paths.
 */
function pruneOldBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];

  const cutoff = Date.now() - BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const pruned = [];

  for (const file of fs.readdirSync(BACKUP_DIR)) {
    if (!file.startsWith('db-backup-') || !file.endsWith('.sqlite.gz')) continue;
    const full = path.join(BACKUP_DIR, file);
    try {
      const { mtimeMs } = fs.statSync(full);
      if (mtimeMs < cutoff) {
        fs.unlinkSync(full);
        pruned.push(full);
      }
    } catch {
      // File may have been removed concurrently — ignore.
    }
  }

  return pruned;
}

/**
 * Guarded wrapper run on the daily backup interval. Never throws so a single
 * backup failure cannot crash the job loop.
 */
async function runDatabaseBackup() {
  try {
    const archive = await backupDatabase();
    log(`db backup created: ${archive}`);
  } catch (err) {
    log(`db backup failed: ${err instanceof Error ? err.message : String(err)}`);
    reportSchedulerError(err, 'databaseBackup');
  }

  try {
    const pruned = pruneOldBackups();
    if (pruned.length > 0) log(`db backup pruned ${pruned.length} old archive(s)`);
  } catch (err) {
    log(`db backup prune failed: ${err instanceof Error ? err.message : String(err)}`);
    reportSchedulerError(err, 'databaseBackupPrune');
  }
}

// ── Hourly card balance sync (#958) ──────────────────────────────────────────
//
// Pulls authoritative authorized balances from the VCC issuer for every
// active card created in the last 30 days, then reconciles our local
// remaining_balance / settled_spend columns against it. Runs hourly.
//
// Why a separate job rather than folding into runJobs: the VCC balance
// endpoint is a batch API with its own rate limits and a much slower
// cadence than the 5-minute reconciler tick. Keeping it on its own
// interval means a slow/degraded VCC balance endpoint can't stretch the
// main reconciler tick, and the batch size can be tuned independently.
//
// Depletion detection: we only fire the webhook on the *transition* to
// zero (previous remaining_balance > 0 → new remaining_balance <= 0).
// Firing on every tick where balance is zero would spam the agent with
// duplicate notifications for a card that's been empty for days.
const CARD_BALANCE_SYNC_WINDOW_DAYS = 30;
const CARD_BALANCE_SYNC_BATCH_SIZE = parseInt(process.env.CARD_BALANCE_SYNC_BATCH_SIZE || '50', 10);

/**
 * Fetch authoritative balances for a batch of card ids from the VCC
 * provider. Returns a map of cardId → { remaining_balance, settled_spend }.
 * Throws on transport failure so the caller can skip the DB update and
 * retry on the next tick.
 *
 * @param {string[]} cardIds
 * @returns {Promise<Map<string, { remaining_balance: number, settled_spend: number }>>}
 */
async function fetchVccCardBalances(cardIds) {
  const result = new Map();
  if (cardIds.length === 0) return result;

  // vcc-client exposes getCardBalances as the batch endpoint. Kept as a
  // single call per batch (not per-card) to respect the provider's
  // documented batch contract and minimise round-trips.
  const response = await vccClient.getCardBalances(cardIds);
  const balances = Array.isArray(response?.balances) ? response.balances : [];
  for (const entry of balances) {
    if (!entry || typeof entry.card_id !== 'string') continue;
    const remaining = Number(entry.remaining_balance);
    const settled = Number(entry.settled_spend);
    if (!Number.isFinite(remaining) || !Number.isFinite(settled)) continue;
    result.set(entry.card_id, {
      remaining_balance: remaining,
      settled_spend: settled,
    });
  }
  return result;
}

/**
 * Sync authorized balances for active cards created in the last 30 days.
 * Updates remaining_balance and settled_spend in a single transaction and
 * fires a depletion webhook for any card that transitioned to zero.
 *
 * @param {{ now?: Date }} [opts]
 * @returns {Promise<{ synced: number, depleted: number }>}
 */
async function syncCardBalances(opts = {}) {
  const now = opts.now || new Date();
  const cutoff = new Date(
    now.getTime() - CARD_BALANCE_SYNC_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  // "Active" = the card has been issued (card_number populated) and the
  // order hasn't been refunded/failed. We deliberately exclude
  // pending_manual_recovery rows — those are under operator review and
  // their balance is not authoritative until the review resolves.
  const cards = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT o.id, o.api_key_id, o.remaining_balance, o.settled_spend,
                o.vcc_card_id, k.webhook_secret, k.default_webhook_url,
                k.webhook_event_filter
         FROM orders o
         LEFT JOIN api_keys k ON o.api_key_id = k.id
         WHERE o.vcc_card_id IS NOT NULL
           AND o.card_number IS NOT NULL
           AND o.status IN ('delivered', 'completed')
           AND datetime(o.created_at) >= datetime(?)`,
      )
      .all(cutoff)
  );

  if (cards.length === 0) return { synced: 0, depleted: 0 };

  // Batch the VCC calls. A single failed batch is logged and skipped —
  // the next hourly tick will retry it. We never abort the whole sync
  // because one batch's transport error shouldn't block the others.
  const updates = [];
  const depleted = [];
  for (let i = 0; i < cards.length; i += CARD_BALANCE_SYNC_BATCH_SIZE) {
    const batch = cards.slice(i, i + CARD_BALANCE_SYNC_BATCH_SIZE);
    const cardIds = batch.map((c) => c.vcc_card_id);
    let balances;
    try {
      balances = await fetchVccCardBalances(cardIds);
    } catch (err) {
      log(
        `card-balance-sync: batch ${i / CARD_BALANCE_SYNC_BATCH_SIZE} failed: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    for (const card of batch) {
      const next = balances.get(card.vcc_card_id);
      if (!next) continue;
      const prevRemaining = Number(card.remaining_balance) || 0;
      updates.push({
        id: card.id,
        remaining_balance: next.remaining_balance,
        settled_spend: next.settled_spend,
      });
      // Transition-to-zero detection: only fire when the card had a
      // positive balance before and is now at/below zero.
      if (prevRemaining > 0 && next.remaining_balance <= 0) {
        depleted.push(card);
      }
    }
  }

  if (updates.length > 0) {
    const stmt = db.prepare(
      `UPDATE orders
       SET remaining_balance = ?, settled_spend = ?, updated_at = ?
       WHERE id = ?`,
    );
    const nowIso = now.toISOString();
    const applyAll = db.transaction((rows) => {
      for (const row of rows) {
        stmt.run(row.remaining_balance, row.settled_spend, nowIso, row.id);
      }
    });
    applyAll(updates);
  }

  // Fire depletion webhooks outside the transaction so a slow endpoint
  // can't hold the write lock. fireWebhook is fire-and-forget here —
  // failures are logged but don't fail the sync.
  for (const card of depleted) {
    const webhookUrl = card.default_webhook_url;
    if (!webhookUrl) continue;
    const payload = {
      order_id: card.id,
      status: 'card_depleted',
      phase: 'card_depleted',
      note: 'Virtual card balance has been depleted to zero.',
    };
    fireWebhook(webhookUrl, payload, card.webhook_secret || null, null).catch((err) =>
      log(
        `card-balance-sync: depletion webhook for ${card.id.slice(0, 8)} failed: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    logger.event('card.balance_depleted', {
      order_id: card.id,
      vcc_card_id: card.vcc_card_id,
    });
  }

  if (updates.length > 0) {
    log(`card-balance-sync: synced ${updates.length} card(s), ${depleted.length} depleted`);
  }
  return { synced: updates.length, depleted: depleted.length };
}

// Mutex for the hourly card-balance sync, same rationale as jobsRunning:
// setInterval doesn't await async callbacks, so a slow VCC batch could
// stack concurrent executions.
let cardBalanceSyncRunning = false;

async function syncCardBalancesGuarded() {
  if (cardBalanceSyncRunning) {
    log('card-balance-sync: previous tick still in flight — skipping');
    return;
  }
  cardBalanceSyncRunning = true;
  try {
    await syncCardBalances();
  } catch (err) {
    log(`card-balance-sync error: ${err instanceof Error ? err.message : String(err)}`);
    reportSchedulerError(err, 'syncCardBalances');
  } finally {
    cardBalanceSyncRunning = false;
  }
}

// ── Interval registry ─────────────────────────────────────────────────────────

// ── Nightly daily-stats job (issue #1008) ────────────────────────────────────
//
// Fires at 00:05 UTC every night, aggregates delivered orders for the
// previous calendar day, and caches results in daily_stats via
// stats.computeDailyStats(). The 5-minute offset avoids races with
// midnight order-expiry and webhook-retry ticks.
//
// msUntilNext0005UTC computes the delay to the next 00:05 UTC so the
// first setTimeout fires at the right wall-clock time regardless of when
// the process starts.

/**
 * @param {number} [now]  Injected clock ms for tests.
 * @returns {number}  Milliseconds until the next 00:05 UTC.
 */
function msUntilNext0005UTC(now = Date.now()) {
  const d = new Date(now);
  // Advance to tomorrow if we're already past 00:05 today.
  const target = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 5, 0, 0),
  );
  if (target.getTime() <= now) target.setUTCDate(target.getUTCDate() + 1);
  return target.getTime() - now;
}

async function runDailyStats() {
  try {
    const { computeDailyStats } = require('./lib/stats');
    // Aggregate yesterday (the day that just finished at midnight).
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const result = computeDailyStats(yesterday);
    log(
      `daily-stats computed date=${result.date} orders=${result.total_orders} ` +
        `volume=${result.total_volume} fees=${result.total_fees}`,
    );
    await sendDailyStatsEmail(result);
  } catch (err) {
    log(`daily-stats error: ${err instanceof Error ? err.message : String(err)}`);
    reportSchedulerError(err, 'runDailyStats');
  }
}

// The email is sent after the row is stored, so a failed send never loses the
// stats. A failure here is reported on its own and does not fail the job.
async function sendDailyStatsEmail(result) {
  const { dailyStatsRecipients, formatDailyStatsEmail } = require('./lib/stats');
  const recipients = dailyStatsRecipients();
  if (recipients.length === 0) {
    log('daily-stats email skipped: no DAILY_STATS_EMAIL_TO or CARDS402_PLATFORM_OWNER_EMAIL set');
    return;
  }
  try {
    const { sendAlertEmail } = require('./lib/email');
    const { subject, body } = formatDailyStatsEmail(result);
    await sendAlertEmail({ to: recipients.join(','), subject, body });
    log(`daily-stats email sent date=${result.date} recipients=${recipients.length}`);
  } catch (err) {
    log(`daily-stats email error: ${err instanceof Error ? err.message : String(err)}`);
    reportSchedulerError(err, 'runDailyStats.email');
  }
}

function scheduleDailyStats() {
  const delay = msUntilNext0005UTC();
  const t = setTimeout(async () => {
    await runDailyStats();
    // After the first fire, repeat every 24 h.
    _jobIntervals.push(setInterval(runDailyStats, 24 * 60 * 60 * 1000));
  }, delay);
  // Store the initial timeout so stopJobs can cancel it if the process
  // shuts down before it fires.
  _jobIntervals.push(/** @type {any} */ (t));
}

// Track every interval scheduled by startJobs() so the process
// signal handler in index.js can cancel them cleanly on SIGINT /
// SIGTERM. Without this, pm2's graceful-stop sent SIGINT, Node
// exited immediately, and any in-flight runJobs execution was
// abandoned mid-transaction.
const _jobIntervals = /** @type {NodeJS.Timeout[]} */ ([]);

function startJobs() {
  // Main reconciler tick — the slow one. Order expiry, stuck-order
  // recovery, webhook retries, etc. Safe to run at 5-minute cadence.
  runJobs();
  _jobIntervals.push(setInterval(runJobs, JOBS_INTERVAL_MS));

  // Funding check — runs on its own fast interval because the user is
  // actively waiting for the dashboard pill to flip after depositing.
  // Horizon is cheap, the query is bounded (only awaiting_funding rows),
  // and the emitted SSE event pushes to any open dashboard immediately.
  //
  // F1-jobs: parsePositiveMs clamps to [1s, 24h] and falls back to the
  // default on any invalid value with a one-shot ops warn. Pre-fix,
  // a typo like `FUNDING_CHECK_INTERVAL_MS=abc` gave NaN → setInterval
  // treated it as 1ms → CPU spin on Horizon fetches.
  const FUNDING_INTERVAL_MS = parsePositiveMs('FUNDING_CHECK_INTERVAL_MS', 15_000);
  checkAgentFundingStatusGuarded();
  _jobIntervals.push(setInterval(checkAgentFundingStatusGuarded, FUNDING_INTERVAL_MS));

  // Alert evaluator — walks every enabled rule once a minute, fires
  // Discord on new firings, persists history. Cheap + bounded, runs in
  // the same process as everything else.
  const ALERT_INTERVAL_MS = parsePositiveMs('ALERT_INTERVAL_MS', 60_000);
  evaluateAlertsForAllDashboards().catch(onAlertsError('alerts startup error'));
  _jobIntervals.push(
    setInterval(
      () => evaluateAlertsForAllDashboards().catch(onAlertsError('alerts error')),
      ALERT_INTERVAL_MS,
    ),
  );

  // Daily database backup (#993). Runs immediately on startup then every 24 h.
  runDatabaseBackup();
  _jobIntervals.push(
    setInterval(() => {
      runDatabaseBackup();
    }, BACKUP_INTERVAL_MS),
  );

  // Nightly daily-stats aggregation — runs at 00:05 UTC every day.
  // Schedules itself to fire at the next 00:05 UTC and then every 24 h.
  scheduleDailyStats();

  // Hourly card balance sync (#958) — pulls authoritative authorized
  // balances from the VCC issuer for active cards created in the last
  // 30 days and reconciles remaining_balance / settled_spend. Runs on
  // its own hourly interval so a slow VCC balance endpoint can't
  // stretch the 5-minute reconciler tick.
  const CARD_BALANCE_SYNC_INTERVAL_MS = parsePositiveMs(
    'CARD_BALANCE_SYNC_INTERVAL_MS',
    60 * 60 * 1000,
  );
  syncCardBalancesGuarded();
  _jobIntervals.push(setInterval(syncCardBalancesGuarded, CARD_BALANCE_SYNC_INTERVAL_MS));

  // Hourly MPP challenge cleanup (#608) — prunes expired, unredeemed payment
  // challenges older than 24h in bounded batches plus associated auth nonces.
  const MPP_CHALLENGE_CLEANUP_INTERVAL_MS = parsePositiveMs(
    'MPP_CHALLENGE_CLEANUP_INTERVAL_MS',
    60 * 60 * 1000,
  );
  _jobIntervals.push(
    setInterval(() => {
      try {
        pruneExpiredMppChallenges();
      } catch (err) {
        log(`MPP challenge cleanup error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, MPP_CHALLENGE_CLEANUP_INTERVAL_MS),
  );

  log('background jobs started');
}

// Cancel every interval started by startJobs(). Called from the
// process shutdown handler in index.js on SIGINT / SIGTERM.
// In-flight jobs finish naturally because runJobs() is already
// guarded by the jobsRunning mutex — this stops new ticks from
// scheduling, nothing more.
function stopJobs() {
  while (_jobIntervals.length > 0) {
    const t = _jobIntervals.pop();
    if (t) clearInterval(t);
  }
  log('background jobs stopped');
}

// Build the rejection handler for the alert-evaluator tick (Part 4).
// Factored out of startJobs so the Sentry mirroring is unit-testable:
// the handler logs exactly as before and forwards the error with the
// `evaluateAlerts` subjob tag. `prefix` is the historical log prefix
// for the tick phase ('alerts startup error' / 'alerts error').
function onAlertsError(prefix) {
  return (err) => {
    log(`${prefix}: ${err instanceof Error ? err.message : String(err)}`);
    reportSchedulerError(err, 'evaluateAlerts');
  };
}

// Evaluate alert rules for every dashboard. Per-dashboard to honour
// rules seeded under different operators once we have multi-user.
async function evaluateAlertsForAllDashboards() {
  const alerts = require('./lib/alerts');
  const db = require('./db');
  const rows = /** @type {any[]} */ (db.prepare(`SELECT id FROM dashboards`).all());
  for (const row of rows) {
    try {
      await alerts.evaluateRules(row.id);
    } catch (err) {
      log(`alerts dashboard=${row.id} error: ${err.message}`);
    }
  }
}

module.exports = {
  startJobs,
  stopJobs,
  expireStaleOrders,
  sweepStaleUnconfirmedTransactions,
  expireApprovalRequests,
  reconcileOrderingFulfillment,
  recoverStuckOrders,
  reconcileRefundQuarantine,
  retryWebhooks,
  pruneIdempotencyKeys,
  pruneExpiredSessions,
  pruneExpiredAuthCodes,
  pruneExpiredAgentClaims,
  pruneWebhookDeliveries,
  prunePolicyDecisions,
  pruneExpiredMppChallenges,
  purgeOldCards,
  // Test-only exports for the 2026-04-16 audit hardening.
  _parsePositiveMs: parsePositiveMs,
  _resetParsePositiveMsState,
  _runSubJob,
  // Test-only Sentry reporter hooks (Part 4). See _setErrorReporter.
  _setErrorReporter,
  _resetErrorReporter,
  // Test-only scheduler-sink hooks (Part 4): the funding guard and the
  // alert-evaluator rejection handler, so their Sentry mirroring is
  // covered without starting real intervals.
  _checkAgentFundingStatusGuarded: checkAgentFundingStatusGuarded,
  _onAlertsError: onAlertsError,
  runJobs,
  backupDatabase,
  pruneOldBackups,
  runDatabaseBackup,
  checkAgentFundingStatus,
  _resetFundingHorizonOutageState,
  _horizonBase: horizonBase,
  _MAINNET_USDC_ISSUER: MAINNET_USDC_ISSUER,
  // Daily-stats job exports (issue #1008).
  _runDailyStats: runDailyStats,
  _msUntilNext0005UTC: msUntilNext0005UTC,
  // Hourly card balance sync (#958).
  syncCardBalances,
  _syncCardBalancesGuarded: syncCardBalancesGuarded,
  _fetchVccCardBalances: fetchVccCardBalances,
  _CARD_BALANCE_SYNC_WINDOW_DAYS: CARD_BALANCE_SYNC_WINDOW_DAYS,
};
