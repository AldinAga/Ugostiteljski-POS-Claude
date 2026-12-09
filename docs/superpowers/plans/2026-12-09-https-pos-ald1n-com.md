# HTTPS za cloud-api na pos.ald1n.com

Datum: 2026-12-09. Status: plan i konfiguracija, ništa nije pokrenuto, NAS i DNS nisu diranji.
Konfiguracija: `infrastructure/https/` (`docker-compose.yml`, `Caddyfile`, `README.md`).

## 1. Cilj i odluka vlasnika

Javni poddomen `pos.ald1n.com` (domen ald1n.com je kod unlimited.rs). NAS ima javnu IP adresu.
Cloud-api treba da bude dostupan preko https, da gatewayi u restoranima i van LAN-a mogu da ga zovu,
i da `/updates` radi preko https: gateway odbija http osim za localhost
(`assertSecureUrl` u `apps/site-gateway/src/update/update-manager.service.ts`).

Admin-web se ovim planom NE izlaže (odeljak 8).

## 2. Šta je pretpostavka, a šta treba proveriti

| #   | Pretpostavka                                                 | Kako se proverava                                                                                                                     | Ako ne važi                                                                                                         |
| --- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 1   | Javna IP na ruteru je zaista javna, nema CGNAT.              | WAN adresa u ruteru jednaka onoj sa `curl ifconfig.me` sa PC-a. Ako je WAN iz 100.64.0.0/10 ili 10.x/192.168.x, to je CGNAT.          | Port forward ne može. Ili tražiti javnu IP od ISP-a, ili Cloudflare Tunnel (odeljak 4, izbor D).                    |
| 2   | ISP ne blokira dolazni 80 i 443.                             | Posle forwarda, spolja (mobilni podaci, ne WiFi): `curl -vI http://pos.ald1n.com` i provera porta 443 na nekom online port checkeru.  | Bez 80 nema HTTP-01. Tada TLS-ALPN preko 443 (Caddy ga radi sam ako je 443 otvoren); ako su blokirana oba, izbor D. |
| 3   | Javna IP je statična.                                        | Pitanje vlasniku (odeljak 14).                                                                                                        | DDNS, odeljak 6.3.                                                                                                  |
| 4   | Portovi 18080 i 18443 su slobodni na NAS-u.                  | Komanda u `infrastructure/https/README.md`. Poznato zauzeto: 13000, 13001, 13005, 13006, 13100, 18081, 18082, 4873, 8000, 9000, 8417. | Izabrati druge i promeniti na 3 mesta (README).                                                                     |
| 5   | Ruter podržava NAT loopback (hairpin).                       | Sa računara u LAN-u otvoriti `https://pos.ald1n.com` posle puštanja u rad.                                                            | LAN uređaji ne mogu preko imena (odeljak 7.2). Ne utiče na restorane van LAN-a.                                     |
| 6   | Upstream `127.0.0.1:13000` radi iz host mreže.               | `curl http://127.0.0.1:13000/api/v1/health/live` na NAS-u.                                                                            | Zameniti sa `192.168.1.199:13000` u Caddyfile-u.                                                                    |
| 7   | `/updates` je u cloud-api pod `/api/v1`.                     | Odeljak 5.3. Iz koda proizilazi da jeste, ali nije pokrenuto.                                                                         | Ukloniti `rewrite` u Caddyfile-u.                                                                                   |
| 8   | `caddy reload --address unix//...` radi.                     | Prvi reload (README).                                                                                                                 | Fallback u README.                                                                                                  |
| 9   | Za domen ne postoji CAA zapis koji zabranjuje Let's Encrypt. | Pregled DNS zone u panelu.                                                                                                            | Dodati `0 issue "letsencrypt.org"`.                                                                                 |

## 3. Arhitektura

```
gateway / pregledač (internet)
   -> pos.ald1n.com (A zapis -> javna IP rutera)
   -> ruter: spolja 80 -> NAS:18080, spolja 443 -> NAS:18443
   -> pos-https-claude (Caddy, host mreža): TLS, Let's Encrypt, zaglavlja
   -> 127.0.0.1:13000  pos-cloud-api-claude (postojeći, ne dira se)
```

Rute koje Caddy propušta: `/api/v1/*`, `/updates/*` (uz prepis na `/api/v1/updates/*`), `/ws/*`
(KDS WebSocket), `/uploads/*`. Sve ostalo vraća 404, uključujući Swagger. Preusmerenje http na https
je napisano ručno jer ugrađeno vodi na `:18443`.

