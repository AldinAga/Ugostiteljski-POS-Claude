# KDS bez interneta, faza 3 na gateway-u: lista stanica i recall

Status: plan sa testovima, bez koda. 2026-12-23, nad masterom a5619435. Nastavlja
`docs/kds-offline-gateway-design.md` (odeljci 2.5 i 2.7) i `2026-12-22-gateway-local-kds-plan.md`.

## 1. Šta danas postoji, izmereno u kodu

- Lokalno rade samo `GET /api/backend/kds/board` i `PATCH .../items/:itemId/bump`
  (`api/kds-local-routes.ts`). Ogledalo oblaka (`kds_cloud_mirror_*`, migracija v30) čuva SAMO odgovore table,
  po ključu `station_key` (parametar `stationId` koji je ekran poslao).
- `GET .../kds/stations` i `PATCH .../items/:itemId/recall` nemaju lokalnu rutu: idu kroz proxy ka oblaku.
  Bez veze `stations` pada i ekran ne može da izabere stanicu; `recall` pada sa 502.
- Oblak nema `/sync/kds/mirror` ni `/sync/kds/boards` (pretraga `apps/cloud-api/src`: nema pogodaka), pa dizajn iz
  odeljka 3.3 (chat 9) nije isporučen. Zato se plan oslanja samo na ono što gateway već dobija: odgovore koje
  proxy prosleđuje. To je varijanta koju predlaže i #325 ("keš poslednjeg GET /kds/stations").

## 2. Odluke

1. Stanice: gateway pamti POSLEDNJI dobar odgovor `GET /kds/stations` po (tenant, lokacija, `includeInactive`) i
   vraća ga kad oblak ne odgovara, sa zaglavljem `X-KDS-Source: local` i `X-KDS-Last-Synced-At`. Telo ostaje niz
   `KDSStation` (ne sme se dodati polje). Bez keša: 503 `KDS_LOCAL_UNAVAILABLE`, kao u 2.5.
2. Recall se NE radi lokalno (odluka iz #314 i #325, ostaje). Lokalna ruta samo bira ishod: oblak dostupan i stavka bez
   neisporučenog `kds.item.bumped.offline` → prosledi; inače 409 `KDS_RECALL_NEEDS_CLOUD` sa porukom
   "Vraćanje stavke radi kad se veza vrati.". Posle uspešnog recall-a prepiše se red u `local_kds_items` iz odgovora.
   Zahtev "recall lokalno" iz poruke orkestratora se ovim sužava na ovu rutu; pravi lokalni recall bi pretekao
   `ready` u redu (2.7) i traži odluku vlasnika.
3. Obe rute proveravaju licencu kao tabla (`kds-licence-gate`): blokirana 423 i za čitanje stanica, pravi istek čitanje
   pušta, a recall pod istekom ide istim pravilom kao bump (stavka poslata pre `lockedAt`).
4. Izbor izvora koristi istu histerezu (`kds-source-selector`), ne novu.

## 3. Promene

| Fajl                                  | Šta                                                                                                            |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `database/schema.sql` + migracija v31 | `kds_cloud_mirror_stations(tenant_id, location_id, include_inactive, body_json, last_synced_at)`; nema ALTER   |
| `components/kds/kds-cloud-mirror.ts`  | `writeCloudStations`, `readCloudStations` (bez cena i zaposlenih; polja KDSStation iz allow-liste), prune 12 h |
| `api/kds-local-routes.ts`             | `GET /api/backend/kds/stations` i `PATCH /api/backend/kds/items/:itemId/recall`, registrovane pre proxy-ja     |
| `components/kds/local-kds.service.ts` | `hasUndeliveredBump(tenant, itemId)`, `applyRecallFromCloud(tenant, body)`                                     |
| `docs/runbooks/` (kratko)             | šta kuhinja vidi bez veze: lista stanica iz keša, recall čeka vezu                                             |

## 4. Testovi (vitest, fajl za bazu, lažni oblak koji se gasi i pali kao u `kds-mirror-offline-bump.test.ts`)

Stanice:

- oblak gore: odgovor se prosleđuje nepromenjen i upisuje u keš (`X-KDS-Source: cloud`);
- oblak dole: isti telo iz keša, `X-KDS-Source: local`, `X-KDS-Last-Synced-At` jednak vremenu upisa;
- oblak dole i keš prazan: 503 `KDS_LOCAL_UNAVAILABLE`;
- keš po (tenant, lokacija, `includeInactive`): upit sa `includeInactive=true` ne dobija listu bez neaktivnih;
- izolacija: drugi tenant i druga lokacija ne vide tuđi keš (mutacija: obrisati `tenant_id` iz upita → test pada;
  isto za `location_id`);
- restart: zatvoriti i otvoriti isti DB fajl, keš ostaje;
- licenca: suspendovana, opozvana i otkazana → 423 sa telom hard lock-a; pravi istek → 200 iz keša; bez licence → 402;
- 502 od oblaka se ne upisuje u keš, loš (neparsabilan) odgovor takođe ne.

Recall:

- oblak gore, stavka bez neisporučenog bump-a: prosleđeno, `local_kds_items` prepisan iz odgovora, revizija raste;
- oblak dole: 409 `KDS_RECALL_NEEDS_CLOUD`, ništa se ne upisuje, nema outbox reda;
- oblak gore a stavka ima neisporučen `kds.item.bumped.offline`: 409 (mutacija: ukloniti uslov → test pada);
- stavka drugog tenanta ili lokacije: 404 `KDS_ITEM_NOT_FOUND`, oblak se ne zove;
- licenca: blokirana 423, bez licence 402, pravi istek po pravilu bump-a (pre `lockedAt` prolazi, posle 402);
- posle 409 i oporavka veze: bump stiže u oblak, pa sledeći recall prolazi (redosled iz 3.5).

Pokrivenost vrata: `hard-lock-writes-by-state` dobija `PATCH .../recall` u tabeli (blokirano 423 pod svim stanjima);
`hard-lock-blocked-reads` dobija `/api/backend/kds/stations` kao čitanje koje blokirana licenca odbija.

## 5. Šta ovaj plan ne rešava

- Lokalni `expo` i `cancelledItems` (ostatak faze 3), lokalni `/ws/kds` (faza 2), cloud strana
  `/sync/kds/mirror` i `/boards` (nije isporučena; kad stigne, keš stanica se zamenjuje ogledalom bez promene rute).
- Nova stanica ili preimenovanje bez veze se ne vidi dok se veza ne vrati (keš je slika poslednjeg odgovora).
- Ništa nije pokrenuto: plan je pisan iz koda i dokumenata, bez izvršenih testova.

## 6. Redosled i rizici

1. Keš stanica + ruta (nezavisno, manji rizik). 2. Recall ruta. 3. Tabele vrata.
   Rizik: ključ keša po `includeInactive` i po lokaciji; stari keš sa stanicom koja je u oblaku obrisana ostaje do 12 h
   (isti prag kao ogledalo table), što je prihvatljivo jer bump na nju ide kroz isti lokalni red.
