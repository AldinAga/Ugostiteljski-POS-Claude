# KDS kroz gateway kada oblak nije dostupan

Pitanje: gateway u restoranu radi (LAN), a veza gatewaya sa cloud-api je pala. Da li KDS nastavlja da radi?

Kratak odgovor: tabla ostaje na ekranu, ali KDS ne radi posao. Nova narudžbina ne stiže, a bump ne prolazi.

## Šta gateway radi (pročitano u kodu, nije pokrenuto)

`apps/site-gateway/src/api/cloud-proxy.ts` je običan reverse proxy. `/api/backend/*` ide na `/api/v1/*` oblaka,
`/ws/kds` ide na `/ws/kds` oblaka. Gateway nema svoj KDS board, keš ni red za bump. Ruta `/api/kds` ne postoji.
Kad oblak ne odgovara, proxy vraća svoj 5xx (503 ili 504, telo `FST_REPLY_FROM_CONNECTION_ERROR`, bez gateway koda),
a WebSocket se ne otvara. Gateway sam odgovara samo u ova tri slučaja:

- `TERMINAL_NOT_LINKED` / `TERMINAL_PENDING` (503): ekran nije povezan sa oblakom;
- `DEVICE_UNAUTHORIZED` (401): neispravan kredencijal;
- 401 bez koda: oblak je odbio kredencijal samog gatewaya. KDS to prikazuje kao "Gateway nije povezan sa oblakom.
  Obratite se menadžeru." To nije pad interneta.

Pad interneta daje uncodirani 5xx, a KDS ga ne tumači kao mrtav uređaj (kredencijal ostaje).

## Šta KDS tada radi (dokazano testom `src/e2e/gatewayCloudOutage.e2e.test.tsx`)

- Table koja je već učitana ostaje na ekranu. Stoji "Nije moguće učitati narudžbe. Pokušavamo ponovno…", čip je "Bez veze",
  poll se ubrza na 3 s. Posle 10 s izlazi baner "Veza sa serverom je prekinuta" (i alarm ako je zvuk uključen).
- Ekran restartovan tokom ispada prikazuje poslednji sačuvan board iz localStorage, sa oznakom "Poslednje stanje HH:MM ...
  Nije uživo." Keš važi 12 h. Nije prazna tabla.
- Bump tokom ispada pada jednom, stavka se vraća na stari status, ništa se ne stavlja u red. Kuvar mora da tapne ponovo
  kad veza stigne. Zato se kuhinja ne sme oslanjati na bump dok je baner na ekranu.
- Kad oblak ponovo odgovori, sledeći poll (do 3 s) vraća board, poruka i baner nestaju bez ručnog reload-a. Socket se
  sam ponovo spaja (backoff 3 s do 30 s) i traži novi snapshot.

## Za orkestratora

1. Nalaz: KDS ne može da radi bez oblaka. Nove narudžbe dolaze sa oblaka (preko gatewaya), a bump piše u oblak. Ako treba
   rad bez interneta, to je nova funkcija u site-gateway-u (lokalni board i red za bump), ne popravka KDS strane.
   Ovde nije dirano ništa u site-gateway-u.
2. Sitnica na KDS strani: `useBoardSync` na Stationu pokazuje opšti tekst "Nije moguće učitati narudžbe", dok Expo i
   Dashboard koriste jasniji `cloudFailureMessage` ("Nema veze sa oblakom. ..."). Isti tekst bi mogao da stoji i na Stationu.
   Nije menjano.
3. Kad socket ne radi a poll radi (nije slučaj ispada oblaka), čip pada na "Bez veze" i baner izlazi posle 10 s, jer ih
   pokreće status socketa, ne poll.

## Nije provereno

Nije pokrenut živ gateway ni oblak. Ponašanje proxyja u ispadu (tačan status 503/504 i telo) je zaključeno iz koda
`@fastify/http-proxy`-a i postojećih testova, ne izmereno. Test koristi lažni axios adapter.