## 4. Izbor portova na NAS-u

DSM već drži 80 i 443, pa Caddy ne može na njih bez diranja DSM-a.

**A. Caddy na 18080/18443, ruter prosleđuje 80->18080 i 443->18443 (preporuka).**
Let's Encrypt vidi samo spoljne 80/443, a Caddy sluša na visokim portovima. Ne dira se DSM ni
postojeći kontejneri. Rizici: mora ručno da se podesi ruter sa različitim spoljnim i unutrašnjim
portom; LAN uređaji koji preko Pi-hole imena dođu na 192.168.1.199:443 završe na DSM-u, ne na Caddy-ju
(odeljak 7.2).

**B. DSM reverse proxy + DSM Let's Encrypt sertifikat.**
Ruter prosleđuje 80 i 443 na NAS, a u DSM-u se napravi pravilo `pos.ald1n.com` -> `localhost:13000`.
Prednost: bez dodatnog kontejnera, LAN preko imena radi. Rizici: menja se DSM konfiguracija (vlasnik
je rekao da se NAS ne dira), sve kroz GUI pa se ne može verzionisati, WebSocket traži ručna zaglavlja
u pravilu, DSM obnavlja sertifikat po svom rasporedu. Ovo je izbor ako vlasnik sam želi da ga
podesi u DSM-u.

**C. Caddy direktno na 80/443 uz prepravku DSM portova.**
Odbačeno: traži promenu DSM-a i može da obori Web Station, DDNS i druge servise.

**D. Cloudflare Tunnel (rezerva ako je CGNAT ili ISP blokira portove).**
Nema port forwarda. Rizici: zona mora da bude u Cloudflare-u (promena NS-a za ald1n.com, što pogađa
sajt i mail na tom domenu) ili da se tunelira samo poddomen preko delegacije; druga zavisnost u lancu.
Radi se samo ako A ili B padnu na proverama 1 i 2.

DNS-01 izazov (bez otvorenih portova) nije u planu: unlimited.rs ima nepoznat API, a Caddy bi tražio
poseban modul.

## 5. Šta se menja u kodu i podešavanjima cloud-api

### 5.1 TRUST_PROXY_HOPS = 1

Lanac je klijent -> ruter (NAT, ne dodaje zaglavlje) -> Caddy -> cloud-api. Caddy upisuje pravu
adresu klijenta u `X-Forwarded-For` i briše vrednost koju je klijent poslao, pa je tačan broj 1.
`applyTrustProxy` u `apps/cloud-api/src/common/trust-proxy.ts` postavlja `trust proxy` samo za > 0.

Posledice koje treba znati:

- Svi IP-ključevani throttle bucket-i prelaze sa adrese bridge-a (172.x) na pravu adresu klijenta.
  Bez ovoga svi restorani dele jedan limit.
- Podudaranje onboarding announcement-a po IP-u menja ključ, a `locate` počinje da vidi javne adrese
  (do sada je na stagingu svaki pozivalac izgledao privatan).
- Direktni LAN pristup `192.168.1.199:13000` ostaje otvoren. Sa hops=1 LAN klijent može da lažira
  `X-Forwarded-For` preko tog porta. Prihvatljivo u LAN-u; ruter NE sme da prosleđuje 13000.
- Zato Caddy radi u host mreži: bez nje Docker prepisuje izvornu adresu (izmereno 2026-10-26) i hops=1
  bi svima dao istu adresu. Provera: u Caddy logu (`docker logs pos-https-claude`) polje `remote_ip`
  mora biti prava adresa klijenta sa mobilnih podataka, ne 172.x.

### 5.2 Izmene u `infrastructure/nas/docker-compose.yml` (nije urađeno, ovaj zadatak piše samo nove fajlove)

```
PUBLIC_BASE_URL: https://pos.ald1n.com
TRUST_PROXY_HOPS: '1'
```

Obe vrednosti su tvrdo upisane u servisu `cloud-api`. Primena je prepravka kontejnera cloud-api
(jedno zaustavljanje i mail iz Container Managera, kao i svaki deploy preko `deploy.sh`). Raditi
tek kada Caddy radi i prođe test iz odeljka 13. `CORS_ORIGINS` se ne menja dok se pregledači
(admin-web, pos-web) ne prebace na https adresu.

### 5.3 Putanja /updates (nalaz iz koda, proveriti)

