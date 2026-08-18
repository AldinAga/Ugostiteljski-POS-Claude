#!/usr/bin/env bash
#
# infrastructure/backup/restore-postgres.sh
#
# Inverse of backup-postgres.sh: downloads a named (or "latest") backup from
# S3-compatible object storage, decrypts it if needed, and restores it into
# a target Postgres database via pg_restore.
#
# ── Safety: never let this accidentally hit production ─────────────────────
# This script REFUSES to run unless --confirm-target=<db-name> is passed and
# matches the database name parsed out of --target-database-url (or
# DATABASE_URL). This is deliberately annoying — a restore is a destructive
# operation (it can drop/replace existing objects in the target database)
# and the single most dangerous failure mode is a copy-pasted command
# pointed at the wrong DATABASE_URL. Typing the target db name a second time,
# by hand, forces a human to actually look at what they are about to
# overwrite instead of blindly re-running a saved command.
#
# ── Usage ──────────────────────────────────────────────────────────────────
#   # Restore the latest backup into a scratch/throwaway database:
#   TARGET_DATABASE_URL=postgresql://user:pass@localhost:5432/pos_restore_test \
#   OBJECT_STORAGE_ENDPOINT=https://s3.example.com \
#   OBJECT_STORAGE_REGION=us-east-1 \
#   OBJECT_STORAGE_BUCKET=pos-backups \
#   OBJECT_STORAGE_ACCESS_KEY_ID=... \
#   OBJECT_STORAGE_SECRET_ACCESS_KEY=... \
#   GPG_PASSPHRASE_FILE=/run/secrets/backup-passphrase \
#   ./infrastructure/backup/restore-postgres.sh --backup=latest --confirm-target=pos_restore_test
#
#   # Restore a specific named backup from a local file (no download):
#   ./infrastructure/backup/restore-postgres.sh \
#     --local-file=/tmp/pos-backup-ugostiteljski_pos-20260101T000000Z.dump.gpg \
#     --confirm-target=pos_restore_test \
#     --target-database-url=postgresql://user:pass@localhost:5432/pos_restore_test
#
# Exits non-zero on any failure (set -euo pipefail).

set -euo pipefail

TARGET_DATABASE_URL="${TARGET_DATABASE_URL:-${DATABASE_URL:-}}"
BACKUP_DIR="${BACKUP_DIR:-/tmp/pos-postgres-backups}"
BACKUP_S3_PREFIX="${BACKUP_S3_PREFIX:-postgres-backups/}"

OBJECT_STORAGE_ENDPOINT="${OBJECT_STORAGE_ENDPOINT:-}"
OBJECT_STORAGE_REGION="${OBJECT_STORAGE_REGION:-us-east-1}"
OBJECT_STORAGE_BUCKET="${OBJECT_STORAGE_BUCKET:-}"
OBJECT_STORAGE_ACCESS_KEY_ID="${OBJECT_STORAGE_ACCESS_KEY_ID:-}"
OBJECT_STORAGE_SECRET_ACCESS_KEY="${OBJECT_STORAGE_SECRET_ACCESS_KEY:-}"
OBJECT_STORAGE_FORCE_PATH_STYLE="${OBJECT_STORAGE_FORCE_PATH_STYLE:-false}"

GPG_PASSPHRASE_FILE="${GPG_PASSPHRASE_FILE:-}"

BACKUP_NAME="latest"
LOCAL_FILE=""
CONFIRM_TARGET=""
DROP_EXISTING="false"

usage() {
  cat <<'EOF'
Usage: restore-postgres.sh --confirm-target=<db-name> [options]

Required:
  --confirm-target=<db-name>   Must exactly match the database name in
                                --target-database-url / TARGET_DATABASE_URL /
                                DATABASE_URL. The script refuses to run
                                without this — see the safety note in the
                                header comment.

Options:
  --backup=<name|latest>       Object key (relative to BACKUP_S3_PREFIX) to
                                restore, or "latest" (default) to restore the
                                most recently uploaded backup.
  --local-file=<path>          Restore from a local file instead of
                                downloading from object storage (skips S3
                                entirely; still requires --confirm-target).
  --target-database-url=<url>  Overrides TARGET_DATABASE_URL/DATABASE_URL.
  --drop-existing               Drop and recreate the target database before
                                restoring (via `pg_restore --clean --if-exists`
                                against the existing db, i.e. objects inside
                                the db are dropped, not the db itself — see
                                comment above pg_restore invocation for why).
  -h, --help                    Show this help.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --backup=*) BACKUP_NAME="${arg#*=}" ;;
    --local-file=*) LOCAL_FILE="${arg#*=}" ;;
    --target-database-url=*) TARGET_DATABASE_URL="${arg#*=}" ;;
    --confirm-target=*) CONFIRM_TARGET="${arg#*=}" ;;
    --drop-existing) DROP_EXISTING="true" ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "Unknown argument: $arg" >&2
      usage
      exit 1
      ;;
  esac
done

