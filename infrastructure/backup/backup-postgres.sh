#!/usr/bin/env bash
#
# infrastructure/backup/backup-postgres.sh
#
# Provider-neutral PostgreSQL backup script for Ugostiteljski POS cloud-api.
# Implements docs/architecture/deployment-topology.md §7.1:
#   - automatski DB backup            -> this script, run on a schedule (cron/systemd timer/CI cron job)
#   - point-in-time recovery          -> NOT implemented here; PITR depends on the managed Postgres
#                                        provider's own WAL-archiving/continuous-backup feature (e.g.
#                                        RDS automated backups, Neon/Supabase branch history, Cloud SQL
#                                        PITR). This script produces discrete, restorable snapshots
#                                        (a `pg_dump -Fc` is NOT a WAL archive), which is the
#                                        provider-neutral piece we can actually own. Document which
#                                        managed provider is chosen and enable its native PITR
#                                        separately once ADR-0014 locks a vendor.
#   - enkriptovani backup             -> gpg (see "Why gpg" below), on by default, --skip-encrypt to opt out
#   - lifecycle retention             -> configurable local + remote deletion of backups older than N days
#   - backup objekata/slika (S3)      -> NOT this script's job; this script backs up the Postgres
#                                        database only. Object storage (tenant logos etc, see
#                                        apps/cloud-api/src/modules/storage/object-storage.service.ts)
#                                        should rely on the provider's own bucket versioning/replication
#                                        (most S3-compatible providers support cross-region replication
#                                        and versioning natively — that is the right layer for object
#                                        backup, not a custom script re-uploading blobs).
#
# ── Why pg_dump -Fc (custom format) ─────────────────────────────────────────
# Custom format is compressed (zlib) by default, restorable with pg_restore
# (supports parallel restore, selective table/schema restore, and --list to
# inspect contents before restoring) and is the format Postgres itself
# recommends for anything beyond trivial scripted `psql < backup.sql`
# restores. Because it is already compressed, this script does NOT gzip the
# dump a second time (that would waste CPU for negligible size reduction on
# already-deflated data).
#
# ── Why gpg for encryption ───────────────────────────────────────────────
# We need a tool that is (a) actually likely to be present on a plain Linux
# server/CI runner without extra install steps, (b) scriptable/non-interactive,
# and (c) supports both "encrypt to a public key, no secret needed on the
# backup host" (asymmetric — the safer default for an automated job) and
# "encrypt with a shared passphrase" (symmetric — simpler for small setups).
# gpg (GnuPG) ships on essentially every Linux distribution by default and
# satisfies both. `age` is a nicer modern tool (smaller attack surface,
# simpler CLI) but is NOT guaranteed preinstalled anywhere and would add a
# hard external dependency this script cannot verify is available; the
# environment this was authored in has `gpg` on PATH but not `age`. If `age`
# is already part of your infrastructure image, swapping it in is a small,
# isolated change (see encrypt_backup() below) — gpg was chosen for
# baseline portability, not because it is technically superior.
#
# ── Why the `aws` CLI for upload ─────────────────────────────────────────
# `aws s3 cp` / `aws s3api` work against ANY S3-compatible endpoint via
# --endpoint-url (AWS S3, MinIO, Backblaze B2, DigitalOcean Spaces,
# Cloudflare R2, ...) — same provider-neutral requirement as
# apps/cloud-api/src/modules/storage/object-storage.service.ts, just from a
# shell script instead of the AWS SDK. `s3cmd`/`rclone` are viable
# alternatives; `aws` was picked because it is the most widely available
# and documented option for cron/CI environments and because its
# `s3api list-objects-v2` output (JSON) makes scripted "find the newest
# object" / "list objects older than N days" logic straightforward.
#
# ── Lifecycle retention: two valid mechanisms, pick one (or both) ────────
# 1. This script deletes objects under the backup prefix older than
#    BACKUP_RETENTION_DAYS after every successful upload (see
#    apply_remote_retention() below). Works on every S3-compatible provider,
#    no bucket configuration required.
# 2. The S3-compatible bucket's own native lifecycle policy (recommended
#    where available — it runs server-side, does not depend on this script
#    ever executing, and survives even if the cron job breaks). Example
#    AWS-compatible lifecycle JSON (apply once via
#    `aws s3api put-bucket-lifecycle-configuration`):
#
#      {
#        "Rules": [{
#          "ID": "expire-postgres-backups",
#          "Filter": { "Prefix": "postgres-backups/" },
#          "Status": "Enabled",
#          "Expiration": { "Days": 30 }
#        }]
#      }
#
#    Not every S3-compatible provider implements bucket lifecycle rules
#    (check before relying on it exclusively); this script's own deletion
#    step is the safe fallback that works everywhere, so it stays on by
#    default. Use --skip-retention if you have configured (1) natively and
#    do not want double-management of the same policy.
#
# ── Usage ──────────────────────────────────────────────────────────────────
#   DATABASE_URL=postgresql://user:pass@host:5432/ugostiteljski_pos \
#   OBJECT_STORAGE_ENDPOINT=https://s3.example.com \
#   OBJECT_STORAGE_REGION=us-east-1 \
#   OBJECT_STORAGE_BUCKET=pos-backups \
#   OBJECT_STORAGE_ACCESS_KEY_ID=... \
#   OBJECT_STORAGE_SECRET_ACCESS_KEY=... \
#   GPG_RECIPIENT=backups@yourdomain.tld \
#   ./infrastructure/backup/backup-postgres.sh
#
# Exits non-zero on any failure (set -euo pipefail) so cron/CI treats a
# broken backup as a build failure, not a silent no-op.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ── Configuration (env vars, with CLI flag overrides below) ────────────────
DATABASE_URL="${DATABASE_URL:-}"
BACKUP_DIR="${BACKUP_DIR:-/tmp/pos-postgres-backups}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
BACKUP_S3_PREFIX="${BACKUP_S3_PREFIX:-postgres-backups/}"