`update-worker.ts` pravi manifest URL kao `{origin}/updates/{channel}/site-gateway/{version}/manifest.json`,
dakle bez `/api/v1`. Kontroler `GatewayUpdatesController` je `@Controller('updates/...')`, a `main.ts`
poziva `setGlobalPrefix('api/v1')` bez izuzetaka, pa bi ruta stvarno bila `/api/v1/updates/...`.
Caddyfile zato prepisuje `/updates/*` u `/api/v1/updates/*`.

Proveriti pre oslanjanja: `curl -i http://192.168.1.199:13000/updates/stable/site-gateway/0.0.0/manifest.json`
i isto sa `/api/v1/updates/...`. Ako prvi vrati 404, a drugi odgovor aplikacije (404 sa razlogom,
ne generički Nest "Cannot GET"), prepis je potreban. Ako prvi radi, ukloniti `rewrite`. Trajno
rešenje je u kodu (izuzeti rutu iz prefiksa ili ispraviti URL u gateway-u) i izlazi iz ovog zadatka.

## 6. Šta tačno radi vlasnik

### 6.1 unlimited.rs panel (DNS zona za ald1n.com)

1. Otvoriti uređivanje DNS zone za ald1n.com. Ne dirati apex, NS, MX ni zapise sajta.
2. Dodati A zapis: ime `pos`, vrednost javna IP rutera, TTL 300 s (posle uspešnog puštanja može 3600).
3. AAAA zapis NE dodavati dok IPv6 prosleđivanje do NAS-a nije proverena. Let's Encrypt preferira
   IPv6 ako AAAA postoji, pa pogrešan AAAA kvari izdavanje.
4. Ako u zoni postoji CAA zapis, mora dozvoljavati `letsencrypt.org`.
5. Provera propagacije: `nslookup pos.ald1n.com 1.1.1.1` mora vratiti javnu IP.

### 6.2 Ruter

1. Zabeležiti WAN adresu i uporediti sa `curl ifconfig.me` (provera 1 iz odeljka 2).
2. Rezervisati NAS 192.168.1.199 (DHCP rezervacija ili statična), ako već nije.
3. Port forward: TCP spoljni 80 -> 192.168.1.199:18080, TCP spoljni 443 -> 192.168.1.199:18443.
4. Ne prosleđivati 13000, 13100 ni bilo koji drugi port. Ne uključivati DMZ.
5. Ako ruter ima "NAT loopback"/"hairpin", uključiti ga (provera 5).

### 6.3 Dinamička IP

Ako IP nije statična: ili tražiti statičnu od ISP-a, ili DDNS. Najjednostavnije: Synology DDNS
(Control Panel > External Access) daje ime tipa `xyz.synology.me`, a u unlimited.rs se umesto A zapisa
upiše CNAME `pos` -> `xyz.synology.me`. To je izmena DSM-a, pa samo uz izričit pristanak vlasnika.
Rok propagacije pri promeni IP-a je TTL (300 s), zato TTL ne podizati dok je IP dinamička.

### 6.4 NAS (radi Claude kada vlasnik odobri, po konvencijama iz memorije)

1. Provera slobodnih portova i postojećih kontejnera (samo čitanje).
2. Staviti `docker-compose.yml`, `Caddyfile` i `https.env` u `/volume1/ci/https/`
   (`ACME_EMAIL=<mail vlasnika>`, prvi put i `ACME_CA` staging).
3. `docker compose --env-file https.env up -d`. Kontejner `pos-https-claude`, ostali se ne diraju.
4. Kad staging sertifikat prođe, prebaciti na pravi CA (jedna prepravka kontejnera).

Kontejner ne izlazi: ACME greške (nema DNS-a, nema forwarda) samo se ponavljaju uz usporavanje,
proces ostaje živ. Greška u Caddyfile-u pri prvom startu bi ga srušila, zato se `caddy validate`
radi odmah po startu, a kasnije izmene idu kroz `caddy reload` (odbija loš fajl, stara konfiguracija
nastavlja).

## 7. Tok izdavanja i LAN

### 7.1 Redosled

DNS A zapis -> provera propagacije -> ruter forward -> spoljna provera 80/443 -> Caddy sa staging CA
-> `curl -vI` (sertifikat "(STAGING)" je očekivan) -> pravi CA -> test lista (odeljak 13).
Staging prvo, jer pravi Let's Encrypt ograničava neuspele validacije (5 po satu po imenu).

