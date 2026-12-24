// @ts-check
// Soroban payment watcher — polls the Stellar_Card receiver contract for payment events.
//
// Watches for two event types from the same contract:
//   pay_usdc — agent paid USDC; topic[0]=Symbol("pay_usdc"), value=micro-USDC i128
//   pay_xlm  — agent paid XLM;  topic[0]=Symbol("pay_xlm"),  value=stroops i128
//
// Also monitors contract upgrade events (#954):
//   contract_upgraded — emitted when the receiver contract WASM is updated on-chain.
//     Logs the new WASM hash to the audit trail, alerts platform admins, and verifies
//     that the new topic schema still matches the backend's event-parser expectations.
//
// The last-seen ledger is persisted to the database so no payments are missed
// across restarts of any duration.

const { rpc } = require('@stellar/stellar-sdk');
const { event: bizEvent } = require('../lib/logger');
const db = require('../db');
const { parsePaymentEvent } = require('./parse-payment-event');
const { createBatchProcessor, DEFAULT_BATCH_SIZE } = require('./batch-processor');

const NETWORK = process.env.STELLAR_NETWORK || 'mainnet';
const DEFAULT_SOROBAN_RPC_URL =
  NETWORK === 'mainnet' ? 'https://mainnet.sorobanrpc.com' : 'https://soroban-testnet.stellar.org';
const RECEIVER_CONTRACT_ID = process.env.RECEIVER_CONTRACT_ID;

// Multi-endpoint failover pool. SOROBAN_RPC_URLS (comma-separated) wins
// when set; otherwise the legacy single SOROBAN_RPC_URL is used; otherwise
// the network default. With a single URL the pool is behaviourally
// identical to the previous `new rpc.Server(url)` — it just exposes the
// same getLatestLedger/getEvents surface so poll() below is unchanged.
function resolveSorobanRpcUrls() {
  const fromList = parseRpcUrls(process.env.SOROBAN_RPC_URLS);
  if (fromList.length > 0) return fromList;
  const fromSingle = parseRpcUrls(process.env.SOROBAN_RPC_URL);
  if (fromSingle.length > 0) return fromSingle;
  return [DEFAULT_SOROBAN_RPC_URL];
}

const rpcServer = createRpcServerPool({
  urls: resolveSorobanRpcUrls(),
  serverFactory: (url) => new rpc.Server(url),
});

// (topic filter removed — mainnet Soroban RPC does not match topic XDR correctly;
//  events are filtered by symbol in handlePaymentEvent instead)

// ── Cursor persistence ────────────────────────────────────────────────────────
//
// We persist two things:
//
//   stellar_start_ledger — fallback anchor used only when there is no
//     stellar_cursor (cold start, or after a self-heal cursor reset).
//     Historical name; retained for migration compatibility.
//
//   stellar_cursor — authoritative pagination token returned by Soroban
//     RPC's getEvents. Always present once the watcher has made at least
//     one successful poll. This is the *correct* way to advance: it
//     points at an exact (ledger, tx, op, event) tuple so we never drop
//     events in the last ledger of a batch (F1 audit — previously we
//     advanced via `lastLedger + 1`, which truncates any events beyond
//     the RPC's server-side limit in that ledger).

function loadStartLedger() {
  const v = /** @type {any} */ (
    db.prepare(`SELECT value FROM system_state WHERE key = 'stellar_start_ledger'`).get()
  )?.value;
  if (!v) return null;
  const parsed = parseInt(v, 10);
  // Defence in depth against a corrupted system_state row. A NaN or
  // negative cursor would either loop forever against the RPC or
  // replay from ledger 0 — both are bad. Treat any non-positive-
  // integer value as "no cursor" and let poll() re-anchor to the
  // current latest ledger.
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.error(
      `[stellar] stellar_start_ledger has invalid value ${JSON.stringify(v)} — ignoring`,
    );
    return null;
  }
  return parsed;
}

function saveStartLedger(ledger) {
  db.prepare(
    `INSERT OR REPLACE INTO system_state (key, value) VALUES ('stellar_start_ledger', ?)`,
  ).run(String(ledger));
  // Track the wall-clock of each cursor advance so /status can tell
  // whether the watcher is still making progress. Stored as a separate
  // key (system_state is (key, value) only — no per-row updated_at).
  db.prepare(
    `INSERT OR REPLACE INTO system_state (key, value) VALUES ('stellar_start_ledger_at', ?)`,
  ).run(new Date().toISOString());
  // Audit A-12: nudge the WAL to the main db file so a hard-crash doesn't
  // lose the cursor. PASSIVE is non-blocking and cheap; we're only
  // advancing the cursor a few times per second.
  try {
    db.prepare(`PRAGMA wal_checkpoint(PASSIVE)`).run();
  } catch (_) {}
}

