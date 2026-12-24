// @ts-check
// Structured logger, backed by Winston — emits JSON lines in production,
// human-readable in development.
//
// Usage:
//   const { log, event } = require('./logger');
//
//   log('info', 'server started', { port: 3000 });
//   event('order.fulfilled', { order_id: id, amount_usd: '10.00', duration_ms: 1234 });
//
// In production (NODE_ENV=production), every call emits a single-line JSON object
// to stdout (info/warn) or stderr (error) so log aggregators (Datadog, Loki,
// CloudWatch) can ingest it directly.
//
// In development/test, emits a compact human-readable string.

const winston = require('winston');
const DailyRotateFile = require('winston-daily-rotate-file');
const { Writable } = require('node:stream');

const IS_PROD = process.env.NODE_ENV === 'production';
const IS_TEST = process.env.NODE_ENV === 'test';

function now() {
  return new Date().toISOString();
}

// Safe stringify — handles BigInt (Stellar watcher uses i128 BigInts in
// event payloads) and circular references (Errors with cause chains,
// cached DB rows passed by reference). On any failure, return a
// best-effort JSON object that names the failure and includes the
// original event name / level so observability survives. Adversarial
// audit F2-logger.
function safeStringify(obj) {
  try {
    return JSON.stringify(obj, (_key, val) => {
      if (typeof val === 'bigint') return val.toString();
      return val;
    });
  } catch (err) {
    // Circular, toJSON throw, or other weird shape. Fall back to a
    // safe payload that preserves the structural fields so log
    // aggregators still see a sensible line.
    const errMsg = err instanceof Error ? err.message : String(err);
    return JSON.stringify({
      ts: obj?.ts || now(),
      level: obj?.level,
      type: obj?.type,
      msg: obj?.msg,
      event: obj?.event,
      _stringify_error: errMsg,
    });
  }
}

// Wrap a stdout/stderr write so a closed pipe (pm2 restart, rotated
// log file, test that closed the stream) doesn't throw out of the
// logger into the caller's try/catch. Writes are best-effort telemetry
// — dropping is always better than cascading. Adversarial audit F3-logger.
function safeWrite(stream, line) {
  try {
    stream.write(line);
  } catch {
    /* closed pipe / EPIPE / EBADF — drop silently */
  }
}

// Adversarial audit F4-logger (2026-04-15): recursive deep-freeze.
// event() forwards caller-supplied `fields` to the in-process event
// bus. Last cycle's event-bus fix Object.freezes the TOP-level event
// payload but that freeze is shallow — the inner `fields` object is
// still the caller's reference and can be mutated by:
//
//   1. The caller, AFTER event() returns (object-reuse patterns).
//   2. A subscriber, AFTER reading its own copy of the event but
//      BEFORE sibling subscribers run — Node's EventEmitter is
//      synchronous and passes the same reference to every listener
//      in turn.
//
// Either mutation corrupts the "emit is a snapshot" contract. Deep-
// freeze is cycle-safe via the Object.isFrozen short-circuit (already-
// frozen nodes aren't re-recursed, which also breaks reference cycles
// — the first freeze of a root marks it, and the recursion skips on
// the second visit). Works on plain objects, arrays, and any non-
// primitive that supports Object.freeze. Primitives (strings, numbers,
// BigInts, booleans, null, undefined) are returned unchanged.
function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

const SENSITIVE_KEY_RE =
  /(^|[_-])(api[_-]?key|password|passwd|secret|token|card[_-]?number|pan|cvv|security[_-]?code|cvc|card[_-]?token)([_-]|$)/i;

function redactDeep(value, depth = 0, seen = new WeakSet()) {
  if (depth > 32) return '[truncated]';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    return value.map((item) => redactDeep(item, depth + 1, seen));
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY_RE.test(key)
        ? '[REDACTED]'
        : redactDeep(val, depth + 1, seen);
    }
    return out;
  }
  return value;
}

const redactionFormat = winston.format((info) => {
  const redacted = redactDeep(info);
  for (const [key, val] of Object.entries(redacted)) info[key] = val;
  return info;
})();

// Winston format that mirrors the pre-Winston JSON shape exactly:
// structural fields (ts, level, msg) spread LAST so a caller-supplied
// `fields` can't overwrite them (F1-logger), serialised through
// safeStringify so BigInt/circular payloads never throw (F2-logger).
const structuralJsonFormat = winston.format((info) => {
  const { level, message, fields, ...rest } = info;
  const normalizedFields = fields && typeof fields === 'object' ? redactDeep(fields) : {};
  const correlationId =
    normalizedFields.correlation_id ||
    normalizedFields.request_id ||
    rest.correlation_id ||
    rest.request_id ||
    null;
  info[Symbol.for('message')] = safeStringify({
    ...normalizedFields,
    ...rest,
    ts: now(),
    level,
    msg: message,
    '@timestamp': now(),
    'log.level': level,
    message,
    'ecs.version': '8.11.0',
    ...(correlationId ? { 'correlation.id': correlationId } : {}),
  });
  return info;
})();

// Winston's Stream transport needs a real Writable — wrap safeWrite in
// one so a closed pipe (EPIPE/EBADF) can never escape into caller code
// (F3-logger), instead of handing Winston the raw process stream.
function safeWritable(targetStream) {
  return new Writable({
    write(chunk, _enc, callback) {
      safeWrite(targetStream, chunk);
      callback();
    },
  });
}