### 7.2 LAN uređaji i Pi-hole

Pi-hole je NAS-ov DNS u LAN-u. Bez posebnog zapisa LAN klijent razreši `pos.ald1n.com` na javnu IP i
zavisi od hairpin-a rutera. Ako ga nema, ne radi. Ako bi se u Pi-hole dodao lokalni zapis na
192.168.1.199, klijent bi stigao na port 443 DSM-a, ne na Caddy (DNS ne nosi port). Zato lokalni
zapis NE predlažemo uz izbor A. Za LAN uređaje ostaje `http://192.168.1.199:13000` (testiranje) ili
hairpin. Uz izbor B ovaj problem ne postoji. Nikakva izmena Pi-hole-a se ne radi bez vlasnika.

## 8. Šta se ne izlaže, i zašto stoji upozorenje

NAS staging stack je `APP_ENV=development`, sa demo podacima i poznatim lozinkama/PIN-ovima
(Marko 1234 itd.) i `LEGACY_PIN_LOGIN_ENABLED=true`. Javni https pristup takvom stacku znači da svako
na internetu može da proba demo prijavu. Pre javnog otvaranja odlučiti jednu od tri stvari:

1. Napraviti poseban cloud-api za javni pristup (nova baza bez seed-a, `APP_ENV=production`).
2. Ili na stagingu isključiti legacy PIN prijavu i promeniti demo lozinke pre forwarda.
3. Ili javno izložiti samo gateway rute (`/updates`, uređaji) i pustiti restorane tek na pravom stacku.

Do odluke Caddy ne treba puštati na internet (ruter forward ostaje isključen). Admin-web, pos-web,
kds-web i Swagger nisu izloženi: njihovi bundle-ovi imaju `NEXT_PUBLIC_API_URL` i `CORS_ORIGINS` na
http adresama NAS-a, pa bi ih za https trebalo ponovo izgraditi.

## 9. Zaglavlja i HSTS

cloud-api već šalje helmet zaglavlja (nosniff, frame deny, no-referrer, CSP u produkciji) i namerno
ne šalje HSTS (komentar u `main.ts`). Caddy dodaje `X-Content-Type-Options` i skida `Server`.
HSTS ide samo na Caddy, u stepenima, bez `includeSubDomains` (na ald1n.com rade drugi sajtovi):

1. Prvih dana nikakav HSTS, dok test lista nije potpuno zelena.
2. `Strict-Transport-Security "max-age=300"` (odkomentarisati u Caddyfile-u, `caddy reload`).
3. Posle nedelju dana bez problema `max-age=604800`, zatim `max-age=15552000`.
4. `preload` ne uključivati.

## 10. Rollback (bez gubitka podataka)

Podaci nisu na Caddy-ju: sertifikati su u volumenu `caddy_data`, baza i uploads su u postojećem stacku.

1. Najbrže: u ruteru isključiti oba forwarda. Internet prestaje da stiže, Caddy i cloud-api rade dalje.
2. Vratiti `PUBLIC_BASE_URL` i `TRUST_PROXY_HOPS: '0'` u `nas/docker-compose.yml` i prepraviti
   cloud-api, ako je hops=1 stigao. LAN rad preko `http://192.168.1.199:13000` se nikad nije menjao.
3. DNS: obrisati A zapis `pos` (ili ostaviti, bez forwarda je bezopasan).
4. Caddy ne gasiti i ne `compose down`. Ako se zaista mora ukloniti, uz pristanak vlasnika.
   Volume `caddy_data` sačuvati (izdavanje sertifikata je ograničeno po domenu).
5. Gatewayi već instalirani sa https adresom ne mogu na http (to je namera). Zato Setup.exe sa
   https adresom ne deliti restoranima pre nego što test lista bude zelena nedelju dana; za interno
   testiranje graditi posebnu varijantu (odeljak 11).

## 11. Setup.exe / installer

`apps/site-gateway/installer/build.mjs` uzima `UGPOS_CLOUD_API_URL` (postaje `CLOUD_API_URL`, a
gateway dodaje `/api/v1`, `config/index.ts`):

```
UGPOS_CLOUD_API_URL=https://pos.ald1n.com
UGPOS_ADMIN_WEB_URL=<ostaje kakav je>
```

Bez završne kose crte. Nema izmene koda. `build.test.mjs` ostaje na `http://cloud.test:13000`
fixture-ima (to je test unosa, ne adresa). Posle izmene: nova verzija instalera, provera da
pre-flight cloud provera prolazi sa Windows Sandbox-a (već korišćen za Setup.exe) i da gateway u
logu ne prijavljuje `mora biti https`.

