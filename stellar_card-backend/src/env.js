// @ts-check
// Environment variable validation
// Validates all required env vars at startup — fails fast with clear error messages.
//
// Adversarial audit 2026-04-16:
//
//   F1-env: Stellar strkey format validation. Pre-fix, STELLAR_USDC_ISSUER,
//     STELLAR_XLM_SECRET, and RECEIVER_CONTRACT_ID were validated only by
//     first character (`startsWith('G'/'S'/'C')`). A typo like
//     `STELLAR_XLM_SECRET=S` or `RECEIVER_CONTRACT_ID=Cwrong` passed boot
//     validation and blew up at first use with a cryptic libsodium /
//     Stellar SDK decode error. Real strkeys are exactly 56 characters
//     of base32 (RFC 4648, no padding) — the Stellar StrKey spec. Now
//     enforced via a shared regex.
//
//   F2-env: INTERNAL_EMAILS per-entry validation. The comma-separated
//     list was stored as an opaque string and only parsed at request
//     time in middleware/requireInternal. A typo like `ops@stellar_cardcom`
//     (missing dot) in the list would silently exclude that operator
//     from /internal/* routes with no boot-time signal — the operator
//     would get a 403 the first time they tried to use internal tools
//     and have no hint why. Now each entry is trimmed, normalised to
//     lowercase, and validated as an email shape at boot.
//
//   F3-env: CORS_ORIGINS per-entry validation. Same class as F2 — a
//     typo in the comma-separated origin list would silently block
//     legitimate dashboard browser traffic with no signal. Each entry
//     is now parsed as a URL origin at boot.
//
//   F4-env: URL scheme constraint. The `.url()` zod refinement accepts
//     ANY valid URL — ftp://, file://, javascript:, chrome-extension://.
//     CARDS402_BASE_URL, VCC_API_BASE, and SOROBAN_RPC_URL must be
//     http(s); anything else is a deploy mistake that would otherwise
//     surface as a cryptic fetch error at runtime.

const { z } = require('zod');
// Single source of truth for the Sentry DSN shape. Importing it keeps
// this schema and the runtime guard in lib/sentry-config.js from
// drifting apart. Requiring the module has no side effects — Sentry is
// not initialised until initSentry() is called from the entrypoint.
const { _DSN_SHAPE: SENTRY_DSN_SHAPE } = require('./lib/sentry-config');

// F1-env: Stellar StrKey format. Per https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0023.md
// all strkeys (public key G..., secret key S..., contract C..., muxed M...)
// are 56 base32 characters. The first character identifies the type; the
// remaining 55 encode a 2-byte version + 32-byte payload + 2-byte checksum.
// This regex doesn't verify the checksum (that requires a full decode),
// but it catches 99% of real-world typos at boot.
const STELLAR_STRKEY_BASE = /^[A-Z2-7]{55}$/;
function stellarStrkey(prefix, fieldName) {
  return z
    .string()
    .refine(
      (v) =>
        typeof v === 'string' &&
        v.length === 56 &&
        v[0] === prefix &&
        STELLAR_STRKEY_BASE.test(v.slice(1)),
      {
        message: `${fieldName} must be a valid Stellar StrKey (56 chars, starts with '${prefix}', base32 body)`,
      },
    );
}

// F4-env: URL with http(s) scheme only. Rejects ftp://, file://,
// javascript:, chrome-extension://, etc. at boot.
function httpUrl(fieldName) {
  return z
    .string()
    .url(`${fieldName} must be a valid URL`)
    .refine((v) => /^https?:\/\//i.test(v), {
      message: `${fieldName} must use http:// or https:// scheme`,
    });
}

