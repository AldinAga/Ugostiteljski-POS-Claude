# admin-web browser testovi (Playwright)

Pravi Chromium protiv pravog admin-web build-a. cloud-api se ne pokreće: svaki `/api/*` zahtev
stranice presreće `fixtures/backend.ts` (`page.route`) i odgovara iz memorije.

## Lokalno ili u CI

```
pnpm --filter @pos/admin-web test:browser
```

Config sam startuje `next dev` na portu 3101.

## Protiv build-a na stagingu

```
E2E_BASE_URL=http://192.168.1.199:13001 pnpm --filter @pos/admin-web e2e:staging
```

Sa zadatim `E2E_BASE_URL` config ne startuje nijedan server, samo otvara taj URL u Chromium-u.
Zahteva instaliran Chromium (`pnpm --filter @pos/admin-web exec playwright install chromium`).

Šta test radi na stagingu:

- Otvara stranice (izveštaj Marža, Postavke, Katalog, Popis) i klikće po njima kao korisnik.
- Prijava se ne radi i lozinka se nigde ne unosi: odgovor na `/api/backend/auth/me` je lažan, pa
  stranica misli da je vlasnik prijavljen.
- Svaki zahtev ka `/api/backend/*` dobija lažan odgovor u pregledaču i nikad ne stiže do servera;
  zahtev ka bilo kojoj drugoj `/api/*` putanji se prekida. Podaci na stagingu se ne čitaju i ne menjaju.
- Zaštita: ako stranica pošalje `/api/*` poziv koji fixture ne modeluje, test pada
  ("requests the E2E backend does not model"). `tests/fixture-guard.spec.ts` to dokazuje: njegovi
  testovi moraju da padnu, a ako zaštita oslabi, zeleni su "neočekivano prošli" i paket pada.

Šta ne dokazuje: stvarne odgovore cloud-api-ja i stvarnu prijavu. Zahteva da staging servira build
sa ekranima koji se testiraju; stariji build će pasti na prvom ekranu kojeg nema.
