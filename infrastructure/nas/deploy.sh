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
FULL_SHA="$(git rev-parse --verify "$REF^{commit}")"

# CI gate: the GitHub Actions run "CI" for exactly this commit must have concluded success.
# ci.yml only runs by hand (Actions tab, or `gh workflow run CI --ref <branch>`), and the commit
# must be pushed first. SKIP_CI_GATE=1 deploys anyway, loudly; use it only for a deliberate
# hotfix, never to get past a red run.
GH_REPO="${GH_REPO:-$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##')}"
if [ "${SKIP_CI_GATE:-0}" = 1 ]; then
  echo "==> WARNING: CI gate skipped (SKIP_CI_GATE=1) for $SHA" >&2
elif [ "${DRY_RUN:-0}" = 1 ]; then
  echo "==> dry run: would require a green CI run for $FULL_SHA in $GH_REPO"
else
  echo "==> $SHA: GitHub Actions run for this exact commit ($GH_REPO)"
  GREEN_URL="$(gh run list -R "$GH_REPO" --workflow CI --commit "$FULL_SHA" --json conclusion,status,url --limit 20 \
    --jq '[.[] | select(.status == "completed" and .conclusion == "success")][0].url // empty')" \
    || { echo "could not ask GitHub for the CI runs of $SHA (gh installed and logged in?)" >&2; exit 1; }
  if [ -z "$GREEN_URL" ]; then
    echo "No green CI run for $FULL_SHA in $GH_REPO. Push the commit, start CI" >&2
    echo "(gh workflow run CI --ref <branch> -R $GH_REPO), wait for it to pass, then deploy again." >&2
    exit 1
  fi
  echo "   green: $GREEN_URL"
fi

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
# The exit status is the truth: 0 only when every step below succeeded. On any other status the
# trap names the step that failed (255 is ssh itself failing: connection lost, key refused), so the
# log never ends on a silent non-zero code. Releasing the lock must not change that status.
STEP="zaključavanje"
on_exit() {
  rc=$?
  nas "rmdir $LOCK" </dev/null || true
  if [ "$rc" -ne 0 ]; then
    echo "==> DEPLOY NIJE USPEO u koraku: $STEP (izlazni kod $rc). Proveri poruke iznad." >&2
    [ "$rc" -eq 255 ] && echo "    Kod 255 znači da je ssh veza prekinuta ili odbijena; proveri stanje na NAS-u pre ponavljanja." >&2
  fi
  exit "$rc"
}
trap on_exit EXIT

echo "==> $SHA: shipping source to $NAS_HOST:$ROOT/src"
# Synology SFTP is chrooted, so scp to an absolute path fails; tar over ssh.
# Active signing key of Centralni admin before the deploy, so the report can tell if it changed.
KEY_BEFORE=""
if [ "${DRY_RUN:-0}" != 1 ]; then
  KEY_BEFORE="$(curl -s -m 10 "http://$NAS_HOST:4100/v1/keys" 2>/dev/null | grep -o '"key_id":"[^"]*"' | head -1 | sed 's/.*:"\(.*\)"/\1/' || true)"
fi

STEP="slanje izvornog koda na NAS"
nas "rm -rf $ROOT/src && mkdir -p $ROOT/src" </dev/null
git archive --format=tar "$REF" | nas "tar -x -C $ROOT/src"

STEP="deploy na NAS-u (remote-deploy.sh: backup, migracije, podizanje, čišćenje, manifest)"
nas "sh $ROOT/src/infrastructure/nas/remote-deploy.sh $SHA $NAS_HOST" </dev/null
STEP="provera posle deploya"
if [ "${DRY_RUN:-0}" != 1 ]; then
  bash "$(dirname "$0")/post-deploy-report.sh" "$SHA" "$REF" "$NAS_HOST" "$KEY_BEFORE"
fi
STEP="završetak"

echo "==> staging $SHA:"
echo "    admin-web          http://$NAS_HOST:13001"
echo "    guest-web          http://$NAS_HOST:13005"
echo "    owner-mobile-web   http://$NAS_HOST:13006"
echo "    pos-web            http://$NAS_HOST:18081"
echo "    kds-web            http://$NAS_HOST:18082"
echo "    site-gateway       http://$NAS_HOST:13100/admin"
echo "    cloud-api          http://$NAS_HOST:13000/api/v1/health/live"
