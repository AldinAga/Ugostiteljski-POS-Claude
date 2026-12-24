/**
 * "Does this pinned licence key set hold a publicly known test key?" The one implementation, used by
 * config/index.ts (the gateway refuses to start in production), by installer/build.mjs (every build
 * refuses to ship it) and, for the decoding step, by parseRootKeySet in licensing/licence-manager.ts,
 * so what the check reads is exactly what the verifier is built from.
 *
 * Plain JavaScript on purpose, like central-admin-url.js: build.mjs imports this file directly and
 * the release build runs on Node 20 without type stripping. Import nothing but node:* here.
 */
// Public keys of the platform kit's licence test vectors. Their seeds are fixed and published in
// the kit repository, so anyone can sign a licence these keys verify. Public values, not secrets.
const PUBLIC_TEST_KEYS = new Set([
  'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg', // seed 0..31, key_id test-vector-key
  'Kay64UG8yvCyLhqU000LxzYeUm0L_hLIl5S8kyKWbdc', // seed 32..63, key_id test-vector-key-2
]);
// The kit's own warning: never trust these key ids in production. Catches a regenerated vector
// file (other seeds) as well as a published key under a new name.
const PUBLIC_TEST_KEY_ID = /^test-vector-key/;

/**
 * JSON or base64 of it, to the parsed value. Throws when it is neither. This is the decoding
 * parseRootKeySet uses (it calls this): trim, base64 unless it starts with '{', trim again (which
 * also drops a BOM, String.prototype.trim treats U+FEFF as white space), JSON.parse.
 * @param {string} raw
 * @returns {any}
 */
export function decodePin(raw) {
  return JSON.parse(pinText(raw));
}

/**
 * The JSON text of a pin: the pin itself when it starts with '{', otherwise its base64 decoded
 * (Node's 'base64' also reads the URL-safe alphabet) and trimmed, which drops a BOM. installer/build.mjs
 * writes this text, re-encoded as standard base64, into the .env so the gateway reads what the build checked.
 * @param {string} raw
 * @returns {string}
 */
export function pinText(raw) {
  let text = raw.trim();
  if (!text.startsWith('{')) {
    text = Buffer.from(text, 'base64').toString('utf8').trim();
  }
  return text;
}

/** @param {any} k */
function isPublicTestKey(k) {
  return (
    !!k &&
    typeof k === 'object' &&
    ((typeof k.public_key === 'string' && PUBLIC_TEST_KEYS.has(k.public_key)) ||
      (typeof k.key_id === 'string' && PUBLIC_TEST_KEY_ID.test(k.key_id)))
  );
}

/**
 * @param {string | undefined | null} raw the pin as configured
 * @returns {boolean} true when any key in either key array of the pin (payload.keys or top-level
 *   keys, whichever parseRootKeySet picks) is a published one. A pin that is unset or cannot be
 *   decoded is false: the verifier cannot be built from it either, so the gateway stays locked
 *   (root_keyset_invalid) and nothing is trusted.
 */
export function holdsPublicTestKey(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return false;
  let parsed;
  try {
    parsed = decodePin(raw);
  } catch {
    return false;
  }
  return [parsed?.payload?.keys, parsed?.keys].some(
    (keys) => Array.isArray(keys) && keys.some(isPublicTestKey)
  );
}