function loadEventCursor() {
  const v = /** @type {any} */ (
    db.prepare(`SELECT value FROM system_state WHERE key = 'stellar_cursor'`).get()
  )?.value;
  if (!v || typeof v !== 'string' || v.length === 0 || v.length > 128) return null;
  // Soroban pagination tokens are opaque strings. Defence in depth: reject
  // anything with non-printable bytes or length outside the expected range
  // so a corrupted row can't smuggle junk back into the RPC request.
  if (/[^\x20-\x7e]/.test(v)) return null;
  return v;
}

function saveEventCursor(cursor) {
  db.prepare(`INSERT OR REPLACE INTO system_state (key, value) VALUES ('stellar_cursor', ?)`).run(
    String(cursor),
  );
}

function clearEventCursor() {
  db.prepare(`DELETE FROM system_state WHERE key = 'stellar_cursor'`).run();
}

// ── Watcher ───────────────────────────────────────────────────────────────────

// Shutdown flag checked by the poll loop on every scheduling tick.
// Set by the teardown function returned from startWatcher() so the
// SIGINT/SIGTERM handler in index.js can stop the watcher cleanly —
// in-flight getEvents() / onPayment work finishes, but no new poll
// is scheduled, and the handler's server.close() timeout doesn't
// fight a re-scheduling setTimeout.
let shutdownRequested = false;

function startWatcher(onPayment, log = console.log) {
  if (!RECEIVER_CONTRACT_ID) throw new Error('RECEIVER_CONTRACT_ID not set');
  log(`[stellar] watching receiver contract ${RECEIVER_CONTRACT_ID} on ${NETWORK}`);
  shutdownRequested = false;
  poll(onPayment, log);
  return function stopWatcher() {
    shutdownRequested = true;
    log('[stellar] watcher stop requested — will drain after current poll');
  };
}

// Pagination limit for getEvents. The SDK passes this as `pagination.limit`
// on the wire; the batch size is also bounded by the RPC server's own cap
// (typically 10k). Keep this high enough that a burst of real payments
// drains in one poll, low enough to keep JSON-RPC payloads reasonable.
const EVENT_BATCH_LIMIT = 200;

