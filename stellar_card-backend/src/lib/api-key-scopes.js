// @ts-check
// Permission scopes for API keys (issue #629).
//
// A key's scopes are stored as a JSON array in api_keys.scopes. The stored
// value has three states, and each one has a defined meaning:
//
//   NULL       legacy key created before scopes existed. Keeps full access so
//              existing agents do not break. New keys always store an array.
//   '[...]'    only the listed scopes are granted.
//   anything   malformed JSON, or JSON that is not an array. Grants nothing:
//   else       a corrupted row must fail closed.

const KNOWN_API_KEY_SCOPES = Object.freeze([
  'orders:create',
  'orders:read',
  'cards:reveal',
  'webhooks:manage',
]);

/**
 * Scopes a key gets when the caller does not name any: every known scope.
 * Keeps the creation endpoint backward compatible.
 * @returns {string[]}
 */
function defaultScopes() {
  return [...KNOWN_API_KEY_SCOPES];
}

/**
 * Turn a stored scopes value into the array of granted scopes.
 * @param {string | null | undefined} raw
 * @returns {string[]}
 */
function parseStoredScopes(raw) {
  if (raw === null || raw === undefined) return defaultScopes();
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((s) => typeof s === 'string');
  } catch (_) {
    return [];
  }
}

/**
 * Validate scopes supplied by a caller creating a key.
 * @param {unknown} input
 * @returns {{ ok: true, scopes: string[] } | { ok: false, message: string }}
 */
function normalizeScopes(input) {
  if (!Array.isArray(input)) {
    return { ok: false, message: 'scopes must be an array of strings' };
  }
  if (input.length === 0) {
    return { ok: false, message: 'scopes must contain at least one scope' };
  }
  for (const scope of input) {
    if (typeof scope !== 'string' || !KNOWN_API_KEY_SCOPES.includes(scope)) {
      return {
        ok: false,
        message: `unknown scope ${JSON.stringify(scope)}; allowed: ${KNOWN_API_KEY_SCOPES.join(', ')}`,
      };
    }
  }
  return { ok: true, scopes: [...new Set(input)].sort() };
}

module.exports = {
  KNOWN_API_KEY_SCOPES,
  defaultScopes,
  parseStoredScopes,
  normalizeScopes,
};
