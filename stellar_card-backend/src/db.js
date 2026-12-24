// @ts-check
const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'stellar_card.db');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
// F1-db (2026-04-16): busy_timeout gives concurrent writers time to wait
// for the lock instead of failing immediately with SQLITE_BUSY. WAL mode
// (set above) helps reads-during-writes but does NOT help writer-vs-writer
// contention. better-sqlite3's default is 0ms — meaning any concurrent
// write (a background job holding the lock while a route handler tries to
// INSERT, or vice versa) throws SQLITE_BUSY immediately and cascades to
// a 500. 5 seconds is generous for a single-node deployment where write
// transactions are sub-millisecond; it only matters under sustained
// concurrency (webhook retry + reconcile + order creation all in the
// same tick). The alternative — letting every transient lock contention
// surface as a user-visible 500 — is worse by a large margin.
db.pragma('busy_timeout = 5000');

db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id          TEXT PRIMARY KEY,
    status      TEXT NOT NULL DEFAULT 'pending_payment',
    amount_usdc TEXT NOT NULL,
    stellar_txid TEXT,
    ctx_order_id TEXT,
    claim_url   TEXT,
    challenge   TEXT,
    reward_url  TEXT,
    card_number TEXT,
    card_cvv    TEXT,
    card_expiry TEXT,
    card_brand  TEXT,
    error       TEXT,
    failure_count INTEGER NOT NULL DEFAULT 0,
    api_key_id  TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
    webhook_url TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS api_keys (
    id          TEXT PRIMARY KEY,
    key_hash    TEXT NOT NULL UNIQUE,
    label       TEXT,
    spend_limit_usdc TEXT,
    total_spent_usdc TEXT NOT NULL DEFAULT '0',
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS system_state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Idempotency keys: cache order creation responses for 24h so retried
  -- requests with the same key get the original response, not a duplicate order.
  -- request_fingerprint is SHA-256(canonical request body) — used to detect key reuse
  -- with a different body (which should return 409, not the cached response).
  CREATE TABLE IF NOT EXISTS idempotency_keys (
    key                  TEXT NOT NULL,
    api_key_id           TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    request_fingerprint  TEXT NOT NULL DEFAULT '',
    response_status      INTEGER NOT NULL,
    response_body        TEXT NOT NULL,
    created_at           TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (key, api_key_id)
  );

  -- Webhook delivery queue: failed webhook attempts are persisted here for retry.
  -- Max 3 attempts with exponential backoff (30s, 60s, 120s).
  CREATE TABLE IF NOT EXISTS webhook_queue (
    id           TEXT PRIMARY KEY,
    url          TEXT NOT NULL,
    payload      TEXT NOT NULL,
    secret       TEXT,
    attempts     INTEGER NOT NULL DEFAULT 0,
    next_attempt TEXT NOT NULL,
    last_error   TEXT,
    delivered    INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Unmatched payments: on-chain payments that arrived but could not be matched
  -- to a pending order (wrong/unknown order_id, wrong asset, duplicate, or post-expiry).
  -- These must be reviewed and refunded manually or by a reconciliation job.
  CREATE TABLE IF NOT EXISTS unmatched_payments (
    id              TEXT PRIMARY KEY,
    stellar_txid    TEXT NOT NULL,
    sender_address  TEXT,
    payment_asset   TEXT,
    amount_usdc     TEXT,
    amount_xlm      TEXT,
    claimed_order_id TEXT,
    reason          TEXT NOT NULL,
    refund_stellar_txid TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Indexes on columns present in the baseline schema
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_orders_status      ON orders(status);
  CREATE INDEX IF NOT EXISTS idx_orders_api_key_id  ON orders(api_key_id);
  CREATE INDEX IF NOT EXISTS idx_orders_created_at  ON orders(created_at);
  CREATE INDEX IF NOT EXISTS idx_orders_updated_at  ON orders(updated_at);
  CREATE INDEX IF NOT EXISTS idx_orders_stellar_txid ON orders(stellar_txid);
  CREATE INDEX IF NOT EXISTS idx_webhook_queue_next  ON webhook_queue(delivered, next_attempt);
`);

// ── Schema migrations ─────────────────────────────────────────────────────────
// Each migration is identified by a version number stored in system_state.
// Migrations are applied in order and are idempotent — safe to re-run.

db.exec(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version     INTEGER PRIMARY KEY,
    applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

function getSchemaVersion() {
  const row = /** @type {any} */ (
    db.prepare(`SELECT MAX(version) AS v FROM schema_migrations`).get()
  );
  return row?.v ?? 0;
}

// F2-db (2026-04-16): wrap the migration body + the schema_migrations
// INSERT in a single transaction. Pre-fix, `fn()` ran outside a
// transaction; if it threw partway through (corrupt data, disk full,
// a future non-idempotent transform), the INSERT into schema_migrations
// never ran but the DDL changes (CREATE TABLE, ALTER TABLE) had already
// committed to SQLite's autocommit. On restart, getSchemaVersion()
// still returned the previous version and the migration re-ran,
// potentially applying the non-idempotent transform a second time.
//
// All current migrations are idempotent (IF NOT EXISTS, caught ALTER
// TABLE), so partial-run is benign today. But any future migration
// with a DELETE + re-INSERT, a data-type conversion, or a backfill
// computation would not be safe. The transaction makes the guarantee
// explicit: either the migration AND the version marker both commit,
// or neither does and the restart re-runs the migration cleanly.
//
// Note: SQLite DDL statements (CREATE TABLE, ALTER TABLE) are
// transactional in SQLite (unlike most other databases), so the
// transaction correctly covers both the schema changes and the data
// changes in one atomic unit.
function applyMigration(version, fn) {
  if (getSchemaVersion() >= version) return;
  db.transaction(() => {
    fn();
    db.prepare(`INSERT INTO schema_migrations (version) VALUES (?)`).run(version);
  })();
}

// Migration 1: columns added to initial schema
applyMigration(1, () => {
  for (const sql of [
    `ALTER TABLE idempotency_keys ADD COLUMN request_fingerprint TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders ADD COLUMN payment_asset TEXT DEFAULT 'usdc'`,
    `ALTER TABLE api_keys ADD COLUMN key_prefix TEXT`,
    `ALTER TABLE orders ADD COLUMN payment_xlm_amount TEXT`,
    `ALTER TABLE orders ADD COLUMN sender_address TEXT`,
    `ALTER TABLE orders ADD COLUMN refund_stellar_txid TEXT`,
    `ALTER TABLE api_keys ADD COLUMN webhook_secret TEXT`,
    `ALTER TABLE api_keys ADD COLUMN default_webhook_url TEXT`,
    `ALTER TABLE api_keys ADD COLUMN wallet_public_key TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists — safe */
    }
  }
});

