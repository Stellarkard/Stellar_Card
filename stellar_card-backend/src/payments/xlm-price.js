// @ts-check
// XLM/USD price from CTX rates API — ctx-average source.
//
// Hardened by the 2026-04-15 adversarial audit:
//
//   F1  Short-TTL in-memory cache. Previously every POST /v1/orders did
//       a synchronous HTTP round trip to rates.ctx.com, exposing us to
//       CTX rate limits, making CTX a single point of failure for order
//       creation, and amplifying a /v1/orders DoS into a CTX-quota DoS.
//       30s is well below XLM price volatility at the per-order level
//       and payment-handler enforces exact equality against the quoted
//       value so our exposure is bounded by the cache window.
//
//   F2  Sanity bounds on the returned price. XLM/USD has lived in
//       [$0.01, $1.00] since inception; anything outside is obvious
//       garbage from a parser bug or a compromised upstream. Reject
//       rather than letting "XLM at $999999" silently price an order
//       at near-zero XLM.
//
//   F3  Strict input validation in usdToXlm so a standalone caller
//       can't accidentally produce "NaN" strings as payment quotes.
//
//   F4  Explicit array check on the upstream response so an API shape
//       change surfaces as a specific error instead of a cryptic
//       TypeError inside .find().

const { event: bizEvent } = require('../lib/logger');

const RATES_URL = 'https://rates.ctx.com/rates?symbol=xlmusd';
const COINGECKO_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=stellar&vs_currencies=usd';
const BINANCE_URL = 'https://api.binance.com/api/v3/ticker/price?symbol=XLMUSDT';
const STELLAR_DEX_ORDERBOOK_URL =
  'https://horizon.stellar.org/order_book?selling_asset_type=native&buying_asset_type=credit_alphanum4&buying_asset_code=USDC&buying_asset_issuer=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN&limit=1';

const DEFAULT_ORACLE_TIMEOUT_MS = 10_000;

// XLM/USD sanity bounds. Historical range is ~$0.01 to ~$1.00; we
// widen both sides by an order of magnitude so a transient market
// spike (2021 peak was ~$0.79) doesn't trip the guard, while still
// catching parser / upstream errors.
const MIN_SANE_PRICE = 0.001;
const MAX_SANE_PRICE = 10.0;

// Cache TTL. Long enough to kill the CTX-API-per-order load, short
// enough that quoted rates don't drift meaningfully against market.
const CACHE_TTL_MS = 30_000;

let _cache = /** @type {{ price: number, fetchedAt: number } | null} */ (null);

// Adversarial audit F5-xlm-price (2026-04-15): in-flight promise
// memoization to prevent a fetch stampede. When the 30s cache
// expires and N concurrent POST /v1/orders calls all hit
// getXlmUsdPrice() in the same event loop tick, without this guard
// all N enter the fetch branch, all N issue HTTP requests to CTX,
// and all N overwrite _cache at the end. Stellar_Card scale rarely
// hits CTX rate limits today, but:
//
//   - Each cache-miss burst consumes N quota units instead of 1.
//   - A POST /v1/orders DoS amplifies into a CTX-side DoS at N×
//     the request rate.
//   - Test mocks that count fetch invocations see non-deterministic
//     N depending on concurrency, making assertions flaky.
//
// The fix: track the outstanding fetch as a module-level promise.
// The first caller starts it; subsequent callers find a non-null
// `_inFlight` and await the same promise. The finally clears
// `_inFlight` after the fetch settles (success or failure), so
// the next batch starts fresh. Error path: all waiters share the
// same rejection, next caller after the rejection re-fetches.
let _inFlight = /** @type {Promise<number> | null} */ (null);

/**
 * Reset the cache. Exposed for tests so each case starts with a fresh
 * state — not meant for production callers.
 */
function _resetCache() {
  _cache = null;
  _inFlight = null;
}

/**
 * Validate a parsed price against positivity and sanity bounds.
 * @param {number} price
 * @param {string} sourceName
 * @returns {number}
 */
function assertSanePrice(price, sourceName) {
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid XLM price from ${sourceName}: ${price}`);
  }
  if (price < MIN_SANE_PRICE || price > MAX_SANE_PRICE) {
    bizEvent('xlm_price.out_of_bounds', {
      source: sourceName,
      price,
      min: MIN_SANE_PRICE,
      max: MAX_SANE_PRICE,
    });
    throw new Error(
      `XLM price ${price} from ${sourceName} is outside sanity bounds [${MIN_SANE_PRICE}, ${MAX_SANE_PRICE}] — ` +
        `refusing to quote. This usually means the rates API returned bad data.`,
    );
  }
  return price;
}

/**
 * Fetch from a single oracle URL with timeout and parser.
 * @param {string} name
 * @param {string} url
 * @param {(body: any) => number} parsePrice
 * @param {number} timeoutMs
 * @returns {Promise<number>}
 */
async function fetchOracle(name, url, parsePrice, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${name} rates API error: HTTP ${res.status}`);
  const body = await res.json();
  const price = parsePrice(body);
  return assertSanePrice(price, name);
}

