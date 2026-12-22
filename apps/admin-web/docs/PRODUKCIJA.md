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

Napomena: ovaj dokument nije proveren na živom pos.ald1n.com; koraci su izvedeni iz koda.
