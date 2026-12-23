# CI korak: vendor integrity (za vlasnika)

Izmena `.github/workflows/ci.yml` je vlasnikova (token ovde nema `workflow` dozvolu), pa je korak
pripremljen ovde, spreman za lepljenje. Korak pada kad neki tarball u `vendor/platform/` nije bajt
po bajt onaj koji je Platform Kit objavio (`releases.json`). Ne treba instalaciju ni tajnu, a vezan je
za jedan commit kita, pa se ne pomera kad se pomeri master kita.

## Gde ga staviti

U posao `setup`, posle `Setup Node.js` (red 74-78) i pre `Install dependencies (frozen)` (red 80),
da pad stigne pre instalacije. `NODE_VERSION` je 20; skripta je ESM sa top-level `await` i traži
Node 20 ili noviji.

## YAML

Blok je bez uvlačenja, jer ga Prettier tako formatira u markdown-u. Pri lepljenju uvuci svaki red za
6 razmaka, kao ostali koraci pod `steps:` (na primer `- name: Setup Node.js` u redu 74).

```yaml
- name: Vendor integrity (vendored platform-* tarballs match the kit release)
  env:
    KIT_SHA: e86780b734c42d4bf4664d7171c0e6966a1d729c # kit: licensing 0.9.2, money 0.3.0, fiscal-rs 0.1.2, onboarding 0.1.0, legal-ids-rs 0.1.0, format-rs 0.1.0
  run: |
    set -euo pipefail
    curl -fsSL "https://raw.githubusercontent.com/AldinAga/Platform-Kit-Claude/${KIT_SHA}/tools/check-vendored-licensing.mjs" -o "$RUNNER_TEMP/check-vendored-licensing.mjs"
    shopt -s nullglob
    files=(vendor/platform/platform-licensing-*.tgz vendor/platform/platform-money-*.tgz vendor/platform/platform-fiscal-rs-*.tgz vendor/platform/platform-onboarding-*.tgz vendor/platform/platform-legal-ids-rs-*.tgz)
    [ "${#files[@]}" -gt 0 ] || { echo "no vendored platform tarball found"; exit 1; }
    for f in "${files[@]}"; do
      node "$RUNNER_TEMP/check-vendored-licensing.mjs" --ref "$KIT_SHA" "$f"
    done
```

Skripta se preuzima u `$RUNNER_TEMP` i pokreće kao fajl (ne kroz cev u `node`), pa neuspelo
preuzimanje ne može pokrenuti pola skripte. Izlazni kodovi: 0 poklapa se, 1 tarball nije izdanje,
2 nepoznata verzija, loše ime ili nečitljiv `releases.json`; bilo koji nenulti pada korak.

## Šta je izmereno (ne i pokrenuto u CI-ju)

Skripta kita na tom commit-u (`02a693ce`, podržava i `legal-ids-rs`) pokrenuta lokalno sa
`--releases` nad tarball-ovima sa mastera (`45ecb2bd`; ovaj repo ne vendoruje `legal-ids-rs`, pa je
njegov obrazac u spisku samo za budućnost, `nullglob` ga preskače): licensing 0.7.1, money 0.3.0,
fiscal-rs 0.1.2 i onboarding 0.1.0 svi izlaze sa 0 i
ispisuju "matches the released tarball". Kontrola: money 0.3.0 sa jednim izmenjenim bajtom izlazi
sa 1 i ispisuje `MISMATCH`. Korak u pravom CI-ju (preuzimanje sa `raw.githubusercontent.com`) nije
pokretan, jer ga nema u `ci.yml` dok ga vlasnik ne doda.

Ako repo ikad vendoruje verziju koja nije u `releases.json` (na primer money 0.2.1), korak pada sa 2,
dok se `KIT_SHA` ne podigne ili verzija ne zameni. `KIT_SHA` se podiže u istom PR-u koji vendoruje
novu verziju.