log() { echo "[restore-postgres] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >&2; }
die() { log "ERROR: $*"; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command '$1' not found on PATH"
}

# ── Preconditions ────────────────────────────────────────────────────────
[ -n "$TARGET_DATABASE_URL" ] || die "TARGET_DATABASE_URL (or DATABASE_URL / --target-database-url) is required"
require_cmd pg_restore

target_db_name="$(printf '%s' "$TARGET_DATABASE_URL" | sed -E 's#^[^/]+/([^?]+).*$#\1#' 2>/dev/null || true)"
[ -n "$target_db_name" ] || die "could not parse a database name out of the target connection string"

[ -n "$CONFIRM_TARGET" ] || die "--confirm-target=<db-name> is required — refusing to guess the restore target. See the safety note in this script's header comment."
if [ "$CONFIRM_TARGET" != "$target_db_name" ]; then
  die "--confirm-target='$CONFIRM_TARGET' does not match the target database name '$target_db_name' parsed from the connection string. Aborting — this check exists specifically to prevent restoring into the wrong database."
fi

mkdir -p "$BACKUP_DIR"

# ── 1. Obtain the backup file (local, or download from object storage) ────
if [ -n "$LOCAL_FILE" ]; then
  [ -f "$LOCAL_FILE" ] || die "local file not found: $LOCAL_FILE"
  restore_source="$LOCAL_FILE"
  log "Using local backup file: $restore_source"
else
  require_cmd aws
  [ -n "$OBJECT_STORAGE_ENDPOINT" ] || die "OBJECT_STORAGE_ENDPOINT is required (or use --local-file)"
  [ -n "$OBJECT_STORAGE_BUCKET" ] || die "OBJECT_STORAGE_BUCKET is required (or use --local-file)"
  [ -n "$OBJECT_STORAGE_ACCESS_KEY_ID" ] || die "OBJECT_STORAGE_ACCESS_KEY_ID is required (or use --local-file)"
  [ -n "$OBJECT_STORAGE_SECRET_ACCESS_KEY" ] || die "OBJECT_STORAGE_SECRET_ACCESS_KEY is required (or use --local-file)"

  aws_config_dir="$(mktemp -d)"
  trap 'rm -rf "$aws_config_dir"' EXIT

  if [ "$OBJECT_STORAGE_FORCE_PATH_STYLE" = "true" ]; then
    cat > "$aws_config_dir/config" <<EOF
[default]
region = ${OBJECT_STORAGE_REGION}
s3 =
  addressing_style = path
EOF
  else
    cat > "$aws_config_dir/config" <<EOF
[default]
region = ${OBJECT_STORAGE_REGION}
EOF
  fi

  export AWS_CONFIG_FILE="$aws_config_dir/config"
  export AWS_ACCESS_KEY_ID="$OBJECT_STORAGE_ACCESS_KEY_ID"
  export AWS_SECRET_ACCESS_KEY="$OBJECT_STORAGE_SECRET_ACCESS_KEY"
  export AWS_DEFAULT_REGION="$OBJECT_STORAGE_REGION"

  if [ "$BACKUP_NAME" = "latest" ]; then
    log "Resolving latest backup under s3://${OBJECT_STORAGE_BUCKET}/${BACKUP_S3_PREFIX}"
    s3_key="$(aws s3api list-objects-v2 \
      --endpoint-url "$OBJECT_STORAGE_ENDPOINT" \
      --bucket "$OBJECT_STORAGE_BUCKET" \
      --prefix "$BACKUP_S3_PREFIX" \
      --query 'sort_by(Contents, &LastModified)[-1].Key' \
      --output text)"
    [ -n "$s3_key" ] && [ "$s3_key" != "None" ] || die "no backups found under s3://${OBJECT_STORAGE_BUCKET}/${BACKUP_S3_PREFIX}"
  else
    s3_key="${BACKUP_S3_PREFIX}${BACKUP_NAME}"
  fi

  restore_source="$BACKUP_DIR/$(basename "$s3_key")"
  log "Downloading s3://${OBJECT_STORAGE_BUCKET}/${s3_key} -> $restore_source"
  aws s3 cp "s3://${OBJECT_STORAGE_BUCKET}/${s3_key}" "$restore_source" \
    --endpoint-url "$OBJECT_STORAGE_ENDPOINT"
fi

# ── 2. Decrypt if needed ────────────────────────────────────────────────
dump_file="$restore_source"
case "$restore_source" in
  *.gpg)
    require_cmd gpg
    dump_file="${restore_source%.gpg}"
    log "Decrypting $restore_source -> $dump_file"
    if [ -n "$GPG_PASSPHRASE_FILE" ]; then
      gpg --batch --yes --passphrase-file "$GPG_PASSPHRASE_FILE" \
        --output "$dump_file" --decrypt "$restore_source"
    else
      # Asymmetric: relies on the private key being present in the local
      # gpg keyring (never bundled with this script — must be provisioned
      # out-of-band onto whatever host performs restores).
      gpg --batch --yes --output "$dump_file" --decrypt "$restore_source"
    fi
    ;;
  *)
    log "Backup file is not .gpg-suffixed — assuming it is an unencrypted dump"
    ;;
esac

# ── 3. Restore via pg_restore ───────────────────────────────────────────
# --clean --if-exists drops existing objects (tables/indexes/etc.) inside
# the target database before recreating them from the dump, so this is safe
# to run against a target database that already has an old/partial schema
# in it (e.g. a throwaway restore-test database reused across drills) —
# it does NOT drop the database itself, only the objects inside it, so the
# connection role/grants on the database itself are untouched.
# --no-owner --no-privileges avoids failing on role names that may not
# exist in the target environment (mirrors --no-owner --no-privileges used
# at dump time in backup-postgres.sh).
restore_flags=(--clean --if-exists --no-owner --no-privileges --dbname "$TARGET_DATABASE_URL")
if [ "$DROP_EXISTING" != "true" ]; then
  # Without --drop-existing we still pass --clean --if-exists (safe/idempotent
  # either way); the flag exists mainly for readability/intent at the call
  # site and to leave room for a future --create (drop+recreate the DB
  # itself) mode if ever needed.
  :
fi

log "Restoring $dump_file into $target_db_name (pg_restore ${restore_flags[*]})"
pg_restore "${restore_flags[@]}" "$dump_file"

log "Restore complete into database '$target_db_name'."
log "Run the sanity checks in docs/runbooks/backup-restore-drill.md before trusting this restore."