// Indexes on columns added by migration 1
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_api_keys_key_prefix ON api_keys(key_prefix);
`);

// Migration 2: policy engine — spend controls, approval flows, audit log
applyMigration(2, () => {
  // Policy controls on api_keys
  for (const sql of [
    `ALTER TABLE api_keys ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE api_keys ADD COLUMN policy_daily_limit_usdc TEXT`,
    `ALTER TABLE api_keys ADD COLUMN policy_single_tx_limit_usdc TEXT`,
    `ALTER TABLE api_keys ADD COLUMN policy_require_approval_above_usdc TEXT`,
    // JSON: {"start":"09:00","end":"17:00"} — 24h UTC times, null = no restriction
    `ALTER TABLE api_keys ADD COLUMN policy_allowed_hours TEXT`,
    // JSON: [1,2,3,4,5] — 0=Sun … 6=Sat, null = no restriction
    `ALTER TABLE api_keys ADD COLUMN policy_allowed_days TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }

  // Policy audit log — every decision logged here regardless of outcome
  db.exec(`
    CREATE TABLE IF NOT EXISTS policy_decisions (
      id          TEXT PRIMARY KEY,
      api_key_id  TEXT NOT NULL,
      order_id    TEXT,
      decision    TEXT NOT NULL,   -- 'approved' | 'blocked' | 'pending_approval'
      rule        TEXT NOT NULL,   -- which rule triggered, e.g. 'daily_limit_exceeded'
      reason      TEXT NOT NULL,
      amount_usdc TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_policy_decisions_api_key ON policy_decisions(api_key_id, created_at);

    -- Approval requests: transactions paused for human review
    CREATE TABLE IF NOT EXISTS approval_requests (
      id            TEXT PRIMARY KEY,
      api_key_id    TEXT NOT NULL,
      order_id      TEXT NOT NULL,
      amount_usdc   TEXT NOT NULL,
      agent_note    TEXT,          -- optional context from the agent
      status        TEXT NOT NULL DEFAULT 'pending',  -- 'pending'|'approved'|'rejected'|'expired'
      requested_at  TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at    TEXT NOT NULL, -- 2-hour window before auto-expiry
      decided_at    TEXT,
      decision_note TEXT           -- optional note from owner when deciding
    );
    CREATE INDEX IF NOT EXISTS idx_approval_requests_status    ON approval_requests(status, requested_at);
    CREATE INDEX IF NOT EXISTS idx_approval_requests_api_key   ON approval_requests(api_key_id);
    CREATE INDEX IF NOT EXISTS idx_approval_requests_order     ON approval_requests(order_id);
  `);
});

// Migration 3: user accounts, email auth codes, sessions
applyMigration(3, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,
      email         TEXT NOT NULL UNIQUE,
      role          TEXT NOT NULL DEFAULT 'user',   -- 'owner' | 'user'
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      last_login_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

    -- Single-use 6-digit codes for email login; expire after 15 minutes
    CREATE TABLE IF NOT EXISTS auth_codes (
      id          TEXT PRIMARY KEY,
      email       TEXT NOT NULL,
      code_hash   TEXT NOT NULL,
      expires_at  TEXT NOT NULL,
      used_at     TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_auth_codes_email ON auth_codes(email, expires_at);

    -- Session tokens; expire after 7 days
    CREATE TABLE IF NOT EXISTS sessions (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash  TEXT NOT NULL UNIQUE,
      expires_at  TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);
    CREATE INDEX IF NOT EXISTS idx_sessions_user  ON sessions(user_id);
  `);
});

// Migration 4: agent connection tracking
applyMigration(4, () => {
  try {
    db.prepare(`ALTER TABLE api_keys ADD COLUMN last_used_at TEXT`).run();
  } catch (_) {
    /* already exists */
  }
});

// Migration 5: overpayment tracking and fulfillment heartbeat
applyMigration(5, () => {
  for (const sql of [
    `ALTER TABLE orders ADD COLUMN excess_usdc TEXT`,
    `ALTER TABLE orders ADD COLUMN fulfillment_started_at TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }
});

// Migration 6: VCC payment proxy — store VCC job ID and payment instructions with each order
applyMigration(6, () => {
  for (const sql of [
    `ALTER TABLE orders ADD COLUMN vcc_job_id TEXT`,
    `ALTER TABLE orders ADD COLUMN vcc_payment_json TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }
  try {
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_vcc_job_id ON orders(vcc_job_id)`).run();
  } catch (_) {}
});

// Migration 7: multi-tenancy — each user gets a dashboard; api_keys scoped to a dashboard
applyMigration(7, () => {
  const { v4: uuidv4 } = require('uuid');

  db.exec(`
    CREATE TABLE IF NOT EXISTS dashboards (
      id               TEXT PRIMARY KEY,
      user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name             TEXT NOT NULL DEFAULT 'My Dashboard',
      spend_limit_usdc TEXT,
      frozen           INTEGER NOT NULL DEFAULT 0,
      created_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_dashboards_user_id ON dashboards(user_id);
  `);

  try {
    db.prepare(`ALTER TABLE api_keys ADD COLUMN dashboard_id TEXT REFERENCES dashboards(id)`).run();
  } catch (_) {}
  try {
    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_api_keys_dashboard_id ON api_keys(dashboard_id)`,
    ).run();
  } catch (_) {}

  // Create a dashboard for each existing user
  const existingUsers = /** @type {any[]} */ (db.prepare(`SELECT id, email FROM users`).all());
  for (const u of existingUsers) {
    const existing = db.prepare(`SELECT id FROM dashboards WHERE user_id = ?`).get(u.id);
    if (!existing) {
      const dashId = uuidv4();
      const name = u.email.split('@')[0].replace(/[<>&"']/g, '');
      db.prepare(`INSERT INTO dashboards (id, user_id, name) VALUES (?, ?, ?)`).run(
        dashId,
        u.id,
        name,
      );
    }
  }

  // Assign orphan api_keys to the owner's dashboard
  const owner = /** @type {any} */ (
    db.prepare(`SELECT id FROM users WHERE role = 'owner' LIMIT 1`).get()
  );
  if (owner) {
    const ownerDash = /** @type {any} */ (
      db.prepare(`SELECT id FROM dashboards WHERE user_id = ?`).get(owner.id)
    );
    if (ownerDash) {
      db.prepare(`UPDATE api_keys SET dashboard_id = ? WHERE dashboard_id IS NULL`).run(
        ownerDash.id,
      );
    }
  }
});

// Migration 8: add decided_by to approval_requests for audit trail (W-14)
applyMigration(8, () => {
  try {
    db.prepare(`ALTER TABLE approval_requests ADD COLUMN decided_by TEXT`).run();
  } catch (_) {}
});

// Migration 9: sandbox mode, per-key rate limits, time-limited keys, order metadata
applyMigration(9, () => {
  for (const sql of [
    `ALTER TABLE api_keys ADD COLUMN mode TEXT NOT NULL DEFAULT 'live'`,
    `ALTER TABLE api_keys ADD COLUMN rate_limit_rpm INTEGER`,
    `ALTER TABLE api_keys ADD COLUMN expires_at TEXT`,
    `ALTER TABLE orders ADD COLUMN metadata TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }
});

