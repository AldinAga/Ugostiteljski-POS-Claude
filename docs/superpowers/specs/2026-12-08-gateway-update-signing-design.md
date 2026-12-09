# Gateway update signing: design

Date: 2026-12-08. Status: proposal. The signing step and key handling below are not implemented; section "What exists today" says what is.

## What exists today

- Gateway (`apps/site-gateway/src/update/`, uncommitted at time of writing): `verifyManifestSignature` checks a
  base64 Ed25519 signature over the canonical JSON (sorted keys) of every manifest field except
  `signature`. `parseTrustedKeys` and `verifyManifestWithKeys` pick the public key by `keyId` from a set
  (`UPDATE_TRUSTED_PUBLIC_KEY`, entries `keyId:base64Spki`; a bare key still works and does not bind keyId).
  A missing `keyId`, an unknown `keyId` or a bad signature gives outcome `failed` with a reason.
- Gateway fetch contract (`update-worker.ts`): `GET {origin}/updates/{channel}/site-gateway/{version}/manifest.json`.
  Manifest fields: `version, channel, bundleUrl, bundleSha256, publishedAt, keyId, signature`. Then it GETs `bundleUrl`.
  `bundleBytes` and `nodeAbi` (release step, plan Task 2) are not in the gateway's manifest type yet. If the signer
  includes them they are covered, because the signed payload is every field except `signature`.
- Release build (plan Task 2): writes the bundle zip, its SHA-256 and an UNSIGNED manifest template. It never sees the key.
- Cloud-api (`apps/cloud-api/src/modules/updates/`, registered in `app.module.ts`): reads
  `${UPDATES_DIR}/{channel}/site-gateway/{version}/manifest.json` and the bundle zip next to it, and serves them at
  the gateway's URLs (`.../manifest.json` and `.../{file}.zip`). It returns the manifest verbatim and never signs.
  It answers 404 with a reason when the manifest has no `signature` or `keyId`, and serves only the zip named by the
  manifest's `bundleUrl`. An optional `?nodeAbi=` returns 404 on mismatch; the gateway does not send it yet.
  The release step must therefore set `bundleUrl` to the cloud-api URL of that zip.

Not implemented: the signing script, key generation, and `nodeAbi`/`bundleBytes` in the gateway's manifest type.
Not verified end to end (gateway against a running cloud-api).

## Who holds the private key

The owner, offline. The key is generated once on a machine that is not the build server and not
cloud-api. It is never stored in the repository, in CI secrets, on the NAS, or in cloud-api config.
Cloud-api only ever serves already-signed files, so a cloud-api or NAS compromise can withhold an
update but cannot forge one.

Backup: one encrypted copy on an offline medium kept by the owner, a second copy in a different
physical place. Losing every copy means no further updates can be trusted until a new installer ships
a new public key (see rotation).

## Signature format

Keep what the gateway already verifies, and extend it by one field rather than invent a second scheme.

- Algorithm: Ed25519, raw (no prehash). Public key SPKI DER base64, private key PKCS8 DER base64.
- Signed bytes: UTF-8 of `canonicalize(manifest minus signature)`, the same recursive sorted-key JSON
  the gateway uses today. `keyId`, `version`, `bundleSha256`, `bundleUrl`, `bundleBytes`, `nodeAbi`
  are all inside the signed payload, so none can be swapped independently.
- Detached form: `manifest.json` carries `signature` inline (as the gateway code expects), so there is
  no second file to lose or mismatch. A signature over the manifest is a signature over the bundle
  through `bundleSha256`.
- `keyId`: short string, for example `rel-2026-1`, naming which public key verifies this manifest.
  Required on signed manifests.

The bundle zip itself is not signed separately. The gateway recomputes SHA-256 of the downloaded bytes
and compares it with the signed `bundleSha256` and `bundleBytes` before extracting anything.

## Key set and rotation

