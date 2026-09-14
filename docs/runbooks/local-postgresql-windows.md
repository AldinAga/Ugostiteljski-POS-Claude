# Local PostgreSQL 16 on Windows

The cloud API's real-database test tier uses this URL:

```text
postgresql://postgres:postgres@localhost:5432/ugostiteljski_pos
```

The portable installation and database cluster live under the ignored
`apps/cloud-api/.pgportable/` directory:

- PostgreSQL binaries: `apps/cloud-api/.pgportable/pgsql/bin/`
- active data directory: `apps/cloud-api/.pgportable/data16/`
- server logs: `apps/cloud-api/.pgportable/postgres16.stdout.log` and
  `apps/cloud-api/.pgportable/postgres16.stderr.log`

All commands below run from the repository root in PowerShell.

## First-time setup

Extract `apps/cloud-api/pg-portable.zip` into
`apps/cloud-api/.pgportable/`. The archive is rooted at `pgsql/`; the server
needs its `bin`, `lib`, and `share` trees. A full `Expand-Archive` extraction
also works but includes the unneeded pgAdmin bundle.

Initialize a fresh cluster with the credentials used by `.env.local`:

```powershell
$pgRoot = Join-Path (Resolve-Path .) 'apps/cloud-api/.pgportable'
$passwordFile = Join-Path $pgRoot 'initdb-password.txt'

try {
  Set-Content -LiteralPath $passwordFile -Value 'postgres' -NoNewline
  & "$pgRoot/pgsql/bin/initdb.exe" `
    -D "$pgRoot/data16" `
    -U postgres `
    --pwfile="$passwordFile" `
    --auth-host=scram-sha-256 `
    --auth-local=trust `
    --encoding=UTF8 `
    --no-locale
} finally {
  Remove-Item -LiteralPath $passwordFile -ErrorAction SilentlyContinue
}
```

On a first initialization, start the server and create the application
database before applying migrations:

```powershell
$env:PGPASSWORD = 'postgres'
& "$pgRoot/pgsql/bin/createdb.exe" `
  -h localhost -p 5432 -U postgres -E UTF8 ugostiteljski_pos
```

## Start, check, and stop

Start PostgreSQL as a hidden background process:

```powershell
$pgRoot = Join-Path (Resolve-Path .) 'apps/cloud-api/.pgportable'
$postgres = Join-Path $pgRoot 'pgsql/bin/postgres.exe'
$data = Join-Path $pgRoot 'data16'

Start-Process `
  -FilePath $postgres `
  -ArgumentList "-D `"$data`" -p 5432" `
  -WorkingDirectory (Split-Path -Parent $postgres) `
  -RedirectStandardOutput (Join-Path $pgRoot 'postgres16.stdout.log') `
  -RedirectStandardError (Join-Path $pgRoot 'postgres16.stderr.log') `
  -WindowStyle Hidden
```

Use the server tools for readiness and status:

```powershell
& "$pgRoot/pgsql/bin/pg_isready.exe" -h localhost -p 5432
& "$pgRoot/pgsql/bin/pg_ctl.exe" status -D "$pgRoot/data16"
```

Stop it cleanly:

```powershell
& "$pgRoot/pgsql/bin/pg_ctl.exe" stop -D "$pgRoot/data16" -m fast -w -t 30
```

`pg_ctl start` can fail in restricted Windows sessions while creating its
restricted token even when `postgres.exe` itself works. The direct hidden
process above avoids that wrapper; `pg_ctl status` and `pg_ctl stop` remain
usable.

## Migrate and run the real-PostgreSQL tier

Load the checked local URL explicitly because the test runner reads
`DATABASE_URL` from the process environment; it does not parse `.env.local`:

```powershell
$databaseLine = Get-Content 'apps/cloud-api/.env.local' |
  Where-Object { $_ -match '^DATABASE_URL=' } |
  Select-Object -First 1
$env:DATABASE_URL = $databaseLine.Substring('DATABASE_URL='.Length)

pnpm.cmd --filter @ugostiteljski-pos/cloud-api db:migrate
pnpm.cmd --filter @ugostiteljski-pos/cloud-api test:postgres
```

Never run `drizzle-kit generate` for this repository. Migrations `0014` and
later are hand-written, and `CLAUDE.md` documents the migration and journal
rules.

An authenticated server check independent of Jest is:

```powershell
$env:PGPASSWORD = 'postgres'
& "$pgRoot/pgsql/bin/psql.exe" `
  -h localhost -p 5432 -U postgres -d ugostiteljski_pos `
  -c 'select version(), current_database(), current_user;'
```
