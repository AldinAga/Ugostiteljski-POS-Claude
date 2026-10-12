# NAS staging (Synology, compose project `claude-pos`)

An always-on copy of the local Docker dev stack (`infrastructure/docker/`,
`ugpos-*`) on the Synology NAS at 192.168.1.199. Same apps, same host ports,
reachable from the LAN by IP:port. No reverse proxy, plain HTTP.

| App               | URL                                           |
| ----------------- | --------------------------------------------- |
| admin-web         | http://192.168.1.199:13001                    |
| central-admin-web | http://192.168.1.199:13002                    |
| guest-web         | http://192.168.1.199:13005                    |
| owner-mobile-web  | http://192.168.1.199:13006                    |
| pos-web           | http://192.168.1.199:18081                    |
| kds-web           | http://192.168.1.199:18082                    |
| site-gateway      | http://192.168.1.199:13100/admin              |
| cloud-api         | http://192.168.1.199:13000/api/v1/health/live |

Postgres and Redis publish no port. A fresh database is seeded with the demo
data (`apps/cloud-api/src/database/seed.ts`; employees log in with the demo
password defined in `seed-credentials.ts`, tills with PIN 1234).

## Deploy

From Git Bash, on a machine holding `~/.ssh/synology_claude_ci`:

```bash
infrastructure/nas/deploy.sh            # deploy HEAD (committed content only)
infrastructure/nas/deploy.sh master     # deploy another ref
DRY_RUN=1 infrastructure/nas/deploy.sh  # print the NAS commands, run nothing
```

A first deploy takes roughly half an hour on the NAS (HDD, i5-8500); later ones
reuse the pnpm store.

`deploy.sh` ships `git archive` to `/volume1/ci/pos/src` and runs
`remote-deploy.sh` there, which:

1. starts `pos-builder-claude` once (`builder-compose.yml`, project
   `claude-pos-ci`) and leaves it running;
2. creates `/volume1/ci/pos/staging.env` with fresh secrets on the first deploy
   only (`gen-secrets.js`, mode 600, never in git or an image);
3. installs and builds the backend in the builder (`build.sh backend`) and
   builds `pos-api-claude` from that output;
4. brings up postgres, redis and cloud-api; cloud-api applies migrations
   before it listens, and `up --wait` waits for its healthcheck;
5. seeds the demo data if the database has no demo tenant, and reads the demo
   tenant and location ids;
6. builds the frontends with those ids and the NAS URLs baked in
   (`build.sh frontends`), then `pos-next-claude` and `pos-spa-claude`;
7. `up -d --remove-orphans --wait` for the whole stack, and keeps only the three
   newest commit tags of each `pos-*-claude` image.

## Why it is built this way

Synology's Container Manager mails "stopped unexpectedly" for **every**
container that exits, exit 0 and `--rm` included. So nothing here ever stops on
purpose:

- builds, the secret generator and the seed run through `docker exec` in
  long-running containers, never in throwaway ones;
- the Dockerfiles here only `COPY` prebuilt output — the legacy builder (the NAS
  has no buildx) runs every `RUN` step in a temporary container;
- migrations run inside the cloud-api container at start, not as a one-shot.

The builder is our own `node:20-bookworm` container rather than the shared
`ci-runner-claude` because a native compile is needed: argon2's bundled glibc
prebuild segfaults when loaded on this NAS, and the slim runner has no
toolchain. `builder-compose.yml` has the details.

## Operating it

```bash
NAS='ssh -i ~/.ssh/synology_claude_ci -o BatchMode=yes claude-ci@192.168.1.199'
$NAS '/usr/local/bin/docker ps --filter label=com.docker.compose.project=claude-pos'
$NAS '/usr/local/bin/docker logs --tail 50 pos-cloud-api-claude'
# Gateway operator token for http://192.168.1.199:13100/admin:
$NAS 'grep ^SITE_GATEWAY_ADMIN_TOKEN= /volume1/ci/pos/staging.env'
```

`staging.env` belongs with the `claude-pos_pgdata` volume: a new
`POSTGRES_PASSWORD` cannot open the old database. Delete both or neither.