# Reuses the exact same env var names as
# apps/cloud-api/src/modules/storage/object-storage.service.ts /
# infrastructure/docker/.env.example so one .env file can serve both.
OBJECT_STORAGE_ENDPOINT="${OBJECT_STORAGE_ENDPOINT:-}"
OBJECT_STORAGE_REGION="${OBJECT_STORAGE_REGION:-us-east-1}"
OBJECT_STORAGE_BUCKET="${OBJECT_STORAGE_BUCKET:-}"
OBJECT_STORAGE_ACCESS_KEY_ID="${OBJECT_STORAGE_ACCESS_KEY_ID:-}"
OBJECT_STORAGE_SECRET_ACCESS_KEY="${OBJECT_STORAGE_SECRET_ACCESS_KEY:-}"
OBJECT_STORAGE_FORCE_PATH_STYLE="${OBJECT_STORAGE_FORCE_PATH_STYLE:-false}"

GPG_RECIPIENT="${GPG_RECIPIENT:-}"
GPG_PASSPHRASE_FILE="${GPG_PASSPHRASE_FILE:-}"

SKIP_ENCRYPT="false"
SKIP_UPLOAD="false"
SKIP_RETENTION="false"

usage() {
  cat <<'EOF'
Usage: backup-postgres.sh [options]

Options:
  --skip-encrypt          Do NOT encrypt the dump before upload (dev-only; the
                           script refuses to run without this flag unless
                           GPG_RECIPIENT or GPG_PASSPHRASE_FILE is set).
  --skip-upload            Produce the local backup file only, do not upload to
                           object storage (useful for local testing).
  --skip-retention         Do not delete old backups (local or remote) after a
                           successful run.
  --retention-days=N       Override BACKUP_RETENTION_DAYS.
  -h, --help                Show this help.

All other configuration is via environment variables — see the header comment
in this file for the full list (DATABASE_URL, BACKUP_DIR,
OBJECT_STORAGE_*, GPG_RECIPIENT / GPG_PASSPHRASE_FILE, ...).
EOF
}

for arg in "$@"; do
  case "$arg" in
    --skip-encrypt) SKIP_ENCRYPT="true" ;;
    --skip-upload) SKIP_UPLOAD="true" ;;
    --skip-retention) SKIP_RETENTION="true" ;;
    --retention-days=*) BACKUP_RETENTION_DAYS="${arg#*=}" ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "Unknown argument: $arg" >&2
      usage
      exit 1
      ;;
  esac
done