// Migration 10: stuck-ordering recovery — track whether the CTX XLM payment has
// been sent so the reconciler doesn't double-pay after a mid-flight crash, and
// a heartbeat column so the watchdog can distinguish "just started" from "hung".
applyMigration(10, () => {
  for (const sql of [
    `ALTER TABLE orders ADD COLUMN xlm_sent_at TEXT`,
    `ALTER TABLE orders ADD COLUMN vcc_notified_at TEXT`,
    `ALTER TABLE orders ADD COLUMN fulfillment_attempt INTEGER NOT NULL DEFAULT 0`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }

  // Backfill: any existing order sitting in status='ordering' predates the
  // reconciler's checkpoint columns. Without a backfill the reconciler would
  // treat every such order as "xlm_sent_at IS NULL" and retry payCtxOrder,
  // which could double-pay rows that had already paid CTX successfully.
  //
  // Policy: if the row has a vcc_job_id it almost certainly got past
  // getInvoice, and since handlePayment sends XLM immediately after storing
  // vcc_job_id, we assume both xlm_sent_at and vcc_notified_at should be
  // the row's last updated_at. The reconciler then sees "all checkpoints
  // filled" and doesn't touch the row at all — recoverStuckOrders polls vcc
  // separately for the terminal delivery, which is the correct recovery
  // path for pre-existing stuck orders.
  //
  // Rows with NO vcc_job_id are left alone so the reconciler runs them
  // through the full pipeline from scratch (idempotent on vcc's side).
  try {
    db.prepare(
      `
      UPDATE orders
      SET xlm_sent_at = COALESCE(xlm_sent_at, updated_at),
          vcc_notified_at = COALESCE(vcc_notified_at, updated_at)
      WHERE status = 'ordering' AND vcc_job_id IS NOT NULL
    `,
    ).run();
  } catch (_) {
    /* nothing to backfill */
  }
});

// Migration 11: end-to-end request correlation. `orders.request_id` is the
// immutable trace id set when the order is first created; it's propagated
// through the vcc dispatch and callback paths so every log line across both
// services can be joined back to a single request. Audit finding C-1.
applyMigration(11, () => {
  for (const sql of [`ALTER TABLE orders ADD COLUMN request_id TEXT`]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }
});

// Migration 12: admin action audit log. Every destructive op on /admin/*
// (approve, reject, refund, unfreeze, key create/revoke, dashboard edit)
// records a row here so ops can replay operator decisions. Audit A-17.
applyMigration(12, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_actions (
      id           TEXT PRIMARY KEY,
      actor_email  TEXT NOT NULL,
      action       TEXT NOT NULL,       -- 'approve_order', 'refund_order', etc.
      target_type  TEXT NOT NULL,       -- 'order' | 'api_key' | 'dashboard' | 'system'
      target_id    TEXT,
      metadata     TEXT,                -- JSON blob of action-specific context
      ip           TEXT,
      request_id   TEXT,                -- correlation to the original HTTP request
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_admin_actions_actor ON admin_actions(actor_email, created_at);
    CREATE INDEX IF NOT EXISTS idx_admin_actions_target ON admin_actions(target_type, target_id);
    CREATE INDEX IF NOT EXISTS idx_admin_actions_created ON admin_actions(created_at);
  `);
});

// Migration 13: per-job callback nonce. Each invoice dispatch generates a
// unique nonce that's stored on the order AND sent to vcc. The nonce is
// included in the HMAC signing payload so even if VCC_CALLBACK_SECRET leaks,
// an attacker can't forge a callback without the per-order nonce. Audit C-3.
applyMigration(13, () => {
  for (const sql of [`ALTER TABLE orders ADD COLUMN callback_nonce TEXT`]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }
});

// Migration 14: live agent setup state. Drives the real-time "onboarding
// status" pill in the admin + user dashboards. Agents report transitions
// via POST /v1/agent/status; the backend also derives 'active' once the
// first order is delivered, so agents that never report at all still
// land in the right bucket once they make their first purchase.
//
//   minted            → key created, no API call yet (derived: last_used_at IS NULL)
//   initializing      → agent is spinning up, creating wallet
//   awaiting_funding  → wallet created, address reported, balance not yet seen
//   active            → first delivered order exists (derived)
//
// 'minted' and 'active' are computed at read time so they never drift
// out of sync; the stored column only holds the explicitly-reported
// transient states ('initializing' and 'awaiting_funding').
applyMigration(14, () => {
  for (const sql of [
    `ALTER TABLE api_keys ADD COLUMN agent_state TEXT`,
    `ALTER TABLE api_keys ADD COLUMN agent_state_at TEXT`,
    `ALTER TABLE api_keys ADD COLUMN agent_state_detail TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }
});

