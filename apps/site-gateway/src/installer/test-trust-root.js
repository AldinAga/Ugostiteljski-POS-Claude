/**
 * "What is this pinned licence key set: nothing, unreadable, a published test key, or fine?" The
 * one implementation, used by config/index.ts (the gateway refuses to start in production), by
 * installer/build.mjs (a production build refuses to ship it) and by parseRootKeySet in
 * licensing/licence-manager.ts for the decoding step, so what the check reads is exactly what the
 * verifier is built from.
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
  let text = raw.trim();
  if (!text.startsWith('{')) {
    text = Buffer.from(text, 'base64').toString('utf8').trim();
  }
  return JSON.parse(text);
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
 * @returns {'empty' | 'unreadable' | 'test-key' | 'ok'}
 *   empty: not set (parseRootKeySet treats it as no pin). test-key: any key in either key array of
 *   the pin is a published one (both arrays are looked at, whichever parseRootKeySet picks).
 *   unreadable: not decodable, or not the shape parseRootKeySet reads (a signed set with
 *   payload.keys, or issued_at with keys); it would leave the gateway without a verifier. ok: a
 *   readable pin with none of the published keys; whether it is the right one is not decided here.
 */
export function classifyPin(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return 'empty';
  let parsed;
  try {
    parsed = decodePin(raw);
  } catch {
    return 'unreadable';
  }
  const payloadKeys = parsed?.payload?.keys;
  const topKeys = parsed?.keys;
  for (const keys of [payloadKeys, topKeys]) {
    if (Array.isArray(keys) && keys.some(isPublicTestKey)) return 'test-key';
  }
  // The same selection as parseRootKeySet: a signed set (payload.type 'keyset') reads payload.keys,
  // anything else needs issued_at and top-level keys.
  const chosen =
    parsed?.payload?.type === 'keyset'
      ? payloadKeys
      : typeof parsed?.issued_at === 'string'
        ? topKeys
        : undefined;
  return Array.isArray(chosen) && chosen.length > 0 ? 'ok' : 'unreadable';
}
