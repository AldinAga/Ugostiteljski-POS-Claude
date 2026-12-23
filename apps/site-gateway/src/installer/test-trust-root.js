/**
 * "Does this pinned licence key set hold a publicly known test key?" The one implementation, used
 * by config/index.ts (the gateway refuses to start in production) and by installer/build.mjs (a
 * production build refuses to ship it), so the two can never disagree.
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
 * @param {string | undefined | null} raw a pin: JSON or base64 of it, a bare or a signed key set
 * @returns {boolean} true when any key in it is a published test key. A value that is not a key
 *   set is false: parseRootKeySet reports that at its own call.
 */
export function holdsPublicTestKey(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return false;
  try {
    const text = raw.trim();
    const parsed = JSON.parse(
      text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8')
    );
    const keys = parsed?.payload?.keys ?? parsed?.keys;
    if (!Array.isArray(keys)) return false;
    return keys.some(
      (k) =>
        k &&
        typeof k === 'object' &&
        ((typeof k.public_key === 'string' && PUBLIC_TEST_KEYS.has(k.public_key)) ||
          (typeof k.key_id === 'string' && PUBLIC_TEST_KEY_ID.test(k.key_id)))
    );
  } catch {
    return false;
  }
}