// Migration 15: one-time claim codes for agent onboarding.
//
// An operator mints a new api_key in the dashboard. Instead of pasting
// the raw api_key into the agent's conversation context (where it
// lives forever in the transcript / LLM logs / model memory), the
// dashboard mints a one-time claim code and only shows that in the
// "Send this to your new agent" snippet.
//
// The agent runs `npx stellar_card onboard --claim <code>`. The CLI hits
// POST /v1/agent/claim, the backend validates the code (exists, not
// used, not expired), atomically marks it used, and returns the raw
// api_key to the agent over HTTPS. The agent writes it to a local
// config file (~/.stellar_card/config.json) and the SDK loads from there.
//
// Net effect: the raw api_key never enters the conversation transcript.
// Worst-case leak of the snippet = leak of a one-time 10-minute claim
// code, which is dead the moment the agent uses it. Revoke-from-dashboard
// remains the recovery path if the agent's machine itself is compromised.
applyMigration(15, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_claims (
      id                TEXT PRIMARY KEY,
      code              TEXT NOT NULL UNIQUE,
      api_key_id        TEXT NOT NULL,
      -- Sealed via lib/secret-box (AES-256-GCM with CARDS402_SECRET_BOX_KEY).
      -- Contains the raw 'stellar_card_...' api key so the claim endpoint can
      -- return it exactly once. DB dump alone doesn't leak the key, because
      -- the sealing key lives in the env.
      sealed_payload    TEXT NOT NULL,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at        TEXT NOT NULL,
      used_at           TEXT,
      claimed_ip        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_claims_code ON agent_claims(code);
    CREATE INDEX IF NOT EXISTS idx_agent_claims_api_key ON agent_claims(api_key_id);
  `);
});

// Migration 16: audit_log table. Every mutating dashboard action emits a
// row so operators can reconstruct "who did what when". The details
// column is JSON for forward-compatibility — new actions don't require
// a schema change.
applyMigration(16, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      dashboard_id    TEXT NOT NULL,
      actor_user_id   TEXT,
      actor_email     TEXT NOT NULL,
      actor_role      TEXT NOT NULL,
      action          TEXT NOT NULL,
      resource_type   TEXT,
      resource_id     TEXT,
      details         TEXT,
      ip              TEXT,
      user_agent      TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_audit_log_dashboard  ON audit_log(dashboard_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_action     ON audit_log(action, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_actor      ON audit_log(actor_email, created_at DESC);
  `);
});

// Migration 17: alert_rules + alert_firings. The evaluator runs against
// each rule every 60s (see lib/alerts/evaluator.js). When a rule trips,
// we append a row to alert_firings and fire the Discord webhook. Rules
// are per-dashboard so team members can tune them independently.
applyMigration(17, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS alert_rules (
      id              TEXT PRIMARY KEY,
      dashboard_id    TEXT NOT NULL,
      name            TEXT NOT NULL,
      kind            TEXT NOT NULL,
      config          TEXT NOT NULL DEFAULT '{}',
      enabled         INTEGER NOT NULL DEFAULT 1,
      snoozed_until   TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_alert_rules_dashboard ON alert_rules(dashboard_id, enabled);
    CREATE TABLE IF NOT EXISTS alert_firings (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_id         TEXT NOT NULL,
      dashboard_id    TEXT NOT NULL,
      fired_at        TEXT NOT NULL DEFAULT (datetime('now')),
      context         TEXT,
      notified        INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_alert_firings_rule  ON alert_firings(rule_id, fired_at DESC);
    CREATE INDEX IF NOT EXISTS idx_alert_firings_dash  ON alert_firings(dashboard_id, fired_at DESC);
  `);
});

// Migration 18: webhook_deliveries log. Every outbound webhook we send
// (fulfillment callbacks, test payloads) gets a row with the full
// request body, response code, latency, and signing. Retained 30 days.
applyMigration(18, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      dashboard_id    TEXT NOT NULL,
      api_key_id      TEXT,
      url             TEXT NOT NULL,
      method          TEXT NOT NULL DEFAULT 'POST',
      request_body    TEXT,
      response_status INTEGER,
      response_body   TEXT,
      latency_ms      INTEGER,
      error           TEXT,
      signature       TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_dash ON webhook_deliveries(dashboard_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_key  ON webhook_deliveries(api_key_id, created_at DESC);
  `);
});

// Migration 19: per-rule notification channels. A user-level alert
// rule notifies the configured email and/or webhook URL when it fires;
// system-level rules still go to the operator Discord webhook by
// default but can override via the same columns.
applyMigration(19, () => {
  for (const sql of [
    `ALTER TABLE alert_rules ADD COLUMN notify_email TEXT`,
    `ALTER TABLE alert_rules ADD COLUMN notify_webhook_url TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists — safe */
    }
  }
});

// Migration 20: expected on-chain payment amounts per order.
//
// orders.amount_usdc is the USDC face value (what we charge).
// expected_xlm_amount is the XLM we quoted to the agent at order-creation
// time for the pay_xlm path. handlePayment compares the on-chain event
// amount against these values and rejects mismatches to unmatched_payments
// so the treasury can't be drained by a tiny pay_xlm/pay_usdc event
// against a real pending_payment order (adversarial audit finding F0).
applyMigration(20, () => {
  for (const sql of [`ALTER TABLE orders ADD COLUMN expected_xlm_amount TEXT`]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }
});

// Migration 21: per-code verify attempt counter for /auth/verify brute-force
// protection. Adversarial audit F3: before this, /auth/verify had no
// per-email failed-attempt tracking, so a 6-digit code could be guessed
// across 10^6 attempts with nothing to stop it. Failed verifies increment
// failed_attempts on every active code for the email; once any code
// crosses the lockout threshold, all active codes for that email are
// invalidated, forcing a fresh /auth/login.
applyMigration(21, () => {
  for (const sql of [
    `ALTER TABLE auth_codes ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }
});

// Migration 22: per-order vcc callback secret. Adversarial audit F2:
// previously every vcc job shared process.env.VCC_CALLBACK_SECRET, so a
// single secret leak could forge callbacks for every past and future
// order. Now getInvoice generates a fresh random secret per order, seals
// it via secret-box, stores it here, and ships it to vcc as the per-job
// callback_secret. The vcc-callback handler reads this column for the
// matching order before verifying signatures, so a leaked env secret no
// longer compromises any order that has its own secret.
applyMigration(22, () => {
  for (const sql of [`ALTER TABLE orders ADD COLUMN callback_secret TEXT`]) {
    try {
      db.prepare(sql).run();
    } catch (_) {
      /* column already exists */
    }
  }
});

// Migration 23: stellar watcher dead-letter table. Before this, any
// exception thrown inside handlePaymentEvent (malformed XDR, bad topic,
// BigInt coercion crash) was caught and logged to stderr only — the
// watcher then advanced its cursor past the offending ledger and the
// payment was lost forever with no audit trail. Now parse failures are
// persisted here for forensic recovery, emitted as a bizEvent for the
// metrics pipeline, and surfaced on /status so ops can see the count
// without SSHing the box.
//
// Dispatch failures (onPayment throws) are handled separately — they
// rethrow out of handlePaymentEvent so the outer poll() loop backs off
// and retries the batch, letting transient DB errors self-heal.
applyMigration(23, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stellar_dead_letter (
      tx_hash     TEXT PRIMARY KEY,
      ledger      INTEGER NOT NULL,
      raw_event   TEXT NOT NULL,
      error       TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_stellar_dead_letter_created_at
      ON stellar_dead_letter(created_at);
  `);
});

// Migration 24: composite + partial indexes for hot query paths that
// are single-column-indexed today. Flagged by a DB index-coverage audit —
// none of these are biting in pilot volumes, but at a few hundred
// thousand orders they'd turn hot user-triggered queries into full
// table scans. Cheap to ship now while the tables are small (creating
// an index on a 30-row table is instant) and much cheaper than
// fighting a production regression later.
//
// Each index is motivated by a specific query shape below:
//
//   idx_orders_api_key_status
//     Serves the spend-limit check in api/orders.js and the in-flight
//     sum in policy.js:
//       SELECT SUM(CAST(amount_usdc AS REAL)) FROM orders
//       WHERE api_key_id = ? AND status IN ('pending_payment', ...)
//     Single-column idx_orders_api_key_id lets SQLite narrow to the
//     key then scans every row to filter by status. The composite
//     lets it jump straight to the (key, status) tuples.
//
//   idx_orders_api_key_created_at
//     Serves policy.js daily spend limit check:
//       SELECT SUM(...) FROM orders
//       WHERE api_key_id = ? AND date(created_at) = date('now')
//     and the dashboard.js "orders created in the last N days"
//     pattern used by analytics + stats surfaces. Without this,
//     every daily-limit check scans every order that key has
//     ever created.
//
//   idx_unmatched_payments_pending  (PARTIAL INDEX)
//     The unmatched_payments table had NO indexes at all beyond the
//     PRIMARY KEY. A partial index on the pending-refund subset keeps
//     the index tiny (only rows awaiting refund are included) and
//     makes the background "poll unmatched rows that still need a
//     refund" sweep O(pending) instead of O(all).
//
//   idx_unmatched_payments_created_at
//     General chronological listing used by the platform router's
//     /unmatched-payments endpoint.
applyMigration(24, () => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_orders_api_key_status
      ON orders(api_key_id, status);
    CREATE INDEX IF NOT EXISTS idx_orders_api_key_created_at
      ON orders(api_key_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_unmatched_payments_pending
      ON unmatched_payments(created_at)
      WHERE refund_stellar_txid IS NULL;
    CREATE INDEX IF NOT EXISTS idx_unmatched_payments_created_at
      ON unmatched_payments(created_at);
  `);
});