/**
 * Built-in secondary fallback oracles: CoinGecko -> Binance -> Stellar DEX orderbook (#604).
 */
const FALLBACK_ORACLES = [
  {
    name: 'coingecko',
    url: COINGECKO_URL,
    parse: (/** @type {any} */ body) => parseFloat(body?.stellar?.usd),
  },
  {
    name: 'binance',
    url: BINANCE_URL,
    parse: (/** @type {any} */ body) => parseFloat(body?.price),
  },
  {
    name: 'stellar-dex',
    url: STELLAR_DEX_ORDERBOOK_URL,
    parse: (/** @type {any} */ body) => {
      const bid = parseFloat(body?.bids?.[0]?.price);
      const ask = parseFloat(body?.asks?.[0]?.price);
      if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0) {
        return (bid + ask) / 2;
      }
      return Number.isFinite(bid) && bid > 0 ? bid : ask;
    },
  },
];

/**
 * Fetch the current XLM/USD price from the CTX rates API, optionally falling
 * back through CoinGecko, Binance, and Stellar DEX orderbook when
 * `opts.enableFallback` (or `XLM_PRICE_FALLBACK_ENABLED=true`) is set.
 * @param {{ enableFallback?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<number>}
 */
async function getXlmUsdPrice(opts = {}) {
  // Cache hit — return immediately. Cache entries are tagged with
  // their fetch time so the age is queryable from tests and future
  // /status instrumentation.
  if (_cache && Date.now() - _cache.fetchedAt < CACHE_TTL_MS) {
    return _cache.price;
  }

  // F5: if another caller already started a fetch, wait for its
  // result instead of starting a duplicate.
  if (_inFlight) {
    return _inFlight;
  }

  const enableFallback = opts.enableFallback ?? process.env.XLM_PRICE_FALLBACK_ENABLED === 'true';
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_ORACLE_TIMEOUT_MS;

  _inFlight = (async () => {
    try {
      const primaryParse = (/** @type {any} */ rates) => {
        if (!Array.isArray(rates)) {
          throw new Error(`CTX rates API returned non-array response (got ${typeof rates})`);
        }
        const avg = rates.find((r) => r && r.source === 'ctx-average');
        if (!avg) throw new Error('ctx-average entry missing from CTX rates response');
        return parseFloat(avg.price);
      };

      try {
        const price = await fetchOracle('CTX', RATES_URL, primaryParse, timeoutMs);
        _cache = { price, fetchedAt: Date.now() };
        return price;
      } catch (primaryErr) {
        if (!enableFallback) throw primaryErr;

        /** @type {unknown} */
        let lastErr = primaryErr;
        for (const oracle of FALLBACK_ORACLES) {
          try {
            const price = await fetchOracle(oracle.name, oracle.url, oracle.parse, timeoutMs);
            bizEvent('xlm_price.fallback_used', { source: oracle.name, price });
            _cache = { price, fetchedAt: Date.now() };
            return price;
          } catch (err) {
            lastErr = err;
          }
        }
        throw lastErr;
      }
    } finally {
      // Always clear the in-flight ref so the next batch can start
      // fresh. Cleared even on rejection — subsequent callers will
      // re-fetch rather than repeatedly seeing the stale rejection.
      _inFlight = null;
    }
  })();

  return _inFlight;
}

/**
 * Given a USD amount, return the equivalent XLM amount at the current ctx-average rate.
 * Result is rounded to 7 decimal places (stroop precision).
 *
 * Strict validation: throws on NaN / non-positive / non-finite inputs
 * rather than silently producing "NaN" strings that would then flow
 * downstream into the orders.expected_xlm_amount column.
 * @param {string|number} amountUsd
 */
async function usdToXlm(amountUsd) {
  const parsed = typeof amountUsd === 'number' ? amountUsd : parseFloat(String(amountUsd));
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`usdToXlm: invalid amountUsd '${amountUsd}'`);
  }
  const price = await getXlmUsdPrice();
  const xlm = parsed / price;
  return xlm.toFixed(7);
}

module.exports = {
  getXlmUsdPrice,
  usdToXlm,
  _resetCache,
  RATES_URL,
  COINGECKO_URL,
  BINANCE_URL,
  STELLAR_DEX_ORDERBOOK_URL,
  CACHE_TTL_MS,
};
