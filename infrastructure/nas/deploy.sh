#!/usr/bin/env bash
# Ships a commit of this repo to the Synology NAS and (re)deploys the always-on
# staging stack there (compose project claude-pos). Run from Git Bash on a
# machine holding ~/.ssh/synology_claude_ci:
#
#   infrastructure/nas/deploy.sh             # deploy HEAD
#   infrastructure/nas/deploy.sh master      # deploy another ref
#   DRY_RUN=1 infrastructure/nas/deploy.sh   # print what would run on the NAS
#
# Only committed content is deployed (git archive): uncommitted edits never
# reach the NAS. All NAS-side logic lives in remote-deploy.sh, which runs from
# the unpacked tree; this script passes it two plain words, so nothing here
# depends on a `$` surviving two shells.
set -euo pipefail

REF="${1:-HEAD}"
NAS_HOST="${NAS_HOST:-192.168.1.199}"
NAS="claude-ci@$NAS_HOST"
KEY="$HOME/.ssh/synology_claude_ci"
ROOT=/volume1/ci/pos

cd "$(git rev-parse --show-toplevel)"
SHA="$(git rev-parse --short "$REF")"

if [ "${DRY_RUN:-0}" = 1 ]; then
  nas() { printf 'NAS> %s\n' "$*"; cat >/dev/null; }
else
  nas() { ssh -i "$KEY" -o BatchMode=yes -o LogLevel=ERROR "$NAS" "$@"; }
fi

# One deploy at a time: two of them wipe each other's $ROOT/src in the middle of a build and both
# fail, leaving staging half updated (2026-11-23). mkdir is atomic, so it is the lock. A lock older
# than two hours belongs to a deploy that died without cleaning up, and is cleared first.
LOCK="$ROOT/deploy.lock"
if ! nas "mkdir -p $ROOT; find $LOCK -maxdepth 0 -mmin +120 -exec rmdir {} + 2>/dev/null; mkdir $LOCK" </dev/null; then
  echo "another deploy is running on $NAS_HOST (lock $LOCK, see error above). Wait for it to finish." >&2
  echo "If none is running: ssh -i \"$KEY\" $NAS rmdir $LOCK" >&2
  exit 1
fi
trap 'nas "rmdir $LOCK" </dev/null' EXIT

echo "==> $SHA: shipping source to $NAS_HOST:$ROOT/src"
# Synology SFTP is chrooted, so scp to an absolute path fails; tar over ssh.
nas "rm -rf $ROOT/src && mkdir -p $ROOT/src" </dev/null
git archive --format=tar "$REF" | nas "tar -x -C $ROOT/src"

nas "sh $ROOT/src/infrastructure/nas/remote-deploy.sh $SHA $NAS_HOST" </dev/null

echo "==> staging $SHA:"
echo "    admin-web          http://$NAS_HOST:13001"
echo "    guest-web          http://$NAS_HOST:13005"
echo "    owner-mobile-web   http://$NAS_HOST:13006"
echo "    pos-web            http://$NAS_HOST:18081"
echo "    kds-web            http://$NAS_HOST:18082"
echo "    site-gateway       http://$NAS_HOST:13100/admin"
echo "    cloud-api          http://$NAS_HOST:13000/api/v1/health/live"
