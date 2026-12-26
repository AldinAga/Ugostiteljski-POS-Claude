# HTTPS za cloud-api: pos.ald1n.com (Caddy)

Kontejner `pos-https-claude` (compose projekat `claude-https`) na NAS-u 192.168.1.199 terminira TLS i
prosleđuje na cloud-api (`127.0.0.1:13000`). Sertifikat izdaje i obnavlja Caddy sam (Let's Encrypt).
Ceo plan, izbori, rizici i pitanja za vlasnika: `docs/superpowers/plans/2026-12-09-https-pos-ald1n-com.md`.

Ništa od ovoga nije pokrenuto. Fajlovi su pripremljeni; pokretanje tek kad vlasnik završi korake
u planu (DNS, ruter) i odobri.

## Fajlovi

| Fajl                       | Čemu služi                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `docker-compose.yml`       | jedan servis `caddy`, host mreža, volumeni `caddy_data` i `caddy_config`                          |
| `Caddyfile`                | `pos.ald1n.com`, portovi 18080/18443, rute `/api/v1`, `/updates` (bez prepisa), `/ws`, `/uploads` |
| `https.env` (ne ide u git) | `ACME_EMAIL=...`, a prvi put i `ACME_CA=` staging adresa                                          |

## Provere pre pokretanja (samo čitanje)

```bash
ssh -i ~/.ssh/synology_claude_ci claude-ci@192.168.1.199 \
  '/usr/local/bin/docker ps -a --format "{{.Names}} {{.Ports}}"; netstat -tln | grep -E ":(18080|18443) " || echo "18080/18443 slobodni"'
```

Ako su portovi zauzeti, promeniti ih na tri mesta: `Caddyfile` (`http_port`, `https_port`, blokovi),
healthcheck u `docker-compose.yml` i prosleđivanje u ruteru.

## Pokretanje (tek posle odobrenja)

Fajlovi se šalju bez scp-a (SFTP je chrootovan):

```bash
cd infrastructure/https
for f in docker-compose.yml Caddyfile; do
  ssh -i ~/.ssh/synology_claude_ci claude-ci@192.168.1.199 "mkdir -p /volume1/ci/https && cat > /volume1/ci/https/$f" < $f
done
# na NAS-u, u /volume1/ci/https, sa https.env pored:
/usr/local/bin/docker compose --env-file https.env up -d
```

Prvi put sa `ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory`. Kad staging prođe,
promeniti `https.env` (ukloniti `ACME_CA`) i ponovo `up -d` (to prepravi kontejner jednom; to je
jedino planirano zaustavljanje i mail iz Container Managera se očekuje).

## Izmena Caddyfile-a bez zaustavljanja kontejnera

Posle slanja novog `Caddyfile`-a:

```bash
D=/usr/local/bin/docker
$D exec pos-https-claude caddy validate --config /etc/caddy/Caddyfile --address unix//tmp/caddy-admin.sock
$D exec pos-https-claude caddy reload   --config /etc/caddy/Caddyfile --address unix//tmp/caddy-admin.sock
```

`reload` odbija neispravnu konfiguraciju i stara nastavlja da radi. Ako Caddy ne prihvati
`--address unix//...`, u `Caddyfile`-u zameniti `admin unix//tmp/caddy-admin.sock` sa
`admin 127.0.0.1:12019` i dodati `--address 127.0.0.1:12019`.

## Dijagnostika

```bash
$D logs --tail 100 pos-https-claude          # ACME greške su ovde, kontejner ostaje živ
$D exec pos-https-claude caddy list-modules >/dev/null && echo ok
curl -vI https://pos.ald1n.com/api/v1/health/live
```

Rollback i test lista su u planu (odeljci 10 i 13). Najkraći rollback: skinuti prosleđivanje portova
u ruteru; kontejner se ne dira.