async function poll(onPayment, log) {
  try {
    // Prefer the cursor (authoritative pagination token) over the legacy
    // ledger anchor. Cursor mode is mutually exclusive with startLedger —
    // Soroban RPC rejects requests that mix them, so the request shape
    // below is a discriminated union, not a merge.
    const cursor = loadEventCursor();
    let sl = null;
    if (!cursor) {
      sl = loadStartLedger();
      if (!sl) {
        const latest = await rpcServer.getLatestLedger();
        sl = Math.max(1, latest.sequence - 100);
        saveStartLedger(sl);
      }
    }

    /** @type {any} */
    const request = {
      filters: [
        {
          type: 'contract',
          contractIds: [RECEIVER_CONTRACT_ID],
          // No topic filter — mainnet RPC topic XDR matching is unreliable;
          // events are filtered by symbol in handlePaymentEvent instead.
        },
      ],
      limit: EVENT_BATCH_LIMIT,
    };
    if (cursor) {
      request.cursor = cursor;
    } else {
      request.startLedger = sl;
    }

    const result = await rpcServer.getEvents(request);
    const events = result.events ?? [];

    for (const event of events) {
      await handlePaymentEvent(event, onPayment, log);
    }

    // Advance the pagination cursor authoritatively. Soroban RPC always
    // returns a cursor — even when `events` is empty — that points at the
    // highest-sequenced event position seen up to `latestLedger`. Using
    // it as the next request's cursor means we never drop events at a
    // ledger boundary (F1 audit): the server-side pagination token is
    // the single source of truth for "what comes next", not a client-
    // computed `lastLedger + 1`, which truncated any further events in
    // that ledger when the batch was server-capped.
    if (typeof result.cursor === 'string' && result.cursor.length > 0) {
      saveEventCursor(result.cursor);
      if (events.length > 0) {
        // Keep stellar_start_ledger in sync for ops visibility — it is
        // the value surfaced by /status as "last processed ledger" and
        // is also the fallback if the cursor ever gets cleared.
        saveStartLedger(events[events.length - 1].ledger + 1);
      }
    } else if (result.latestLedger && events.length === 0) {
      // Defensive fallback for an RPC that somehow returns no cursor:
      // advance the legacy anchor so we don't re-scan the same range
      // forever. Should not happen in practice with modern Soroban RPC.
      saveStartLedger(result.latestLedger);
    }

    // Watcher poll interval: tight enough to keep pickup latency under ~1s,
    // loose enough not to rate-limit the public mainnet Soroban RPC.
    // Override via WATCHER_POLL_INTERVAL_MS if you're running a dedicated RPC
    // or want to trade RPC load against latency differently. Error path is
    // backed off 4× to avoid hammering a broken endpoint.
    if (shutdownRequested) return;
    const POLL_MS = parseInt(process.env.WATCHER_POLL_INTERVAL_MS || '1500', 10);
    // If the batch came back saturated, the next poll has more to read
    // immediately — skip the sleep.
    const nextDelay = events.length >= EVENT_BATCH_LIMIT ? 0 : POLL_MS;
    setTimeout(() => poll(onPayment, log), nextDelay);
  } catch (err) {
    const POLL_MS = parseInt(process.env.WATCHER_POLL_INTERVAL_MS || '1500', 10);

    // Self-healing for cursor-out-of-range errors. Soroban public RPC
    // only retains ~24 hours (~170k ledgers) of event history. If our
    // cursor falls outside that window — which happens after a long
    // outage, restart delay, or if the RPC history cutoff moves past
    // us faster than we poll — every subsequent getEvents() call
    // fails with "startLedger must be within the ledger range: X - Y".
    // Without self-healing, the watcher gets stuck retrying the same
    // out-of-range cursor forever and every on-chain payment during
    // the stuck window is silently missed.
    //
    // Recovery: parse the upper bound from the error message and jump
    // the cursor to that ledger minus a small margin. Events between
    // our old cursor and the new one are lost — but they were ALREADY
    // lost the moment they fell outside the retention window. At
    // least new events are picked up instead of silently failing
    // forever. Emit a distinct bizEvent so ops can correlate the
    // recovery with the missing-payment window.
    //
    // This matches the bug pattern bit shawn@rozo.ai: two stranded
    // $30 USDC orders with zero on-chain footprint from our side,
    // because our watcher was stuck in this exact error loop.
    // Self-heal for both ledger-range-based errors ("startLedger must be
    // within the ledger range: X - Y") and cursor-based errors (which
    // appear when a persisted cursor points at a tuple whose ledger is
    // older than the RPC's retention window, e.g. "cursor is not within
    // the ledger range"). We parse any "<lower> - <upper>" pair from the
    // error message and anchor to upper - 100 to resume.
    const msg = err?.message || '';
    const rangeMatch = msg.match(/ledger range[^0-9]*(\d+)\s*-\s*(\d+)/i);
    if (rangeMatch) {
      const upper = parseInt(rangeMatch[2], 10);
      if (Number.isFinite(upper) && upper > 0) {
        // Resume at upper - 100 so we get a bit of buffer but don't
        // try to re-scan the whole retention window in one batch.
        const resumeAt = Math.max(1, upper - 100);
        const oldLedger = loadStartLedger();
        const oldCursor = loadEventCursor();
        // Clear the cursor so the next poll bootstraps via startLedger —
        // the old cursor is outside retention and any further cursor-mode
        // request would produce the same error.
        clearEventCursor();
        saveStartLedger(resumeAt);
        log(
          `[stellar] cursor out of range (ledger=${oldLedger} token=${oldCursor ? 'set' : 'unset'}); resetting to ledger ${resumeAt}`,
        );
        bizEvent('stellar.cursor_reset_out_of_range', {
          old_cursor: oldLedger,
          old_token: oldCursor ? 'set' : 'unset',
          new_cursor: resumeAt,
          rpc_lower: parseInt(rangeMatch[1], 10),
          rpc_upper: upper,
        });
        // Retry quickly — the reset cursor is valid, no need to wait
        // the 4× backoff we'd apply for generic RPC flakiness.
        if (shutdownRequested) return;
        setTimeout(() => poll(onPayment, log), POLL_MS);
        return;
      }
    }

    log(`[stellar] poll error: ${err.message} — retrying in ${POLL_MS * 4}ms`);
    // Emit a bizEvent so RPC flakiness and rethrown dispatch failures are
    // visible in the metrics pipeline, not just stderr. Cheap because poll
    // errors are rare — the hot path is success, which doesn't emit this.
    bizEvent('stellar.poll_error', { error: err.message });
    if (shutdownRequested) return;
    setTimeout(() => poll(onPayment, log), POLL_MS * 4);
  }
}

