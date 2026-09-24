#!/bin/sh
# cloud-api container entrypoint: apply pending DB migrations, then start.
# Set SKIP_MIGRATIONS=1 to bypass (e.g. when migrations are run as a job).
set -e
if [ "${SKIP_MIGRATIONS:-0}" != "1" ]; then
  node /app/migrate.js
fi
exec "$@"
