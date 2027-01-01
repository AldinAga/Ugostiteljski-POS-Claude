#!/bin/sh
# Run the NAS frontend build with local artifacts in place of pnpm and Expo builds.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd -P)"
ROOT="$(cd "$HERE/../.." && pwd -P)"
T="$(mktemp -d "$HERE/.build-test.XXXXXX")"
case "$(cd "$T" && pwd -P)" in
  "$HERE"/.build-test.*) trap 'rm -rf "$T"' EXIT ;;
  *) exit 1 ;;
esac

export POS_BUILD_FIXTURE="$T" NAS_HOST=localhost TENANT_ID=tenant LOCATION_ID=location
export PATH="$T/bin:$PATH"
src="$T/src"
owner="$src/apps/owner-mobile"
mkdir -p "$T/bin" "$src/infrastructure/docker" "$owner/scripts" "$owner/node_modules/expo/bin"

# Relocate the NAS mounts and Corepack bin directory into the fixture.
sed 's|/ci/pos/src|${POS_BUILD_FIXTURE}/src|g; s|/ci/pos/stage|${POS_BUILD_FIXTURE}/stage|g;
     s| /tmp/bin$| "${POS_BUILD_FIXTURE}/bin"|; s|/tmp/bin:|${POS_BUILD_FIXTURE}/bin:|' \
  "$HERE/build.sh" > "$T/build.sh"
cp "$ROOT/infrastructure/docker/nginx-spa.conf" "$ROOT/infrastructure/docker/nginx-spa-owner.conf" \
  "$src/infrastructure/docker/"
cp "$ROOT/apps/owner-mobile/scripts/check-web-dist.mjs" "$owner/scripts/"

printf '#!/bin/sh\nexit 0\n' > "$T/bin/corepack"
cat > "$T/bin/pnpm" <<'EOF'
#!/bin/sh
set -eu
case "$2" in
  '@pos/admin-web...') mkdir -p apps/admin-web/.next/standalone apps/admin-web/.next/static ;;
  '@pos/pos-web...') mkdir -p apps/pos-web/dist ;;
  '@pos/kds-web...') mkdir -p apps/kds-web/dist ;;
  '@pos/guest-web...') mkdir -p apps/guest-web/dist ;;
  *) exit 2 ;;
esac
EOF
chmod +x "$T/bin/corepack" "$T/bin/pnpm"

cat > "$owner/node_modules/expo/bin/cli.js" <<'EOF'
const { mkdirSync, writeFileSync } = require('node:fs');
const bundle = '_expo/static/js/web/entry-fixture.js';
mkdirSync('dist-web/_expo/static/js/web', { recursive: true });
writeFileSync(`dist-web/${bundle}`, 'globalThis.appStarted = true;');
const end = process.env.POS_BUILD_VALID === '1' ? '</script></body>' : '';
writeFileSync('dist-web/index.html', `<body><script src="/${bundle}" defer>${end}`);
EOF

staged="$T/stage/spa/html/owner-mobile-web"
if POS_BUILD_VALID=0 sh "$T/build.sh" frontends > "$T/log" 2>&1 ||
  ! grep -q 'nema ulazne skripte' "$T/log" || [ -e "$staged" ]; then
  cat "$T/log" >&2
  echo 'FAIL: NAS must reject an invalid export before staging it' >&2
  exit 1
fi
echo 'ok: invalid owner web export stops NAS staging'

POS_BUILD_VALID=1 sh "$T/build.sh" frontends
test -f "$staged/index.html"
test -f "$staged/_expo/static/js/web/entry-fixture.js"
echo 'ok: valid owner web export is staged'