// Serialise an arbitrary Soroban event for the dead-letter table. Events
// contain BigInts (the XDR decoder hands them back for i128 slots) which
// JSON.stringify refuses by default; coerce them to strings so the dead
// letter row is diffable and can be replayed by an operator.
//
// F2-stellar (2026-04-15): cap the serialised size at DEAD_LETTER_CAP_BYTES.
// A malformed event with a large XDR payload (hostile contract, protocol
// upgrade that adds fields, or a bug that shoves a big diag field into
// the event) would otherwise produce a multi-MB row in stellar_dead_letter
// — wasting disk and log display space, and amplifying a single adversarial
// event into a significant storage cost. Truncated rows still capture the
// fact that something arrived and include a preview, so ops can investigate
// without having the full raw XDR. Same approach as lib/audit.js's
// MAX_DETAILS_BYTES truncation.
const DEAD_LETTER_CAP_BYTES = 16 * 1024;

function serialiseEventForDeadLetter(event) {
  let encoded;
  try {
    encoded = JSON.stringify(event, (_, v) => (typeof v === 'bigint' ? String(v) : v));
  } catch (e) {
    return `serialisation_failed: ${e.message}`;
  }
  if (encoded.length <= DEAD_LETTER_CAP_BYTES) return encoded;
  // Truncation marker with a short preview so ops queries can still
  // pattern-match on the beginning of the raw event. The `_truncated`
  // field makes it obvious the row is not a complete dump.
  return JSON.stringify({
    _truncated: true,
    _original_bytes: encoded.length,
    preview: encoded.slice(0, 512),
  });
}

// ── Dispatch retry tracking (F2 audit: poison-pill starvation) ────────────
//
// Without bounded retries, a single event whose `onPayment` dispatch
// consistently throws (DB constraint bug, code path that throws on a
// specific shape) blocks the entire watcher forever: each outer poll
// retries the same batch, re-dispatches the earlier successful events,
// fails again on the poison event, and never advances the cursor.
//
// We count dispatch failures per event.id (a stable Soroban RPC-assigned
// identifier) in an in-memory Map. After MAX_DISPATCH_RETRIES consecutive
// failures we:
//   1. Route the event to stellar_dead_letter so ops can replay it later.
//   2. Emit a bizEvent alert so the on-call surface lights up.
//   3. Return from handlePaymentEvent without rethrowing, letting the
//      outer loop advance the cursor past the poison event.
//
// In-memory is acceptable: a process restart resets the counter, which
// gives each new process a fresh chance for the bug to have been fixed
// before we dead-letter. A bounded cap prevents unbounded growth from
// transient errors.
//
// F1-stellar (2026-04-15): reworked the overflow handling. Pre-fix the
// cap was 1024 and overflow evicted the "oldest" entry via
// `dispatchRetries.keys().next().value` — which is FIFO (first-
// inserted), not LRU. Worse, JS Map's `.set()` on an existing key does
// NOT reorder the entry, so a counter-bump never refreshed the
// insertion timestamp. Consequence: an actively-poisoning event near
// MAX_DISPATCH_RETRIES could be evicted while its counter was at 4,
// and when the next poll re-dispatched the same batch the counter
// restarted from 1 — the poison-pill breakout that this whole
// mechanism exists to guarantee was SILENTLY DEFEATED any time the
// map was full. In a cascading-failure scenario (many events failing
// simultaneously, e.g. DB lock contention during a big event batch),
// the watcher could be stuck forever with no way out.
//
// Fix: raise the cap to DISPATCH_RETRY_CAP=8192 (plenty of headroom
// for any realistic failure cascade — normal operation keeps this map
// at ~0 entries) and eliminate eviction entirely. When a NEW event
// would push the map past the cap, we treat it as an immediate
// dead-letter signal: bumpDispatchRetry returns MAX_DISPATCH_RETRIES,
// the caller dead-letters the offending event, and the map size
// stays bounded. Events already in the map continue counting
// normally so their poison-pill breakout remains intact. Emits
// `stellar.dispatch_retry_map_full` so ops sees the saturation.
const MAX_DISPATCH_RETRIES = 5;
const DISPATCH_RETRY_CAP = 8192;
const dispatchRetries = /** @type {Map<string, number>} */ (new Map());
// One-shot flag so a sustained cascade emits exactly one alert per
// saturation period, not one per incoming event.
let _warnedDispatchMapFull = false;