log() { echo "[backup-postgres] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >&2; }
die() { log "ERROR: $*"; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command '$1' not found on PATH"
}

# ── Preconditions ────────────────────────────────────────────────────────
[ -n "$DATABASE_URL" ] || die "DATABASE_URL is required"
require_cmd pg_dump

if [ "$SKIP_UPLOAD" != "true" ]; then
  require_cmd aws
  [ -n "$OBJECT_STORAGE_ENDPOINT" ] || die "OBJECT_STORAGE_ENDPOINT is required (or pass --skip-upload)"
  [ -n "$OBJECT_STORAGE_BUCKET" ] || die "OBJECT_STORAGE_BUCKET is required (or pass --skip-upload)"
  [ -n "$OBJECT_STORAGE_ACCESS_KEY_ID" ] || die "OBJECT_STORAGE_ACCESS_KEY_ID is required (or pass --skip-upload)"
  [ -n "$OBJECT_STORAGE_SECRET_ACCESS_KEY" ] || die "OBJECT_STORAGE_SECRET_ACCESS_KEY is required (or pass --skip-upload)"
fi

if [ "$SKIP_ENCRYPT" != "true" ]; then
  if [ -z "$GPG_RECIPIENT" ] && [ -z "$GPG_PASSPHRASE_FILE" ]; then
    die "refusing to produce an unencrypted backup — set GPG_RECIPIENT (asymmetric, recommended) or GPG_PASSPHRASE_FILE (symmetric), or pass --skip-encrypt to explicitly opt out (dev-only)."
  fi
  require_cmd gpg
fi

mkdir -p "$BACKUP_DIR"

# Extract a filesystem-safe database name from DATABASE_URL for the backup
# filename (best-effort; falls back to "db" if parsing fails).
db_name="$(printf '%s' "$DATABASE_URL" | sed -E 's#^[^/]+/([^?]+).*$#\1#' 2>/dev/null || true)"
[ -n "$db_name" ] || db_name="db"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
dump_file="$BACKUP_DIR/pos-backup-${db_name}-${timestamp}.dump"

# ── 1. Dump (custom format = compressed + point-in-time-flexible restore) ──
log "Dumping database '$db_name' to $dump_file (pg_dump -Fc)"
pg_dump "$DATABASE_URL" -Fc --no-owner --no-privileges -f "$dump_file"
log "Dump complete: $(du -h "$dump_file" | cut -f1)"

upload_file="$dump_file"

# ── 2. Encrypt (optional, on by default) ────────────────────────────────
encrypt_backup() {
  local input="$1"
  local output="${input}.gpg"

  if [ -n "$GPG_RECIPIENT" ]; then
    log "Encrypting with gpg (asymmetric, recipient=$GPG_RECIPIENT)"
    gpg --batch --yes --trust-model always \
      --output "$output" --encrypt --recipient "$GPG_RECIPIENT" "$input"
  else
    log "Encrypting with gpg (symmetric, passphrase file=$GPG_PASSPHRASE_FILE)"
    gpg --batch --yes --cipher-algo AES256 \
      --output "$output" --symmetric --passphrase-file "$GPG_PASSPHRASE_FILE" "$input"
  fi

  # Never leave the plaintext dump next to the encrypted one.
  rm -f "$input"
  printf '%s' "$output"
}

if [ "$SKIP_ENCRYPT" != "true" ]; then
  upload_file="$(encrypt_backup "$dump_file")"
  log "Encrypted backup: $upload_file"
else
  log "WARNING: --skip-encrypt set, uploading an UNENCRYPTED backup. Do not use this in production."
fi

# ── 3. Upload to S3-compatible object storage ───────────────────────────
if [ "$SKIP_UPLOAD" != "true" ]; then
  # Isolated AWS config (path-style addressing when required by the
  # provider, e.g. MinIO) so this script never touches the caller's
  # global ~/.aws/config.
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

  s3_key="${BACKUP_S3_PREFIX}$(basename "$upload_file")"
  log "Uploading to s3://${OBJECT_STORAGE_BUCKET}/${s3_key}"
  aws s3 cp "$upload_file" "s3://${OBJECT_STORAGE_BUCKET}/${s3_key}" \
    --endpoint-url "$OBJECT_STORAGE_ENDPOINT"
  log "Upload complete"

  # ── 4. Remote lifecycle retention (fallback for providers without native
  #        bucket lifecycle rules — see header comment) ──────────────────
  if [ "$SKIP_RETENTION" != "true" ]; then
    log "Applying remote retention: deleting objects under ${BACKUP_S3_PREFIX} older than ${BACKUP_RETENTION_DAYS} days"
    cutoff_epoch=$(( $(date -u +%s) - BACKUP_RETENTION_DAYS * 86400 ))

    aws s3api list-objects-v2 \
      --endpoint-url "$OBJECT_STORAGE_ENDPOINT" \
      --bucket "$OBJECT_STORAGE_BUCKET" \
      --prefix "$BACKUP_S3_PREFIX" \
      --query 'Contents[].[Key,LastModified]' \
      --output text 2>/dev/null | \
    while IFS=$'\t' read -r key last_modified; do
      [ -n "$key" ] || continue
      obj_epoch=$(date -u -d "$last_modified" +%s 2>/dev/null || date -u -j -f "%Y-%m-%dT%H:%M:%S" "${last_modified%%.*}" +%s 2>/dev/null || echo 0)
      if [ "$obj_epoch" -gt 0 ] && [ "$obj_epoch" -lt "$cutoff_epoch" ]; then
        log "Deleting expired backup: $key (last modified $last_modified)"
        aws s3 rm "s3://${OBJECT_STORAGE_BUCKET}/${key}" --endpoint-url "$OBJECT_STORAGE_ENDPOINT" || \
          log "WARNING: failed to delete $key, continuing"
      fi
    done
  fi
else
  log "SKIP_UPLOAD set — backup left at $upload_file"
fi

# ── 5. Local retention (staging dir hygiene, independent of remote) ────────
if [ "$SKIP_RETENTION" != "true" ]; then
  log "Applying local retention: deleting files in $BACKUP_DIR older than ${BACKUP_RETENTION_DAYS} days"
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'pos-backup-*' -mtime "+${BACKUP_RETENTION_DAYS}" -print -delete || true
fi

log "Backup run complete."