## 12. Health check

- Spolja: `https://pos.ald1n.com/api/v1/health/live` (odgovor cloud-api).
- Docker: healthcheck kontejnera zove `http://127.0.0.1:18080/` (Caddy vraća "ok").
- Caddy upstream: `health_uri /api/v1/health/live` na 30 s. Ako cloud-api padne, korisnik dobija 502
  odmah, a ne timeout.
- Preporuka: spoljni monitor (npr. UptimeRobot) na health URL, da vlasnik sazna za pad sertifikata
  pre restorana. Sertifikat se obnavlja sam oko 30 dana pre isteka; mail upozorenja ide na `ACME_EMAIL`.

## 13. Test lista

Spolja (telefon na mobilnim podacima, ne iz LAN-a):

1. `nslookup pos.ald1n.com 1.1.1.1` vraća javnu IP.
2. `curl -vI http://pos.ald1n.com` vraća 308 na `https://pos.ald1n.com/` (bez `:18443`).
3. `curl -vI https://pos.ald1n.com/api/v1/health/live` vraća 200, lanac sertifikata valjan
   (posle prelaska sa staging CA, issuer Let's Encrypt, ne "(STAGING)").
4. `curl -i https://pos.ald1n.com/api/docs` i `/` vraćaju 404 (Swagger nije javan).
5. SSL Labs (`ssllabs.com/ssltest/analyze.html?d=pos.ald1n.com`): ocena A ili bolja. Napomena: SSL Labs
   zove port 443 spolja, što je naš forward.
6. Throttle po klijentu: u `docker logs pos-https-claude` `remote_ip` je adresa telefona; zatim
   iscrpeti limit sa telefona (npr. 31 poziv `/updates/...` u minuti, limit je 30) i proveriti da
   drugi klijent (PC preko drugog izlaza) i dalje prolazi.
7. `curl -i https://pos.ald1n.com/updates/stable/site-gateway/<verzija>/manifest.json` vraća manifest
   ili 404 sa razlogom iz aplikacije (provera prepisa, odeljak 5.3). Pogledati i
   `curl -i http://192.168.1.199:13000/api/v1/updates/...` radi poređenja.
8. WebSocket: KDS veza na `wss://pos.ald1n.com/ws/kds` (tek kad kds-web ima https adresu).
9. Gateway end-to-end: gateway sa `CLOUD_API_URL=https://pos.ald1n.com` i `DEVICE_ID` poziva
   `POST /api/v1/devices/<id>/update-channel`, zatim preuzima `/updates/.../manifest.json`; u njegovom
   logu nema `mora biti https`. Isto iz Windows Sandbox-a sa novim Setup.exe.
10. Obnova: `docker exec pos-https-claude caddy list-modules` radi; u logu nema ponavljanih ACME grešaka;
    posle restarta NAS-a Caddy se sam podiže i sertifikat ostaje (volumen).
11. Hairpin iz LAN-a (provera 5): `curl -vI https://pos.ald1n.com` sa računara u LAN-u.

## 14. Pitanja za vlasnika

1. Da li je javna IP statična ili dinamička? Ako dinamička, hoćemo li statičnu od ISP-a ili DDNS
   (Synology DDNS menja DSM)?
2. Je li WAN adresa rutera ista kao `ifconfig.me` (nije CGNAT)? Može li ISP/ruter da primi dolazni 80/443?
3. Koji ruter/ISP, i ima li opciju NAT loopback?
4. Izbor A (Caddy na 18080/18443, preporuka) ili B (DSM reverse proxy)? Ako B, vlasnik sam podešava DSM.
5. Odeljak 8: javni pristup na kom stacku? Isključiti demo pristup na stagingu, ili pravi poseban
   produkcijski cloud-api (nova baza)?
6. Koji mail ide u `ACME_EMAIL` za obaveštenja o sertifikatu?
7. Postoji li CAA zapis ili već neki `pos` zapis u zoni ald1n.com u unlimited.rs?
8. Da li se admin-web i pos-web takođe izlažu na https (poddomeni `admin.` i `pos-web.`, ponovna
   izgradnja bundle-ova i nova `CORS_ORIGINS`), ili samo cloud-api za sada?
9. Smemo li da dodamo spoljni monitor (UptimeRobot ili slično) na health URL?