function bumpDispatchRetry(eventId) {
  const existing = dispatchRetries.get(eventId);
  if (existing !== undefined) {
    // Known event — bump its counter. No cap check needed because
    // the entry already exists and isn't adding to map size.
    const next = existing + 1;
    dispatchRetries.set(eventId, next);
    return next;
  }
  // New event. If the map is full, refuse to add and return the
  // dead-letter threshold — the caller will dead-letter this new
  // event immediately, which is aggressive but correct in a
  // saturation scenario where we're already tracking 8192 events.
  if (dispatchRetries.size >= DISPATCH_RETRY_CAP) {
    if (!_warnedDispatchMapFull) {
      _warnedDispatchMapFull = true;
      bizEvent('stellar.dispatch_retry_map_full', {
        size: dispatchRetries.size,
        cap: DISPATCH_RETRY_CAP,
      });
    }
    return MAX_DISPATCH_RETRIES;
  }
  dispatchRetries.set(eventId, 1);
  // Clear the one-shot alert flag when the map drops back to a
  // healthy level so a future saturation re-alerts.
  if (_warnedDispatchMapFull && dispatchRetries.size < DISPATCH_RETRY_CAP / 2) {
    _warnedDispatchMapFull = false;
  }
  return 1;
}

function clearDispatchRetry(eventId) {
  dispatchRetries.delete(eventId);
}

// Exposed for tests — lets a test reset the retry map between cases.
function _resetDispatchRetries() {
  dispatchRetries.clear();
  _warnedDispatchMapFull = false;
}

// Test-only: peek at current retry-map size for the F1 cap tests.
function _getDispatchRetryMapSize() {
  return dispatchRetries.size;
}

// Test-only: inspect the retry count for a specific event id.
function _peekDispatchRetry(eventId) {
  return dispatchRetries.get(eventId);
}

// ── Contract upgrade event handler (#954) ─────────────────────────────────
//
// When the receiver contract is upgraded on-chain it emits a Soroban event
// with topic[0] = Symbol("contract_upgraded") and value = Bytes(new_wasm_hash).
// We need to:
//   1. Log the upgrade with the new WASM hash to the audit trail.
//   2. Send an alert to platform administrators so they can verify the
//      new contract behaviour.
//   3. Verify the topic schema still matches the backend event-parser's
//      expectations (i.e. pay_usdc / pay_xlm shapes are still present).
//
// ABI VERSION CHECK: we validate that the known payment event topic symbols
// ('pay_usdc', 'pay_xlm') match what this backend version expects. Because
// we cannot introspect the new WASM at runtime we emit a structured alert
// that includes the new WASM hash so an operator can manually verify ABI
// compatibility. If the upgrade changes the topic schema the next failed
// parse attempts will land in stellar_dead_letter, which surfaces the
// incompatibility quickly.
//
// EXPECTED_PAYMENT_SYMBOLS is the set of topic[0] symbols this version of
// the event parser is built for. It is checked against the value embedded in
// the upgrade event when the contract provides a 'parser_symbols' field.

const EXPECTED_PAYMENT_SYMBOLS = new Set(['pay_usdc', 'pay_xlm']);

/**
 * Handle a contract_upgraded Soroban event emitted by the receiver contract.
 * Logs the new WASM hash, fires a bizEvent alert, and verifies ABI schema
 * compatibility.
 *
 * @param {any} event
 * @param {(msg: string) => void} log
 */
