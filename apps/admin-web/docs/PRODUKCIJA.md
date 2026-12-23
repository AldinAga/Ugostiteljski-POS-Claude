# Admin-web u produkciji (pos.ald1n.com)

Admin-web: https://pos.ald1n.com. Cloud-api: https://api-pos.ald1n.com.

## Kako ide saobraćaj

Pretraživač zove isti origin, `https://pos.ald1n.com/api/backend/*`. Next server to prosleđuje
(rewrite u `next.config.js`) na `CLOUD_API_INTERNAL_URL` + `/api/v1/*`.
`NEXT_PUBLIC_API_URL` ne postoji i ne treba ga dodavati.

## Env

Admin-web (serverska promenljiva, ne `NEXT_PUBLIC_`):

- `CLOUD_API_INTERNAL_URL=https://api-pos.ald1n.com` (bez kose crte i bez `/api/v1`).
- `PROXY_IDENTITY_ADMIN_WEB` mora biti ista vrednost kao u cloud-api (tajna, ne ide u repo).

Cloud-api:

- `APP_ENV=production` (svaka vrednost osim `development` i `test` daje Secure kolačić).
- `PROXY_IDENTITY_ADMIN_WEB_ORIGIN=https://pos.ald1n.com`.

## Kolačić sesije

Postavlja cloud-api: `httpOnly`, `sameSite=lax`, `path=/`, bez `Domain` (važi samo za host koji ga je
vratio, a to je `pos.ald1n.com` jer odgovor prolazi kroz proxy), `Secure` osim za `development` i `test`.
Zato pos.ald1n.com mora biti isključivo HTTPS.

## CSRF origin

Cloud-api poredi zaglavlje `Origin` tačnim stringom sa `PROXY_IDENTITY_ADMIN_WEB_ORIGIN`.
Ne sme imati kosu crtu na kraju, ni `http://`, ni `www.`. Svaka razlika daje `403 Invalid request origin`.

## Provera posle deploy-a

1. `https://pos.ald1n.com` se otvara preko HTTPS-a, login ekran se vidi.
2. U Network tabu pozivi idu na `https://pos.ald1n.com/api/backend/...`, ne na api-pos direktno.
3. Posle prijave odgovor na login ima `Set-Cookie` sa `HttpOnly; Secure; SameSite=Lax; Path=/`.
4. Prva izmena (POST/PUT/DELETE) ne vraća 403. Ako vraća, uporediti `PROXY_IDENTITY_ADMIN_WEB_ORIGIN`.
5. Osvežavanje stranice zadržava prijavu.
6. 502/504 na `/api/backend/*` znači da `CLOUD_API_INTERNAL_URL` nije dostupan sa admin-web servera.

## Brana pri startu

`instrumentation.ts` poziva `assertProductionConfig` (`lib/productionGuard.ts`) pri startu Node servera.
Kad je `NODE_ENV`, `APP_ENV` ili `ADMIN_WEB_ENV` jednako `production`, servis odbija da se podigne ako:

- `CLOUD_API_INTERNAL_URL` nije postavljen, pokazuje na localhost/127.x/0.0.0.0/::1 ili nije `https`;
- `PROXY_IDENTITY_ADMIN_WEB` nije postavljen ili je placeholder (changeme, dev, test, example, secret, password, xxx, `<...>`);
- neka `NEXT_PUBLIC_*` pokazuje na localhost, ili je `NEXT_PUBLIC_*` MOCK/DEMO/DEV/E2E prekidač uključen;
- postoji `E2E*` ili `DEMO_*` promenljiva;
- `COOKIE_*SECURE` ili `SESSION_*SECURE` je isključen (admin-web sam ne postavlja kolačić, to radi cloud-api);
- neka `*TURNSTILE*` promenljiva ima Cloudflare test ključ (1x000...AA i slični).

Greška nabraja sve probleme odjednom, kao `PROMENLJIVA: razlog`. Vrednost se nikad ne ispisuje.
Brana se preskače u `next build` (`NEXT_PHASE=phase-production-build`), u `next dev` i u testovima.
Greška se vidi u logu kontejnera (`docker logs`) kao `admin-web refuses to start with unsafe production configuration`.

### Staging prekidač

`ADMIN_WEB_ALLOW_INSECURE_STAGING=true` (ili `1`; svaka druga vrednost, uključujući `disabled`, `yes`, `false`, prazno, znači isključeno) dopušta `http` i interne adrese (npr. `http://cloud-api:3000`)
i upisuje upozorenje u log. Placeholder tajne se i dalje odbijaju. Ne postavljati u produkciji.

### Interni http izuzetak (produkcijski compose)

Produkcijski compose daje admin-webu `CLOUD_API_INTERNAL_URL=http://api-gw:8080`. To je nginx `api-gw` na compose
mreži `edge` (adresa 172.30.100.17, `listen 8080` u `nginx-api-gw.conf`); TLS se završava na Cloudflare tunelu
ispred, a ovaj skok ne napušta docker mrežu. Brana zato dozvoljava `http` samo za tačno `api-gw:8080`
(fiksna lista u `lib/productionGuard.ts`): bez userinfo-a, bez putanje osim `/`, bez upita, bez drugog porta
i bez sufiksa (`api-gw.evil.com`). Svaki drugi `http` ostaje odbijen.
Lista je izabrana umesto prekidača da produkcija ne bi nosila `ADMIN_WEB_ALLOW_INSECURE_STAGING`, koji
`infrastructure/production/compose-check.js` u produkcijskom compose-u zabranjuje.
Rizik: ko može da preimenuje ili zameni servis `api-gw` na mreži ili da doda novi servis sa istim imenom, vidi saobraćaj
u čistom tekstu; promena imena ili porta u compose-u traži izmenu liste.

### Rewrite: build ili runtime

Za `output: 'standalone'` Next računa `rewrites()` u `next build` i zamrzava ih u `routes-manifest.json`
(vidi `Dockerfile.admin-web`, `ARG CLOUD_API_INTERNAL_URL`). Runtime vrednost ne menja cilj proksija.
Brana proverava okruženje pri startu i ne vidi zamrznutu vrednost, zato build arg i runtime env moraju biti isti.

### Šta chat 13 (NAS staging/deploy) mora da proveri

1. Compose za admin-web ima `NODE_ENV=production`, `CLOUD_API_INTERNAL_URL` i `PROXY_IDENTITY_ADMIN_WEB` (prava tajna).
2. Staging compose ima `ADMIN_WEB_ALLOW_INSECURE_STAGING=true`; bez njega `http://cloud-api:3000` pada.
3. Build arg `CLOUD_API_INTERNAL_URL` je isti kao runtime env.
4. Kontejner je `healthy` posle starta; log nema `refuses to start`, a na stagingu ima upozorenje o prekidaču.
5. Namerno pokvaren env (npr. prazan `PROXY_IDENTITY_ADMIN_WEB`) daje listu u logu. Next pri tome poziva `process.exit(1)`
   (izvor: `next/dist/server/lib/start-server.js`, hvata grešku iz `prepare()` koji čeka `register()`), ali compose ima
   `restart: unless-stopped`, pa se vidi petlja restartovanja koja nikad ne postane `healthy`, ne jedan izlaz.
6. Produkcijski compose koristi `CLOUD_API_INTERNAL_URL=http://api-gw:8080` bez prekidača; brana to propušta
   zbog fiksne liste (vidi gore). `ADMIN_WEB_ALLOW_INSECURE_STAGING` ne sme da se pojavi u tom compose-u.

Napomena: ovaj dokument nije proveren na živom pos.ald1n.com; koraci su izvedeni iz koda.
