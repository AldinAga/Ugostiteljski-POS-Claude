#!/bin/sh
# Pravi aplikacionu ulogu pos_app (bez SUPERUSER, CREATEDB, CREATEROLE) i daje joj vlasnistvo nad bazom.
# Izvrsava ga entrypoint slike postgres SAMO pri prvom pokretanju prazne baze (prazan volumen pgdata).
# Za vec postojecu bazu isti SQL se pusta rucno (README, "Postojeca baza").
# Lozinka dolazi iz POS_APP_PASSWORD kroz psql \getenv (PostgreSQL 15+), ne kroz argv, pa je nema u `ps`.
# Migracije (infrastructure/docker/migrate.js) trebaju samo CREATE SCHEMA drizzle i DDL nad sopstvenim objektima;
# u migracijama nema CREATE EXTENSION ni uloga, pa superkorisnik nije potreban. Nije pokretano nigde.
set -eu
: "${POS_APP_PASSWORD:?POS_APP_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv pw POS_APP_PASSWORD
CREATE ROLE pos_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw';
ALTER DATABASE ugostiteljski_pos OWNER TO pos_app;
REVOKE ALL ON DATABASE ugostiteljski_pos FROM PUBLIC;
SQL