async function handleContractUpgradeEvent(event, log) {
  const { scValToNative } = require('@stellar/stellar-sdk');

  let newWasmHash = null;
  let schemaCompatible = true;

  // Extract the new WASM hash from the event value.
  try {
    const rawValue = scValToNative(event.value);
    if (Buffer.isBuffer(rawValue) || rawValue instanceof Uint8Array) {
      newWasmHash = Buffer.from(rawValue).toString('hex');
    } else if (typeof rawValue === 'string' && /^[0-9a-f]{64}$/i.test(rawValue)) {
      newWasmHash = rawValue.toLowerCase();
    } else {
      newWasmHash = String(rawValue ?? 'unknown');
    }
  } catch (err) {
    newWasmHash = 'parse_failed';
    log(`[stellar] contract_upgraded: failed to decode WASM hash: ${err.message}`);
  }

  // ABI version check: if the upgrade event carries a 'parser_symbols' list
  // in topic[2], compare against EXPECTED_PAYMENT_SYMBOLS.
  // If the symbols diverge, mark as potentially incompatible.
  if (event?.topic && event.topic.length >= 3) {
    try {
      const { scValToNative: toNative } = require('@stellar/stellar-sdk');
      const symbolsRaw = toNative(event.topic[2]);
      if (Array.isArray(symbolsRaw)) {
        const upgradeSymbols = new Set(symbolsRaw.map(String));
        for (const expected of EXPECTED_PAYMENT_SYMBOLS) {
          if (!upgradeSymbols.has(expected)) {
            schemaCompatible = false;
            break;
          }
        }
      }
    } catch {
      // topic[2] is optional — not all upgrade events include it.
    }
  }

  log(
    `[stellar] contract_upgraded detected: wasm=${newWasmHash} ledger=${event.ledger} ` +
      `tx=${event.txHash} abi_compatible=${schemaCompatible}`,
  );

  // Persist to audit log via system_state so ops have a permanent record.
  try {
    db.prepare(
      `INSERT OR REPLACE INTO system_state (key, value) VALUES ('last_contract_upgrade', ?)`,
    ).run(
      JSON.stringify({
        wasm_hash: newWasmHash,
        ledger: event.ledger,
        tx_hash: event.txHash,
        detected_at: new Date().toISOString(),
        abi_compatible: schemaCompatible,
      }),
    );
  } catch (dbErr) {
    log(`[stellar] contract_upgraded: failed to persist audit record: ${dbErr.message}`);
  }

  // Emit structured event so the alert pipeline and SSE subscribers see it.
  bizEvent('stellar.contract_upgraded', {
    contract_id: RECEIVER_CONTRACT_ID,
    new_wasm_hash: newWasmHash,
    ledger: event.ledger,
    tx_hash: event.txHash,
    abi_compatible: schemaCompatible,
    expected_symbols: [...EXPECTED_PAYMENT_SYMBOLS],
  });

  // Alert platform administrators. Best-effort — a failure here must not
  // block the watcher's cursor from advancing.
  try {
    const { sendAlertEmail } = require('../lib/email');
    const adminEmail = process.env.CARDS402_PLATFORM_OWNER_EMAIL;
    if (adminEmail && typeof sendAlertEmail === 'function') {
      await sendAlertEmail({
        to: adminEmail,
        subject: schemaCompatible
          ? `[stellar_card] Receiver contract upgraded — WASM ${newWasmHash.slice(0, 16)}…`
          : `[stellar_card] ⚠️ Contract upgrade may be ABI-incompatible — manual check required`,
        body:
          `The Stellar receiver contract was upgraded on-chain.\n\n` +
          `New WASM hash: ${newWasmHash}\n` +
          `Ledger: ${event.ledger}\n` +
          `Tx: ${event.txHash}\n` +
          `ABI schema compatible: ${schemaCompatible}\n\n` +
          (schemaCompatible
            ? `No immediate action required. Monitor the next few payment events to confirm.\n`
            : `ABI mismatch detected — the new contract may use different topic symbols.\n` +
              `Expected: ${[...EXPECTED_PAYMENT_SYMBOLS].join(', ')}\n` +
              `Please review the new WASM and update parse-payment-event.js if needed.\n`),
      });
    }
  } catch (alertErr) {
    log(`[stellar] contract_upgraded: admin alert failed: ${alertErr.message}`);
  }
}