The gateway ships a set of accepted public keys, `{ keyId: publicKeyB64 }`, baked into the installer
(plus an optional entry in the install's config file, owner-controlled, for emergency adds).

- Verification picks the key by the manifest's `keyId`. Unknown `keyId` means reject.
- Rotation: generate the new key, ship an update signed with the OLD key whose bundle contains a gateway
  that trusts both. After the fleet has moved, sign new releases with the new key. Retire the old key
  from the set in a later release.
- Compromise: ship a new installer with the old key removed. Gateways cannot be fixed remotely by a
  manifest alone, because a manifest signed by the compromised key is what the attacker would use. This
  is the main reason the key stays offline.
- The set is a list, so two keys can overlap for as long as the rollout needs.

## Where signing happens

1. CI or the owner's machine runs `node installer/build.mjs --update-zip`. Output: bundle zip,
   `manifest.unsigned.json`.
2. The owner runs a small signing script on the offline machine: reads `manifest.unsigned.json`, adds
   `keyId` and `signature`, writes `manifest.json`. It checks that the zip next to it matches
   `bundleSha256` and `bundleBytes` before signing, and refuses otherwise.
3. The owner copies `bundle-<version>.zip` and `manifest.json` into `${UPDATES_DIR}/gateway/` on the
   cloud-api host (the manifest last, so a half-copied release is never advertised).

Release and serving rules that cloud-api relies on:

- The release writes `manifest.json` to a temporary file in the same directory and then renames it.
  A rename is atomic; a plain overwrite can be read half-written. If it is read half-written anyway,
  cloud-api answers 503 with `Retry-After: 5` (not 500) and the gateway retries. A manifest over
  64 KiB is refused with 500.
- The bundle is served with `Content-Disposition: attachment` and `Cache-Control: no-store`. Its size on
  disk must equal `bundleBytes` in the manifest, otherwise cloud-api answers 500 and logs both sizes.
- `TRUST_PROXY_HOPS` must match the real number of proxies in front of cloud-api. The manifest and
  bundle routes are public and throttled per client IP (30 and 10 requests per minute). With the value
  too low, every site behind the proxy shares one IP and one site's polling throttles the others.
  With it too high, a client can forge its IP through `X-Forwarded-For` and sidestep the throttle.

The signing script does not exist yet. It belongs in `installer/` next to `build.mjs`, and it is the
only code that touches the private key.

## What the gateway does when the signature is missing or wrong

Reject, do not install, keep running the current version. Specifically:

- `signature` absent, `keyId` absent, `keyId` not in the key set, or verification returns false: outcome
  `failed` with reason `manifest signature verification failed`, reported through the existing
  `OutcomeReporter`. Nothing is downloaded.
- Cloud-api refusing unsigned manifests is a courtesy, not a control. The gateway decides from the signature itself.
- No "allow unsigned" setting in production builds. A development override, if wanted, is a separate
  decision (see open questions) and must be impossible to enable from the update channel itself.
- Replay: the gateway already refuses a manifest whose version is not newer than the running one, which
  blocks rollback to an older signed release.

## Open questions for the owner

1. Where does the private key live, and on which machine do you sign? This design assumes an offline
   machine you control. If you want signing in CI, say so; it changes the compromise story.
2. Who holds the backup copies, and what is the procedure if you are unavailable?
3. Do you want a development override that accepts unsigned manifests (for the Sandbox test machine
   only)? If yes, it should be a compile-time flag in a dev installer, not a runtime setting.
4. Key rotation cadence: only on compromise, or on a schedule (for example yearly)?
5. Cloud-api already refuses to serve a manifest without signature and keyId. Is that the behaviour you want for the Sandbox machine too?
6. Channels are now a directory level (`{channel}/site-gateway/{version}`). Who decides which channel a site is on is the existing update-channel endpoint, not this route.
7. Per-site staged rollout and a kill switch (stop offering a bad version without a new release) are not
   covered here.