// Migration 25: ctx_stellar_txid column. Adversarial audit F1-jobs
// (2026-04-15) — outbound CTX payments that throw with
// stellarStatus='unknown' or 'applied_failed' (the tx MAY have landed
// during a lost-response window) had no place to persist the
// pre-computed envelope hash on the orders row. The payment-handler's
// first-pass catch was auto-scheduling a refund, and the reconciler
// was auto-retrying payCtxOrder, both of which can double-spend
// treasury if the original tx actually landed.
//
// This column stores the outbound CTX tx hash on both successful
// sends (forensic) and ambiguous failures (park marker). The
// reconciler's retry query filters `ctx_stellar_txid IS NULL` so a
// parked row never gets retried until an operator manually verifies
// on-chain and clears the column.
applyMigration(25, () => {
  // Idempotent ALTER — SQLite doesn't support IF NOT EXISTS on ADD
  // COLUMN, so the try/catch handles repeat runs.
  try {
    db.exec(`ALTER TABLE orders ADD COLUMN ctx_stellar_txid TEXT`);
  } catch (err) {
    if (!/duplicate column name/.test(/** @type {Error} */ (err)?.message || '')) throw err;
  }
});

// Audit A-5: post-migration sanity check. If a newer release has rolled
// through here and bumped the on-disk schema beyond what this binary
// knows about, fail hard instead of running against a schema we don't
// understand. Forward-drift is the dangerous case (older code missing
// columns still in the write path); backward-drift (current code expects
// a column that doesn't exist yet) manifests as a SQLite error on the
// first query.
//
// Migration 26: per-order margin tracking. Stores the actual CTX
// invoice amount (in XLM) and the XLM/USD rate at settlement time so
// the platform dashboard can compute real per-order margins instead of
// estimating from a hardcoded discount percentage. The effective
// discount varies by upstream provider and product; capturing the
// actual numbers means margin reporting automatically reflects changes
// in CTX's pricing without a code deploy.
applyMigration(26, () => {
  for (const sql of [
    // The XLM amount CTX invoiced for this order, parsed from the
    // payment_url. NULL for pre-migration orders (use estimate).
    `ALTER TABLE orders ADD COLUMN ctx_invoice_xlm TEXT`,
    // XLM/USD spot rate at the time we paid CTX. Lets the dashboard
    // convert ctx_invoice_xlm to USD for margin = revenue - cost.
    `ALTER TABLE orders ADD COLUMN settlement_xlm_usd_rate TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (err) {
      if (!/duplicate column name/.test(/** @type {Error} */ (err)?.message || '')) throw err;
    }
  }
});

// Migration 27: track the API surface that originated each order.
//   'v1_orders' (default) → classic POST /v1/orders + event-watcher path
//   'mpp'                 → MPP 402-challenge/retry path (phased rollout)
// Platform dashboards can break revenue/conversion down by source without
// joining through mpp_challenges. All existing rows get 'v1_orders' via
// the default, so this migration is a pure add — no backfill needed.
applyMigration(27, () => {
  try {
    db.prepare(`ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT 'v1_orders'`).run();
  } catch (err) {
    if (!/duplicate column name/.test(/** @type {Error} */ (err)?.message || '')) throw err;
  }
});

// Migration 28: MPP (Machine Payments Protocol) groundwork.
//   - mpp_challenges: short-lived pre-order rows that pair an unauthenticated
//     GET /v1/cards/:product/:amount with the Stellar tx that pays for it.
//     Bounded TTL + nightly sweep so an unauthenticated endpoint can't
//     bloat the table.
//   - orders.mpp_challenge_id: FK-style column (soft — SQLite ALTER can't
//     add a FK cleanly) binding an MPP-sourced order to its challenge.
//   - mpp_receipt_id: stable alias for the 202+Location flow so clients
//     can poll a short URL instead of the opaque order id.
//   - seed row api_keys('mpp-anonymous', disabled): satisfies the existing
//     orders.api_key_id FK on MPP-sourced orders without perverting the
//     auth table. enabled=0 means it can never be used for X-Api-Key auth.
applyMigration(28, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mpp_challenges (
      id                 TEXT PRIMARY KEY,
      resource_path      TEXT NOT NULL,
      amount_usdc        TEXT NOT NULL,
      order_id           TEXT,
      client_ip          TEXT,
      created_at         TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at         TEXT NOT NULL,
      redeemed_at        TEXT,
      redeemed_tx_hash   TEXT,
      FOREIGN KEY (order_id) REFERENCES orders(id)
    );
    CREATE INDEX IF NOT EXISTS idx_mpp_challenges_expires
      ON mpp_challenges(expires_at)
      WHERE redeemed_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mpp_challenges_tx_hash
      ON mpp_challenges(redeemed_tx_hash)
      WHERE redeemed_tx_hash IS NOT NULL;
  `);

  for (const sql of [
    `ALTER TABLE orders ADD COLUMN mpp_challenge_id TEXT`,
    `ALTER TABLE orders ADD COLUMN mpp_receipt_id TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (err) {
      if (!/duplicate column name/.test(/** @type {Error} */ (err)?.message || '')) throw err;
    }
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_mpp_challenge_id
      ON orders(mpp_challenge_id)
      WHERE mpp_challenge_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_mpp_receipt_id
      ON orders(mpp_receipt_id)
      WHERE mpp_receipt_id IS NOT NULL;
  `);

  // Seed the anonymous api_key row. Key-hash is a sentinel value that
  // can never be produced by bcrypt (bcrypt hashes start with $2), so
  // no X-Api-Key input can ever match it. enabled=0 is belt-and-braces:
  // even if a code change accidentally compared against this row, the
  // auth middleware rejects disabled keys.
  db.prepare(
    `INSERT OR IGNORE INTO api_keys (id, key_hash, label, enabled, key_prefix, mode)
     VALUES ('mpp-anonymous', 'mpp-anonymous-sentinel-no-hash', 'MPP anonymous', 0, 'mpp_', 'live')`,
  ).run();
});

// Migration 29: store the quoted XLM amount on the challenge row.
// Without this, the retry handler re-quotes XLM at verification time,
// and any price drift between challenge issuance and the client's
// retry causes the on-chain amount to mismatch what the verifier
// expects — the client paid what the challenge quoted but the server
// now expects a different number. Snapshotting the quote at challenge
// creation time is the fix.
applyMigration(29, () => {
  try {
    db.prepare(`ALTER TABLE mpp_challenges ADD COLUMN amount_xlm TEXT`).run();
  } catch (err) {
    if (!/duplicate column name/.test(/** @type {Error} */ (err)?.message || '')) throw err;
  }
});

// Migration 30: composite index for the GET /v1/orders `since_updated_at`
// poll shape (Part 4 of the list-orders optimization):
//   SELECT id, status, amount_usdc, payment_asset, created_at, updated_at
//   FROM orders
//   WHERE api_key_id = ? AND updated_at >= ?
//   ORDER BY created_at DESC LIMIT ? OFFSET ?
// Pre-migration, EXPLAIN QUERY PLAN showed this shape resolving the
// api_key_id equality through idx_orders_api_key_created_at and then
// scanning every order the key has ever created to apply the updated_at
// filter — each `since_updated_at` poll cost O(key history) instead of
// O(new rows). Agents poll this filter to pick up status transitions
// (ordering → delivered/failed) without re-fetching full history, so
// the scan cost landed on the hottest polling path. The composite lets
// the planner range-scan (api_key_id, updated_at) directly. Same
// IF NOT EXISTS idiom as migration 24 — safe to re-run.
applyMigration(30, () => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_orders_api_key_updated_at
      ON orders(api_key_id, updated_at);
  `);
});

// Migration 31: composite index for the status-filtered order list.
//
// GET /v1/orders (src/api/orders.js) filters on api_key_id, optionally on
// status, and orders by created_at DESC. Migrations 1 and 24 left the
// planner with two single-purpose indexes and nothing that serves all
// three at once:
//
//   idx_orders_api_key_status    (api_key_id, status)
//   idx_orders_api_key_created_at(api_key_id, created_at)
//
// Neither can satisfy the ORDER BY once `status = ?` is present, so
// SQLite walks the created_at index for the whole key and re-checks
// status per row. That is O(rows for this key) whenever the ordering
// index is chosen, and O(matching rows) with a temp B-tree sort when the
// status index is. Neither is bounded by the page size, which is the
// whole point of a LIMIT.
//
// The composite fixes it: an equality on api_key_id and status followed
// by created_at DESC means the seek lands directly on the first matching
// row and the index yields rows already in order, so the cost is
// O(log n + limit) instead of O(matching rows).
//
// Measured on 300k orders across 5 api keys with a realistic status
// distribution (~60% pending_payment, 25% delivered, rest spread):
//
//   status + OFFSET 20000   18.7 ms -> 1.6 ms   (11.5x)
//   status, first page       0.10 ms -> 0.09 ms
//   no status filter         0.08 ms -> 0.08 ms   (unchanged, unaffected)
//
// Deliberately NOT included, having measured each and found it not
// worth the write amplification on the hottest table in the schema:
//
//   (api_key_id, updated_at)          For `since_updated_at` with no
//                                     status filter this is 2.5x faster
//                                     *if* the planner has stats — but
//                                     nothing in this codebase ever runs
//                                     ANALYZE or PRAGMA optimize, so
//                                     sqlite_stat1 does not exist in a
//                                     real deployment. Without stats the
//                                     planner picks it and sorts a large
//                                     range through a temp B-tree where
//                                     it previously walked the created_at
//                                     index and stopped at 20 rows:
//                                     0.08 ms -> 0.78 ms. A regression,
//                                     not a win.
//
//   trailing amount_usdc / payment_asset / updated_at columns
//                                     A covering variant measured within
//                                     noise of the minimal one (1.75 ms
//                                     vs 1.70 ms on the deep page). An
//                                     index column after the ORDER BY
//                                     key cannot narrow anything, and
//                                     `updated_at` after `created_at` is
//                                     unusable as a range because
//                                     SQLite applies only one range
//                                     constraint per index.
applyMigration(31, () => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_orders_list_status
      ON orders(api_key_id, status, created_at DESC);
  `);
});