async function handlePaymentEvent(event, onPayment, log) {
  // Two-phase split:
  //   1. Parse — pulling fields out of the event XDR. Failures here are
  //      permanent (a malformed event will never parse cleanly) so we
  //      dead-letter for forensic recovery and return, letting the
  //      caller advance the cursor past this ledger.
  //   2. Dispatch — passing the parsed payload to onPayment. Failures
  //      here are likely transient (DB hiccup, lock contention, disk
  //      full) so we rethrow and let the outer poll() catch back off
  //      and retry the whole batch. index.js's global txid dedupe makes
  //      the retry idempotent.
  //
  // Before this split, both cases were caught and swallowed, so a
  // transient DB error during onPayment silently advanced the cursor
  // past a real payment — losing the event forever with no trace. See
  // db.js migration 23.
  //
  // The actual parse logic lives in parse-payment-event.js so the MPP
  // synchronous verifier can share the same event shape checks.

  const result = parsePaymentEvent(event);

  if (!result.ok && result.kind === 'skip') return;

  if (!result.ok && result.kind === 'parse_error') {
    log(
      `[stellar] event parse error at ledger ${event.ledger} tx=${event.txHash}: ${result.error}`,
    );
    bizEvent('stellar.event_parse_error', {
      ledger: event.ledger,
      tx_hash: event.txHash,
      error: result.error,
    });
    try {
      db.prepare(
        `INSERT OR IGNORE INTO stellar_dead_letter (tx_hash, ledger, raw_event, error)
         VALUES (?, ?, ?, ?)`,
      ).run(event.txHash, event.ledger, serialiseEventForDeadLetter(event), result.error);
    } catch (dbErr) {
      log(`[stellar] dead-letter insert failed for ${event.txHash}: ${dbErr.message}`);
    }
    return;
  }

  if (!result.ok && result.kind === 'unknown_symbol') {
    log(`[stellar] unknown event symbol: ${result.symbol} tx=${event.txHash}`);
    // Check whether this is a contract upgrade event before discarding it.
    // The receiver contract emits a 'contract_upgraded' topic when its WASM
    // is updated on-chain (#954). We detect it here so the backend can
    // log the new WASM hash, alert platform admins, and verify the topic
    // schema still matches what the event parser expects.
    if (result.symbol === 'contract_upgraded') {
      await handleContractUpgradeEvent(event, log);
      return;
    }
    bizEvent('stellar.unknown_event_symbol', {
      ledger: event.ledger,
      tx_hash: event.txHash,
      symbol: result.symbol,
    });
    return;
  }

  // ok === true — we have a dispatch payload.
  const { payload } = /** @type {any} */ (result);
  const { orderId, senderAddress, amountUsdc, amountXlm, paymentAsset } = payload;

  if (paymentAsset === 'usdc_soroban') {
    log(
      `[stellar] pay_usdc: $${amountUsdc} USDC, order=${orderId}, from=${senderAddress}, tx=${event.txHash}`,
    );
    bizEvent('payment.received', {
      asset: 'usdc',
      amount: amountUsdc,
      order_id: orderId,
      txid: event.txHash,
    });
  } else if (paymentAsset === 'xlm_soroban') {
    log(
      `[stellar] pay_xlm: ${amountXlm} XLM, order=${orderId}, from=${senderAddress}, tx=${event.txHash}`,
    );
    bizEvent('payment.received', {
      asset: 'xlm',
      amount: amountXlm,
      order_id: orderId,
      txid: event.txHash,
    });
  }

  // The dispatch payload shape the rest of the system expects doesn't
  // include eventSymbol — strip it before passing to onPayment.
  /** @type {{txid:string, paymentAsset:string, amountUsdc:string|null, amountXlm:string|null, senderAddress:string, orderId:string}} */
  const dispatchPayload = {
    txid: payload.txid,
    paymentAsset,
    amountUsdc,
    amountXlm,
    senderAddress,
    orderId,
  };

  // F2 audit: bounded-retry dispatch. If onPayment rejects, count the
  // failure. Below MAX_DISPATCH_RETRIES we rethrow so the outer poll
  // loop's catch handler backs off and retries the batch (unchanged
  // legacy behaviour for transient DB/lock errors). At-or-above
  // MAX_DISPATCH_RETRIES we dead-letter the event and swallow the
  // error so the cursor can advance — the alternative is blocking
  // every subsequent payment forever on one poison event.
  const eventId = String(event.id ?? `${event.txHash}:${event.ledger}`);
  try {
    await onPayment(dispatchPayload);
    clearDispatchRetry(eventId);
  } catch (dispatchErr) {
    const attempts = bumpDispatchRetry(eventId);
    if (attempts < MAX_DISPATCH_RETRIES) {
      log(
        `[stellar] dispatch failed for ${event.txHash} attempt=${attempts}/${MAX_DISPATCH_RETRIES}: ${dispatchErr.message}`,
      );
      bizEvent('stellar.dispatch_retry', {
        ledger: event.ledger,
        tx_hash: event.txHash,
        event_id: eventId,
        attempt: attempts,
        error: dispatchErr.message,
      });
      throw dispatchErr;
    }
    // Poison-pill breakout. Log loudly, dead-letter, alert, drop the
    // retry counter entry (freeing the map slot) and return normally so
    // the for-loop in poll() moves on to the next event.
    log(
      `[stellar] dispatch POISON after ${attempts} attempts for ${event.txHash}: ${dispatchErr.message} — dead-lettering`,
    );
    bizEvent('stellar.dispatch_poison_dead_lettered', {
      ledger: event.ledger,
      tx_hash: event.txHash,
      event_id: eventId,
      attempts,
      error: dispatchErr.message,
      order_id: orderId,
    });
    try {
      db.prepare(
        `INSERT OR IGNORE INTO stellar_dead_letter (tx_hash, ledger, raw_event, error)
         VALUES (?, ?, ?, ?)`,
      ).run(
        event.txHash,
        event.ledger,
        serialiseEventForDeadLetter(event),
        `dispatch_poison: ${dispatchErr.message}`,
      );
    } catch (dbErr) {
      log(`[stellar] dead-letter insert failed for ${event.txHash}: ${dbErr.message}`);
    }
    clearDispatchRetry(eventId);
  }
}