// F2-env: validator for a comma-separated email list. Trims each entry,
// normalises to lowercase, drops empties, and validates each remaining
// entry against a minimal email regex. The boot fails on ANY invalid
// entry so the typo is surfaced before it silently denies access.
function commaSeparatedEmails(fieldName) {
  return z
    .string()
    .optional()
    .transform((v) => {
      if (!v) return undefined;
      return v
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    })
    .refine(
      (list) => {
        if (!list) return true;
        // Minimal RFC-5322-ish shape check; zod's .email() is stricter
        // but requires a ZodString, and we've already transformed to
        // an array. Duplicate the base check here.
        return list.every((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
      },
      { message: `${fieldName} contains an invalid email (check for typos)` },
    );
}

// F3-env: validator for a comma-separated URL origin list. Each entry
// must parse as a URL and produce a non-null origin.
function commaSeparatedOrigins(fieldName) {
  return z
    .string()
    .optional()
    .transform((v) => {
      if (!v) return undefined;
      return v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    })
    .refine(
      (list) => {
        if (!list) return true;
        return list.every((o) => {
          try {
            const u = new URL(o);
            return u.origin !== 'null' && /^https?:$/i.test(u.protocol);
          } catch {
            return false;
          }
        });
      },
      {
        message: `${fieldName} contains an invalid origin (must be http(s) URLs, comma-separated)`,
      },
    );
}

// Validator for a comma-separated list of http(s) URLs — used by the
// SOROBAN_RPC_URLS failover pool (src/lib/rpc-pool.js). Each entry is
// parsed at boot so a typo doesn't silently shrink the watcher's
// fallback set (the exact failure mode the pool exists to prevent).
// Empty entries from trailing commas are dropped.
function commaSeparatedHttpUrls(fieldName) {
  return z
    .string()
    .optional()
    .transform((v) => {
      if (!v) return undefined;
      return v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    })
    .refine(
      (list) => {
        if (!list) return true;
        return list.every((u) => {
          try {
            const parsed = new URL(u);
            return parsed.hostname !== '' && /^https?:$/i.test(parsed.protocol);
          } catch {
            return false;
          }
        });
      },
      { message: `${fieldName} must be a comma-separated list of http(s) URLs` },
    );
}

const EnvSchema = z
  .object({
    // Server. PORT validated as numeric so a typo ("abc") fails at
    // boot instead of silently picking a random port via parseInt(NaN).
    PORT: z
      .string()
      .regex(/^\d+$/, 'PORT must be a positive integer (e.g. "4000")')
      .default('4000'),
    // NODE_ENV is REQUIRED — no default. A missing NODE_ENV in
    // production silently runs in dev mode, which skips the
    // CARDS402_SECRET_BOX_KEY refinement below and lets the claim
    // endpoint persist raw api keys as plaintext. Forcing an
    // explicit value at boot makes that footgun impossible.
    // Tests and dev workflows already set NODE_ENV explicitly
    // (backend/test/helpers/env.js sets 'test'; dotenv + local
    // .env files set 'development').
    NODE_ENV: z.enum(['development', 'production', 'test'], {
      errorMap: () => ({
        message:
          'NODE_ENV must be explicitly set to one of: development | production | test. ' +
          'A production deploy with no NODE_ENV silently downgrades security — refusing to start.',
      }),
    }),

    // Database
    DB_PATH: z.string().default('./stellar_card.db'),

    // Stellar — treasury wallet used for USDC/XLM refunds to agents.
    // F1-env: full Stellar StrKey format validated (56 base32 chars,
    // not just first-char check). A typo like 'S' or 'Gbadkey' fails
    // at boot instead of at first xlm-sender call.
    STELLAR_NETWORK: z.enum(['mainnet', 'testnet']).default('mainnet'),
    STELLAR_USDC_ISSUER: stellarStrkey('G', 'STELLAR_USDC_ISSUER').default(
      'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    ),
    STELLAR_XLM_SECRET: stellarStrkey('S', 'STELLAR_XLM_SECRET'),

    // Soroban receiver contract — agents pay this; the watcher detects events and triggers VCC
    RECEIVER_CONTRACT_ID: stellarStrkey('C', 'RECEIVER_CONTRACT_ID'),
    SOROBAN_RPC_URL: httpUrl('SOROBAN_RPC_URL').optional(),
    // Optional comma-separated fallback endpoints for the payment-event
    // watcher's health-aware pool (src/lib/rpc-pool.js). Takes precedence
    // over the single SOROBAN_RPC_URL above when set.
    SOROBAN_RPC_URLS: commaSeparatedHttpUrls('SOROBAN_RPC_URLS'),

    // VCC fulfillment service (vcc.ctx.com) — handles CTX ordering + card scraping
    // F4-env: http(s)-only, rejects ftp:// / file:// / javascript: etc.
    VCC_API_BASE: httpUrl('VCC_API_BASE'),
    // Public URL of this stellar_card instance — VCC uses it to construct the callback URL
    CARDS402_BASE_URL: httpUrl('CARDS402_BASE_URL'),
    // Shared secret used to sign/verify HMAC callbacks from VCC. 32+ chars
    // recommended for HMAC-SHA256 — 16 was the historical floor but gives only
    // ~80 bits of strength. Audit finding C-13.
    VCC_CALLBACK_SECRET: z.string().min(32, 'VCC_CALLBACK_SECRET must be at least 32 characters'),
    // Shared secret for generic partner webhooks verified by
    // middleware/verifyWebhookSignature.js (issue #591). Optional.
    PARTNER_WEBHOOK_SECRET: z
      .string()
      .min(32, 'PARTNER_WEBHOOK_SECRET must be at least 32 characters')
      .optional(),
    // Local-development-only escape hatch for webhook signature checks.
    // Honoured only when NODE_ENV=development; refused at boot in production.
    WEBHOOK_SIGNATURE_BYPASS: z.enum(['true', 'false']).optional(),

    // CORS — comma-separated list of allowed origins for the agent API.
    // F3-env: each entry is parsed as an http(s) URL origin at boot so
    // a typo doesn't silently block legitimate browser traffic.
    CORS_ORIGINS: commaSeparatedOrigins('CORS_ORIGINS'),

    // Bootstrap owner — if set, only this email can become the first owner account.
    OWNER_EMAIL: z
      .string()
      .email()
      .optional()
      .or(z.literal('').transform(() => undefined)),

    // Platform owner — the email that gets is_platform_owner=true on
    // /auth/me, which unlocks /dashboard/platform/* and the system-
    // level alert rule kinds. Used by lib/platform.js::isPlatformOwner.
    // Optional: if unset, no one is platform owner and the cross-tenant
    // surface is unreachable. Validated here so a typo (missing @,
    // trailing whitespace) fails at boot instead of silently locking
    // the platform owner out.
    CARDS402_PLATFORM_OWNER_EMAIL: z
      .string()
      .email()
      .optional()
      .or(z.literal('').transform(() => undefined)),

    // Internal dashboard access — comma-separated emails allowed to access /internal/* routes.
    // Emails ending in @stellar_card.com are always allowed regardless of this setting.
    // F2-env: each entry is trimmed, lowercased, and validated as an
    // email shape at boot so a typo doesn't silently exclude the
    // intended operator.
    INTERNAL_EMAILS: commaSeparatedEmails('INTERNAL_EMAILS'),

    // SMTP — email delivery for login OTPs, approval requests, spend alerts.
    // Optional (the transporter is lazily initialised and tests don't touch real SMTP)
    // but if one SMTP_* is set, all four connection vars and SMTP_FROM must be set
    // together. Audit finding A-2.
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.string().regex(/^\d+$/, 'SMTP_PORT must be numeric').optional(),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().email('SMTP_FROM must be a valid email address').optional(),
    // Optional transactional email provider selector & API keys (#606).
    EMAIL_PROVIDER: z.enum(['smtp', 'sendgrid', 'postmark']).optional(),
    SENDGRID_API_KEY: z.string().optional(),
    POSTMARK_SERVER_TOKEN: z.string().optional(),

    // Recovery-job knobs — exposed for ops tuning without a code change. Audit
    // finding A-21. Values are milliseconds; keep them in sync with the defaults
    // in jobs.js so the schema is the single source of truth.
    STUCK_RETRY_AFTER_MS: z.string().regex(/^\d+$/).optional(),
    STUCK_FAIL_AFTER_MS: z.string().regex(/^\d+$/).optional(),
    MAX_FULFILLMENT_ATTEMPTS: z.string().regex(/^\d+$/).optional(),

    // Machine Payments Protocol (MPP). Off by default — the routes
    // don't even mount unless MPP_ENABLED is explicitly set to 'true'.
    // Phased rollout: ship the code dark in prod, flip the flag after
    // staging bake.
    MPP_ENABLED: z.enum(['true', 'false']).optional().default('false'),
    // Challenge TTL in milliseconds. Issue #965 sets an explicit
    // 15-minute expiration on every generated challenge; 15 minutes is
    // tight for the Stellar confirmation timeline (~5s) but gives
    // agents ample slack. The cleanup worker purges anything past this.
    MPP_CHALLENGE_TTL_MS: z
      .string()
      .regex(/^\d+$/, 'MPP_CHALLENGE_TTL_MS must be a positive integer (milliseconds)')
      .optional()
      .default('900000'),
    // HMAC SHA-256 secret used to sign agent credential JWTs (issue
    // #968). Optional: when unset, credential.js falls back to
    // VCC_CALLBACK_SECRET so existing deploys keep working without a
    // new secret. When set, it must be 32+ chars — a short secret
    // weakens HMAC-SHA256 to a brute-forceable key.
    MPP_CREDENTIAL_SECRET: z
      .string()
      .min(32, 'MPP_CREDENTIAL_SECRET must be at least 32 characters')
      .optional(),
    // Public Stellar account (G...) advertised in the MPP discovery
    // document (issue #967) as the service public key. Optional — the
    // discovery endpoint omits the field when unset. Validated as a
    // full StrKey so a typo fails at boot instead of shipping a
    // malformed discovery payload to agents.
    STELLAR_PUBLIC_KEY: stellarStrkey('G', 'STELLAR_PUBLIC_KEY').optional(),
    // Max seconds a 402 retry blocks waiting for card fulfillment before
    // handing off to a 202 + Location receipt URL. Keep well under any
    // reverse-proxy idle timeout (nginx 60s, Cloudflare 100s).
    MPP_SYNC_WAIT_MS: z
      .string()
      .regex(/^\d+$/, 'MPP_SYNC_WAIT_MS must be a positive integer (milliseconds)')
      .optional()
      .default('10000'),

    // Admin UI session key — 32 bytes (64 hex) of entropy. Required if the
    // admin/ Next.js app is being served alongside the backend. Audit finding
    // A-6 is about documenting the generation script; this just forces the
    // value to be present and well-shaped when set.
    ADMIN_SESSION_KEY: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, 'ADMIN_SESSION_KEY must be 64 hex characters (32 bytes)')
      .optional(),

    // Secret-box key — AES-256-GCM key used to seal short-lived secrets
    // stored in the DB (agent claim payloads, etc). Required in production
    // so the claim endpoint never persists raw api keys as plaintext.
    // Adversarial audit finding F5.
    CARDS402_SECRET_BOX_KEY: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, 'CARDS402_SECRET_BOX_KEY must be 64 hex characters (32 bytes)')
      .optional(),

    // Secret-box master secret — high-entropy passphrase from which the
    // AES-256-GCM data-encryption key is derived (via scrypt) together
    // with CARDS402_SECRET_BOX_SALT. Used for CVV-at-rest encryption
    // (issue #960). A weak or missing master secret silently downgrades
    // encryption strength, so it is length-checked here and required in
    // production (see the superRefine below). 32+ chars gives ~192 bits
    // of entropy for a random base64/hex value; anything shorter is a
    // deploy mistake that should fail at boot, not at first CVV write.
    CARDS402_SECRET_BOX_MASTER_SECRET: z
      .string()
      .min(
        32,
        'CARDS402_SECRET_BOX_MASTER_SECRET must be at least 32 characters of high-entropy data',
      )
      .optional(),

    // Secret-box KDF salt — per-deployment salt mixed into the scrypt
    // derivation of the data-encryption key. Must be stable across
    // restarts (rotating it invalidates every stored ciphertext) and
    // long enough to be a meaningful salt. 16+ chars is the floor; a
    // random 32-hex value (`openssl rand -hex 16`) is recommended.
    CARDS402_SECRET_BOX_SALT: z
      .string()
      .min(16, 'CARDS402_SECRET_BOX_SALT must be at least 16 characters')
      .optional(),

    // ── Sentry error tracking (all optional) ───────────────────────────
    //
    // Validated here rather than only inside lib/sentry-config.js so a
    // typo is caught at boot alongside every other env mistake, instead
    // of degrading silently into "error tracking is off" — which is the
    // failure mode nobody notices until an incident, when there is
    // nothing to look at.
    //
    // lib/sentry-config.js re-checks the DSN shape and disables itself
    // rather than throwing, so an operator who bypasses this validation
    // still gets a running API. Belt and braces: this schema makes the
    // mistake loud, sentry-config makes it non-fatal.
    // The pattern is imported from lib/sentry-config rather than
    // duplicated, so the boot-time check and the runtime check cannot
    // drift apart — a DSN this schema accepts is always one
    // sentry-config will actually use.
    SENTRY_DSN: z
      .string()
      .regex(SENTRY_DSN_SHAPE, 'SENTRY_DSN must look like https://<publicKey>@<host>/<projectId>')
      .optional(),
    // Overrides the environment tag Sentry groups events by. Defaults to
    // NODE_ENV, which is right for most deploys; set this when several
    // NODE_ENV=production deploys (canary, region) need separate buckets.
    SENTRY_ENVIRONMENT: z.string().min(1).optional(),
    // Release identifier — a git SHA or semver tag. Without it Sentry
    // cannot attribute a regression to a deploy.
    SENTRY_RELEASE: z.string().min(1).optional(),
    // Performance-trace sampling, 0..1. Default 0.1 in sentry-config.
    SENTRY_TRACES_SAMPLE_RATE: z
      .string()
      .regex(/^(0(\.\d+)?|1(\.0+)?)$/, 'SENTRY_TRACES_SAMPLE_RATE must be a number between 0 and 1')
      .optional(),
    // CPU profiling sampling, 0..1. Defaults to 0 (off) because it needs
    // the optional native @sentry/profiling-node addon.
    SENTRY_PROFILES_SAMPLE_RATE: z
      .string()
      .regex(
        /^(0(\.\d+)?|1(\.0+)?)$/,
        'SENTRY_PROFILES_SAMPLE_RATE must be a number between 0 and 1',
      )
      .optional(),
  })
  .superRefine((val, ctx) => {
    // Issue #591: the webhook signature bypass must never be enabled in
    // production — fail boot rather than silently ignore it.
    if (val.NODE_ENV === 'production' && val.WEBHOOK_SIGNATURE_BYPASS === 'true') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'WEBHOOK_SIGNATURE_BYPASS=true is not allowed in production.',
        path: ['WEBHOOK_SIGNATURE_BYPASS'],
      });
    }
  })
  .superRefine((val, ctx) => {
    // Production must have a secret-box key set. Dev/test can skip it and
    // fall back to plaintext-with-warning so local workflows don't break.
    if (val.NODE_ENV === 'production' && !val.CARDS402_SECRET_BOX_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'CARDS402_SECRET_BOX_KEY is required in production. Generate one with ' +
          '`openssl rand -hex 32` and set it in the environment before restarting.',
        path: ['CARDS402_SECRET_BOX_KEY'],
      });
    }
  })
  .superRefine((val, ctx) => {
    // Issue #960: CVV-at-rest encryption derives its AES-256-GCM key from
    // CARDS402_SECRET_BOX_MASTER_SECRET + CARDS402_SECRET_BOX_SALT. Both
    // must be present together in production — a missing master secret
    // would silently fall back to a weaker/plaintext path, and a missing
    // salt would make the KDF deterministic across deploys. Fail boot.
    if (val.NODE_ENV === 'production') {
      if (!val.CARDS402_SECRET_BOX_MASTER_SECRET) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'CARDS402_SECRET_BOX_MASTER_SECRET is required in production for CVV-at-rest ' +
            'encryption. Generate one with `openssl rand -base64 48` and set it in the ' +
            'environment before restarting.',
          path: ['CARDS402_SECRET_BOX_MASTER_SECRET'],
        });
      }
      if (!val.CARDS402_SECRET_BOX_SALT) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'CARDS402_SECRET_BOX_SALT is required in production for CVV-at-rest ' +
            'encryption. Generate one with `openssl rand -hex 16` and set it in the ' +
            'environment before restarting.',
          path: ['CARDS402_SECRET_BOX_SALT'],
        });
      }
    }
    // If only one of the pair is set (any environment), the KDF cannot
    // run — surface the partial configuration rather than silently
    // disabling encryption.
    const hasMaster = Boolean(val.CARDS402_SECRET_BOX_MASTER_SECRET);
    const hasSalt = Boolean(val.CARDS402_SECRET_BOX_SALT);
    if (hasMaster !== hasSalt) {
      const missing = hasMaster ? 'CARDS402_SECRET_BOX_SALT' : 'CARDS402_SECRET_BOX_MASTER_SECRET';
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Secret-box KDF is partially configured: missing ${missing}. Set both CARDS402_SECRET_BOX_MASTER_SECRET and CARDS402_SECRET_BOX_SALT together or neither.`,
        path: [missing],
      });
    }
  })
  .superRefine((val, ctx) => {
    // SMTP is all-or-nothing. If any SMTP_* var is set, they all must be set
    // (except SMTP_PORT which has a sensible default in email.js).
    const smtpKeys = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];
    const set = smtpKeys.filter((k) => val[k]);
    if (set.length > 0 && set.length < smtpKeys.length) {
      const missing = smtpKeys.filter((k) => !val[k]);
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `SMTP is partially configured: missing ${missing.join(', ')}. Set all of SMTP_HOST, SMTP_USER, SMTP_PASS, SMTP_FROM together or none of them.`,
        path: ['SMTP_HOST'],
      });
    }
  })
  .superRefine((val, ctx) => {
    // "Looks like production but NODE_ENV isn't" guard. If the public
    // base URL is HTTPS and points at a real (non-localhost) hostname,
    // the deploy is almost certainly a production one and should have
    // NODE_ENV=production set. Running in dev mode against a real
    // host silently disables the CARDS402_SECRET_BOX_KEY requirement
    // (so claim payloads get stored as plaintext) and loosens several
    // other defensive checks. Fail loudly.
    try {
      const url = new URL(val.CARDS402_BASE_URL);
      const isHttps = url.protocol === 'https:';
      // F5-env (2026-04-16): include the RFC 6761 reserved test TLDs
      // in the local-host list. Pre-fix, only `localhost`, `127.0.0.1`,
      // and `.local` (mDNS) were recognised — so the test harness's
      // `https://api.stellar_card.test` URL was mis-classified as a
      // production lookalike and tripped the NODE_ENV guard if anything
      // ever required src/env.js from a test. RFC 6761 reserves `.test`,
      // `.localhost`, `.invalid`, and `.example` for testing /
      // documentation; adding `.test` and `.localhost` as legitimate
      // local suffixes closes the misclassification.
      const isLocalHost =
        url.hostname === 'localhost' ||
        url.hostname === '127.0.0.1' ||
        url.hostname === '[::1]' ||
        url.hostname === '::1' ||
        url.hostname.endsWith('.local') ||
        url.hostname.endsWith('.localhost') ||
        url.hostname.endsWith('.test');
      if (isHttps && !isLocalHost && val.NODE_ENV !== 'production') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `NODE_ENV is '${val.NODE_ENV}' but CARDS402_BASE_URL points at a non-local HTTPS host ` +
            `(${url.hostname}). This looks like a production deploy with NODE_ENV misconfigured — ` +
            `dev mode skips the CARDS402_SECRET_BOX_KEY requirement and stores claim payloads as ` +
            `plaintext. Set NODE_ENV=production before restarting.`,
          path: ['NODE_ENV'],
        });
      }
    } catch {
      // URL parse already caught by the base schema — ignore.
    }
  });

const result = EnvSchema.safeParse(process.env);

if (!result.success) {
  const missing = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
  console.error(`[env] Invalid environment variables:\n${missing}`);
  process.exit(1);
}

// Export the schema alongside the parsed result so unit tests can
// exercise validation rules without needing to mutate process.env and
// re-require the module (which would trip the process.exit boot
// behaviour above). Internal-use only — production callers should
// read `env` from this module.
module.exports = { env: result.data, _EnvSchema: EnvSchema };