// Migration 32: assert foreign key enforcement is active and record it in
// schema_migrations so the enforcement guarantee is part of the auditable
// migration history.
//
// `PRAGMA foreign_keys = ON` is already executed at connection open time
// (line 9 of this file), but SQLite's foreign-key enforcement is a
// per-connection runtime setting — it is NOT stored in the database file
// itself and must be re-applied on every new connection. Recording it
// here makes the intent explicit and lets tests confirm the pragma is set
// before any DML runs.
//
// New databases created from this schema version forward will also have
// REFERENCES clauses on orders.api_key_id (ON DELETE SET NULL) and
// idempotency_keys.api_key_id (ON DELETE CASCADE), giving SQLite the FK
// metadata it needs to enforce them. Existing databases benefit from the
// per-connection pragma immediately without any structural change, since
// SQLite enforces FK constraints based on the pragma state, not on
// whether a REFERENCES clause was present at CREATE TABLE time.
applyMigration(32, () => {
  // Confirm the pragma is active on this connection. This is a no-op
  // if already set, but makes the migration self-documenting.
  db.pragma('foreign_keys = ON');
  const fkState = db.pragma('foreign_keys', { simple: true });
  if (fkState !== 1) {
    throw new Error('[db] Migration 32: failed to enable foreign_keys pragma');
  }
});