function makeProdLogger() {
  return winston.createLogger({
    level: process.env.LOG_LEVEL || 'info',
    defaultMeta: {
      service: 'stellar_card-backend',
      environment: process.env.NODE_ENV || 'development',
    },
    format: winston.format.combine(redactionFormat, structuralJsonFormat),
    transports: [
      new winston.transports.Stream({
        stream: safeWritable(process.stdout),
        level: 'info',
      }),
      new DailyRotateFile({
        dirname: process.env.LOG_DIR || 'logs',
        filename: 'stellar-card-%DATE%.log',
        datePattern: 'YYYY-MM-DD',
        maxSize: '20m',
        maxFiles: '14d',
        level: 'info',
      }),
    ],
  });
}

// Separate stderr-only logger for error level so routing matches the
// pre-Winston behavior (error -> stderr, info/warn -> stdout) exactly.
function makeProdErrorLogger() {
  return winston.createLogger({
    level: 'error',
    defaultMeta: {
      service: 'stellar_card-backend',
      environment: process.env.NODE_ENV || 'development',
    },
    format: winston.format.combine(redactionFormat, structuralJsonFormat),
    transports: [
      new winston.transports.Stream({
        stream: safeWritable(process.stderr),
        level: 'error',
      }),
    ],
  });
}

const prodLogger = IS_PROD ? makeProdLogger() : null;
const prodErrorLogger = IS_PROD ? makeProdErrorLogger() : null;

/**
 * Emit a structured log line.
 * @param {'info'|'warn'|'error'} level
 * @param {string} msg
 * @param {Record<string, unknown>} [fields]
 */
function log(level, msg, fields = {}) {
  fields = redactDeep(fields);
  if (IS_TEST) return; // tests control their own output

  // Mirror error-level logs into Sentry. The gate is Sentry's own
  // "was I initialised" flag rather than NODE_ENV: captureMessage is a
  // no-op until initSentry() succeeds, so this costs one function call
  // in dev and test, and a developer pointing SENTRY_DSN at a scratch
  // project to reproduce an issue locally still gets events.
  if (level === 'error') {
    try {
      const { captureMessage } = require('./sentry-config');
      captureMessage(msg, 'error', {
        extra: fields,
      });
    } catch {
      // Sentry integration may not be loaded yet — continue logging
    }
  }

  if (IS_PROD) {
    const target = level === 'error' ? prodErrorLogger : prodLogger;
    target.log({ level, message: msg, fields });
  } else {
    const prefix = level === 'error' ? '[ERR]' : level === 'warn' ? '[WARN]' : '[INFO]';
    const extra = Object.keys(fields).length ? ' ' + safeStringify(fields) : '';
    console.log(`${prefix} ${msg}${extra}`);
  }
}

/**
 * Emit a business event — used for metrics, auditing, and the live
 * dashboard SSE feed. These are always emitted (never suppressed) so
 * they can be ingested by metrics pipelines regardless of log verbosity.
 *
 * Also forwards a 'bizEvent' event on the in-process event bus so any
 * connected admin/dashboard SSE clients can react in real time — lets
 * us replace the 30s dashboard refresh loop with a push-based model
 * without touching every bizEvent call site.
 *
 * @param {string} name   dot-namespaced event name, e.g. 'order.fulfilled'
 * @param {Record<string, unknown>} [fields]
 */
function event(name, fields = {}) {
  fields = redactDeep(fields);
  if (!IS_TEST) {
    // F1-logger: same fixed-fields-win discipline as log(). The
    // structural columns (ts, type, event) spread LAST so a caller
    // passing `{ event: 'spoofed', type: 'not-event' }` can't
    // override them.
    const line = safeStringify({ ...fields, ts: now(), type: 'event', event: name });
    safeWrite(process.stdout, line + '\n');
  }

  // Lazy-require so the logger module stays a leaf (avoids a circular
  // require path between logger → event-bus → anything that logs).
  //
  // F4-logger (2026-04-15): clone-then-deep-freeze the caller's fields
  // before handing them to the bus. Two invariants:
  //
  //   1. Caller retains mutability — they pass their own object, we
  //      clone it, so a post-event() mutation to the original does
  //      NOT affect any subscriber.
  //   2. Subscribers see a read-only snapshot — deep-freeze prevents
  //      one subscriber from polluting what a sibling subscriber
  //      receives via `evt.fields.anything = '...'`.
  //
  // structuredClone throws on functions, DOM nodes, and a few other
  // non-cloneable shapes; the outer try/catch catches those and drops
  // the bus emit silently, matching the existing "event bus not loaded"
  // fallthrough behaviour. stdout still gets the serialised line so
  // observability isn't lost when the clone itself fails.
  try {
    const { emit: busEmit } = require('./event-bus');
    const frozenFields = deepFreeze(structuredClone(fields));
    busEmit('biz', { name, fields: frozenFields });
  } catch {
    /* event bus not loaded yet (very early boot) OR structuredClone
       threw on an uncloneable field shape — drop silently. stdout
       line above already landed so the event is still observable in
       the aggregator. */
  }
}

module.exports = { log, event, redactDeep, _redactDeep: redactDeep };