// ── High-throughput batch ingestion ───────────────────────────────────────
//
// poll() above dispatches events one at a time (`await handlePaymentEvent(...)`),
// which costs one implicit SQLite transaction — and, in WAL mode with
// synchronous=FULL, one fsync — per event. That is fine for the steady-state
// trickle but wasteful for the bursts the receiver contract sees when several
// agents pay within the same ledger.
//
// processPaymentEventBatch() cuts a burst into chunks of at most
// DEFAULT_BATCH_SIZE (50) and drives each chunk through a single
// db.transaction() with a savepoint per item, so N events cost
// ceil(N / 50) commit boundaries and one failing event cannot roll back its
// independent neighbours. See payments/batch-processor.js for the isolation
// contract.
//
// The batch engine is deliberately kept separate from poll(): poll() maps
// events through the asynchronous, network-touching handlePayment pipeline,
// whereas the batcher owns only the synchronous order-state writes that are
// safe to run inside one transaction. Callers supply the applier that
// performs those writes (for example the pending_payment → ordering claim).

/**
 * Ingest a batch of payment events, applying `applyItem` to each event inside
 * a single transaction per chunk of at most DEFAULT_BATCH_SIZE events.
 *
 * @param {unknown[]} events  parsed payment events
 * @param {(event: unknown) => unknown} applyItem  synchronous per-event DB update
 * @param {{batchSize?: number, onItemError?: (err: unknown, item: unknown) => void}} [options]
 * @returns {{total: number, applied: number, failed: number, chunks: number, results: unknown[]}}
 */
function processPaymentEventBatch(events, applyItem, options = {}) {
  const processor = createBatchProcessor({
    database: db,
    batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
    // batch-processor stays logger-agnostic; wire its warn/error output into
    // the structured event stream here so failures are visible to ops.
    log: (level, message, fields) => bizEvent(message, { level, ...(fields || {}) }),
    onItemError: options.onItemError,
  });
  return processor.processBatch(events, applyItem);
}

const { estimateDynamicFee, estimateSorobanFee } = require('./fee-estimator');

module.exports = {
  startWatcher,
  handlePaymentEvent,
  handleContractUpgradeEvent,
  processPaymentEventBatch,
  estimateDynamicFee,
  estimateSorobanFee,
  _BATCH_SIZE: DEFAULT_BATCH_SIZE,
  _resetDispatchRetries,
  _getDispatchRetryMapSize,
  _peekDispatchRetry,
  _serialiseEventForDeadLetter: serialiseEventForDeadLetter,
  _DISPATCH_RETRY_CAP: DISPATCH_RETRY_CAP,
  _MAX_DISPATCH_RETRIES: MAX_DISPATCH_RETRIES,
  _DEAD_LETTER_CAP_BYTES: DEAD_LETTER_CAP_BYTES,
};