// Migration 35: virtual card lifecycle + velocity tracking.
//
// Supports three related features:
//
//   1. Card spend velocity rate limiter (policy.js). Every successful
//      card issuance appends a row to card_velocity_events. The limiter
//      counts rows for an api_key inside a sliding window and rejects
//      issuance once the threshold is crossed. The composite index on
//      (api_key_id, created_at) makes the window count an index range
//      scan instead of a table scan.
//
//   2. Hourly balance sync job (jobs.js). remaining_balance and
//      settled_spend are refreshed from the upstream VCC provider for
//      active cards created within the past 30 days. The partial index
//      on (status, created_at) keeps that sweep bounded to the active
//      subset.
//
//   3. Freeze / terminate API routes (api/orders.js). Cards carry a
//      lifecycle status plus terminated_at so terminated cards can be
//      permanently barred from reveal calls.
//
// All ALTERs are wrapped in try/catch for duplicate-column idempotency,
// matching the pattern used by migrations 25-34.
applyMigration(35, () => {
  for (const sql of [
    // Lifecycle: 'active' | 'frozen' | 'terminated'
    `ALTER TABLE orders ADD COLUMN card_status TEXT NOT NULL DEFAULT 'active'`,
    `ALTER TABLE orders ADD COLUMN frozen_at TEXT`,
    `ALTER TABLE orders ADD COLUMN terminated_at TEXT`,
    // Balance sync columns — decimal strings, same convention as
    // amount_usdc / total_spent_usdc elsewhere in this schema.
    `ALTER TABLE orders ADD COLUMN remaining_balance TEXT`,
    `ALTER TABLE orders ADD COLUMN settled_spend TEXT`,
    `ALTER TABLE orders ADD COLUMN balance_synced_at TEXT`,
  ]) {
    try {
      db.prepare(sql).run();
    } catch (err) {
      if (!/duplicate column name/.test(/** @type {Error} */ (err)?.message || '')) throw err;
    }
  }

  db.exec(`
    -- Sliding-window velocity lookups: COUNT(*) WHERE api_key_id = ?
    -- AND created_at >= ? resolves entirely from this index.
    CREATE TABLE IF NOT EXISTS card_velocity_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      api_key_id  TEXT NOT NULL,
      order_id    TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_card_velocity_api_key_created
      ON card_velocity_events(api_key_id, created_at);

    -- Balance sync sweep: active cards created in the last 30 days.
    CREATE INDEX IF NOT EXISTS idx_orders_card_status_created
      ON orders(card_status, created_at)
      WHERE card_number IS NOT NULL;
  `);
});

// Migration 36: per-key permission scopes (#629). NULL means a legacy key
// that keeps full access; see src/lib/api-key-scopes.js.
applyMigration(36, () => {
  const cols = /** @type {any[]} */ (db.prepare(`PRAGMA table_info(api_keys)`).all());
  if (!cols.some((c) => c.name === 'scopes')) {
    db.prepare(`ALTER TABLE api_keys ADD COLUMN scopes TEXT`).run();
  }
});

// EXPECTED_SCHEMA_VERSION must match the last `applyMigration(N)` call
// above. Bump it in lock-step with any new migration.
const EXPECTED_SCHEMA_VERSION = 36;
const actualVersion = getSchemaVersion();
if (actualVersion > EXPECTED_SCHEMA_VERSION) {
  console.error(
    `[db] schema version mismatch: code expects ${EXPECTED_SCHEMA_VERSION}, ` +
      `database is at ${actualVersion}. Refusing to start — you are running ` +
      `an older binary against a newer database. Roll forward the binary or ` +
      `restore the DB from a pre-migration backup.`,
  );
  process.exit(1);
}

// Seed default system state
const frozen = db.prepare(`SELECT value FROM system_state WHERE key = 'frozen'`).get();
if (!frozen) {
  db.prepare(`INSERT INTO system_state (key, value) VALUES ('frozen', '0')`).run();
}
const consecutiveFailures = db
  .prepare(`SELECT value FROM system_state WHERE key = 'consecutive_failures'`)
  .get();
if (!consecutiveFailures) {
  db.prepare(`INSERT INTO system_state (key, value) VALUES ('consecutive_failures', '0')`).run();
}

/**
 * Optimized database query helper for listing orders (Part 3).
 * Utilizes composite indexes (idx_orders_list_status, idx_orders_api_key_updated_at)
 * to bound performance to O(log N + limit).
 *
 * @param {Object} opts
 * @param {string} opts.apiKeyId - Required API key identifier
 * @param {string} [opts.status] - Optional status filter
 * @param {string} [opts.sinceCreatedAt] - Optional ISO timestamp filter for created_at
 * @param {string} [opts.sinceUpdatedAt] - Optional ISO timestamp filter for updated_at
 * @param {number} [opts.limit=50] - Result limit (max 200)
 * @param {number} [opts.offset=0] - Result offset
 * @returns {Array<Object>} List of matching order records
 */
function listOrders({
  apiKeyId,
  status,
  sinceCreatedAt,
  sinceUpdatedAt,
  limit = 50,
  offset = 0,
} = {}) {
  if (!apiKeyId) {
    throw new TypeError('listOrders: apiKeyId is required');
  }
  const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
  const safeOffset = Math.max(0, Number(offset) || 0);

  let query = `SELECT id, status, amount_usdc, payment_asset, created_at, updated_at FROM orders WHERE api_key_id = ?`;
  const params = [apiKeyId];

  if (status) {
    query += ` AND status = ?`;
    params.push(status);
  }
  if (sinceCreatedAt) {
    query += ` AND created_at >= ?`;
    params.push(sinceCreatedAt);
  }
  if (sinceUpdatedAt) {
    query += ` AND updated_at >= ?`;
    params.push(sinceUpdatedAt);
  }
  query += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(safeLimit, safeOffset);

  return db.prepare(query).all(...params);
}

/**
 * Testing hook / query planner diagnostic for listOrders (Part 3).
 *
 * @param {Object} opts - Same options as listOrders
 * @returns {Array<{id: number, parent: number, notused: number, detail: string}>} SQLite query plan explain details
 */
function explainListOrdersPlan(opts = {}) {
  const apiKeyId = opts.apiKeyId || 'placeholder_key';
  const status = opts.status;
  const sinceCreatedAt = opts.sinceCreatedAt;
  const sinceUpdatedAt = opts.sinceUpdatedAt;
  const limit = opts.limit || 50;
  const offset = opts.offset || 0;

  let query = `SELECT id, status, amount_usdc, payment_asset, created_at, updated_at FROM orders WHERE api_key_id = ?`;
  const params = [apiKeyId];

  if (status) {
    query += ` AND status = ?`;
    params.push(status);
  }
  if (sinceCreatedAt) {
    query += ` AND created_at >= ?`;
    params.push(sinceCreatedAt);
  }
  if (sinceUpdatedAt) {
    query += ` AND updated_at >= ?`;
    params.push(sinceUpdatedAt);
  }
  query += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  return db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params);
}

// Migration 33: daily_stats table for nightly order volume and revenue summary.
//
// The nightly job in jobs.js (runDailyStats) aggregates delivered orders by
// calendar date (UTC) and caches the results here so dashboard queries are
// O(1) lookups rather than full-table scans. The PRIMARY KEY on `date` makes
// every INSERT OR REPLACE idempotent — re-running the job for the same date
// overwrites the previous result without leaving duplicates.
applyMigration(33, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_stats (
      date            TEXT PRIMARY KEY,  -- ISO date, e.g. '2026-11-22'
      total_orders    INTEGER NOT NULL DEFAULT 0,
      total_volume    TEXT NOT NULL DEFAULT '0',  -- USDC as decimal string
      total_fees      TEXT NOT NULL DEFAULT '0',  -- USDC as decimal string
      computed_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_daily_stats_date ON daily_stats(date DESC);
  `);
});

// Migration 34: webhook event subscription filter per api key.
//
// Agents may now subscribe only to specific event types (e.g. only
// order.fulfilled and order.failed) instead of receiving all events.
// The column stores a JSON array of event-type strings, or NULL / '*'
// to mean "all events" (the previous and default behaviour).
applyMigration(34, () => {
  try {
    db.prepare(
      `ALTER TABLE api_keys ADD COLUMN webhook_event_filter TEXT`,
    ).run();
  } catch (e) {
    if (!e.message.includes('duplicate column')) throw e;
  }
});

// Migration 35: composite indexes on orders for status+created_at and
// agent_id+created_at (#987).
//
// The existing single-column idx_orders_status and idx_orders_created_at
// indexes cover point lookups and full-range scans individually, but
// dashboard queries that filter by status AND sort/range by created_at
// cannot satisfy both predicates from one b-tree pass. A composite index
// on (status, created_at) lets the planner seek directly to the matching
// status prefix and scan only the relevant created_at range — O(log N +
// matching rows) rather than O(matching status rows) for the sort step.
//
// Similarly, queries that group or filter by agent_id and then sort by
// created_at benefit from (agent_id, created_at): without it the planner
// scans all orders for the agent and then sorts.
//
// IF NOT EXISTS makes this safe to re-run on databases that already have
// the index (e.g. ones populated by a future migration that adds it
// directly to the CREATE TABLE statement).
applyMigration(35, () => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_orders_agent_created  ON orders(agent_id, created_at);
  `);
});

// Migration 36: daily summary metrics (#631). Creates daily_stats if it is
// missing, then adds the new columns to a table created by migration 33.
// Migration 33 is skipped on a fresh database (applyMigration only runs a
// version above the current maximum, and 35 is registered earlier in this
// file), so this migration cannot assume the table exists. Rows written
// before the new columns keep the defaults: zero counts and a NULL latency.
applyMigration(36, () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_stats (
      date            TEXT PRIMARY KEY,
      total_orders    INTEGER NOT NULL DEFAULT 0,
      total_volume    TEXT NOT NULL DEFAULT '0',
      total_fees      TEXT NOT NULL DEFAULT '0',
      computed_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_daily_stats_date ON daily_stats(date DESC);
  `);
  const cols = /** @type {any[]} */ (db.prepare(`PRAGMA table_info(daily_stats)`).all());
  const have = new Set(cols.map((c) => c.name));
  const adds = [
    ['total_xlm_volume', `TEXT NOT NULL DEFAULT '0'`],
    ['delivered_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['failed_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['refund_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['card_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['avg_fulfillment_seconds', 'REAL'],
  ];
  for (const [name, type] of adds) {
    if (!have.has(name)) db.prepare(`ALTER TABLE daily_stats ADD COLUMN ${name} ${type}`).run();
  }
});

/**
 * Cursor-based (keyset) variant of listOrders.  Accepts an optional
 * `startingAfter` decoded cursor ({ created_at, id }) that anchors the query
 * to the last-seen row, returning the next page in O(log N + limit) time
 * regardless of page depth.
 *
 * Callers should request `limit + 1` rows and use the cursor-pagination
 * slicePage() helper to derive `has_more` and `next_cursor`.
 *
 * @param {Object} opts
 * @param {string} opts.apiKeyId
 * @param {string} [opts.status]
 * @param {string} [opts.sinceCreatedAt]
 * @param {string} [opts.sinceUpdatedAt]
 * @param {number} [opts.limit=20]
 * @param {{ created_at: string; id: string } | null} [opts.startingAfter]
 * @returns {Array<Object>}
 */
function listOrdersCursor({
  apiKeyId,
  status,
  sinceCreatedAt,
  sinceUpdatedAt,
  limit = 20,
  startingAfter = null,
} = {}) {
  if (!apiKeyId) throw new TypeError('listOrdersCursor: apiKeyId is required');
  const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 201); // callers pass limit+1

  let query = `SELECT id, status, amount_usdc, payment_asset, created_at, updated_at FROM orders WHERE api_key_id = ?`;
  const params = [apiKeyId];

  if (status) {
    query += ` AND status = ?`;
    params.push(status);
  }
  if (sinceCreatedAt) {
    query += ` AND created_at >= ?`;
    params.push(sinceCreatedAt);
  }
  if (sinceUpdatedAt) {
    query += ` AND updated_at >= ?`;
    params.push(sinceUpdatedAt);
  }
  if (startingAfter) {
    query += ` AND (created_at < ? OR (created_at = ? AND id < ?))`;
    params.push(startingAfter.created_at, startingAfter.created_at, startingAfter.id);
  }

  query += ` ORDER BY created_at DESC, id DESC LIMIT ?`;
  params.push(safeLimit);

  return db.prepare(query).all(...params);
}

// Attach helpers to db instance for export (Part 3)
db.listOrders = listOrders;
db.listOrdersCursor = listOrdersCursor;
db.explainListOrdersPlan = explainListOrdersPlan;

module.exports = db;
