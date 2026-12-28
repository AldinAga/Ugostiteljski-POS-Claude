# Gateway: stanje licence i šta kasa sme

Izvor istine su testovi u `apps/site-gateway/src/licensing/licence-states.test.ts` (svako stanje
jedan scenario, granice do milisekunde) i `components/hard-lock.ts`. Tabela ih samo sažima; kad se
razlikuje od koda, važi kod.

"Dozvoljeno" znači da hard-lock middleware pušta zahtev. "Zatvaranje računa" je `close_order`
(plaćanje otvorenog računa), "štampa" je `print_receipt`. Lista dozvoljenih radnji pod zaključavanjem
je `ENTITLEMENT_HARD_LOCK_ACTIONS`, podrazumevano:
`close_order, print_receipt, login, logout, refresh_entitlement, subscription_status, health, kds_bump`.

| Stanje                                           | Kada nastaje                                                      | Nova narudžbina / pisanje | Zatvaranje računa i štampa | Čitanje                                                                                                   | Poruka radniku                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------- | ------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| VALID                                            | do `valid_until` uključivo                                        | da                        | da                         | sve                                                                                                       | bez upozorenja                                                          |
| VALID, blizu isteka                              | poslednji sat pre `valid_until`                                   | da                        | da                         | sve                                                                                                       | nema (poznata rupa, test `it.fails`)                                    |
| GRACE                                            | od `valid_until` + 1 ms do `grace_until` uključivo                | da                        | da                         | sve                                                                                                       | "Licenca je istekla <datum>; rad je dozvoljen do <datum>."              |
| EXPIRED (tvrdo zaključavanje)                    | od `grace_until` + 1 ms, pretplata aktivna, probna ili `past_due` | ne, 423                   | da                         | sve (obično zaključavanje)                                                                                | "Licenca je istekla. Obnovite pretplatu u Centralnom adminu."           |
| Otkazana pretplata                               | `subscriptionStatus = cancelled`, čak i pre isteka                | ne, 423                   | da                         | samo ruta za otvoren račun (BLOCKED)                                                                      | "Pretplata je otkazana."                                                |
| Suspendovana pretplata                           | `subscriptionStatus = suspended`                                  | ne, 423                   | da                         | samo ruta za otvoren račun (BLOCKED)                                                                      | "Pretplata je suspendovana."                                            |
| Povučena instalacija                             | `INSTALLATION_REVOKED`                                            | ne, 423                   | da                         | samo ruta za otvoren račun (BLOCKED)                                                                      | poruka opoziva instalacije                                              |
| Nevažeći potpis                                  | licenca izmenjena posle potpisivanja                              | ne, 423                   | da                         | obično zaključavanje                                                                                      | "Licenca nije važeća" (`ENTITLEMENT_MISSING`)                           |
| Nepoznat ključ                                   | licenca potpisana ključem koji gateway još ne zna                 | ne, 423                   | da                         | obično zaključavanje                                                                                      | "Licenca nije važeća"; otključava se čim Centralni admin vrati ključeve |
| Sat vraćen unazad                                | više od ~10 min                                                   | ne, 423                   | da                         | zavisi od poslednjeg potpisanog statusa: `active` ne blokira čitanje, `suspended` i `cancelled` blokiraju | `CLOCK_TAMPER_SUSPECTED`                                                |
| Centralni admin nedostupan, licenca važi         | mreža ili Centralni admin ne radi                                 | da                        | da                         | sve                                                                                                       | zapisuje se razlog osvežavanja, kasa ne smeta                           |
| Nema važeće licence i Centralni admin nedostupan | licenca nečitljiva, roditelj ne odgovara                          | ne, 423                   | da                         | obično zaključavanje                                                                                      | `ENTITLEMENT_MISSING_OFFLINE`, "Licenca nije važeća..."                 |

## Važne tačke

- Zatvaranje računa i štampa rade u svakom zaključanom stanju. Kuhinja može da završi stavku koja
  već postoji (`kds_bump` je na listi).
- Storno već izdatog fiskalnog računa (`POST /fiscal/invoices/:id/refund`) prolazi samo pod isteklom
  (`safe_mode` i `hard_lock` isto) i suspendovanom licencom; vlasnikova odluka od 28.12.2026.
  Dozvola `pos.payments.refund` i PIN šefa ostaju isti, nova prodaja ostaje zaključana. Otkazana,
  opozvana, nevažeća licenca i sat vraćen unazad drže storno zaključan (`stornoPassesLock`).
  Isto stanje propušta i `POST /api/backend/auth/approval-assertion`, PIN šefa za storno iznad praga.
  Pod suspenzijom (samo tada) otvorena su i čitanja `GET /fiscal/invoices` (lista, bez `orderId`) i
  `GET /fiscal/queue`, da se pogrešan račun nađe (`suspendedMayFindReceipt`). Ponovno slanje
  (`resend`) ostaje zaključano: služi samo za prodaje, ne za storno.
- "Blokirano" zaključavanje (suspendovano, otkazano, opozvano) pušta samo čitanja potrebna da se
  otvoren račun vidi, naplati i zatvori, plus licencu, stanje zaključavanja, uparivanje i zdravlje.
  Meni, plan sale, izveštaji i istorija ostaju zaključani. Lista je `BLOCKED_READ_ROUTES`.
- Istek nije prekid usred smene: u `grace_until` je kasa još u GRACE, prvi milisekund posle je
  zaključana. Test `a shift that crosses the whole licence lifetime` prati celu smenu bez restarta.
- Posle zaključavanja kasa se vraća na prvom uspešnom osvežavanju licence (heartbeat do 5 min, ili
  odmah dugmetom na kasi), bez restarta gateway-a.
- `safe_mode` licenca posle isteka dozvoljava samo radnje sa liste; ostalo je odbijeno.

## Poznate rupe

- Nema upozorenja "licenca uskoro ističe". Test `tells the worker in Serbian that the licence is
about to expire` je `it.fails` i pocrveneće onog dana kad se upozorenje doda.
- Da li cloud zaista prihvata staru narudžbinu (odluka ispod) i po kom vremenu, tek treba da
  se uskladi sa cloud-api (chat 9); gateway danas ne šalje vreme koje se može proveriti (vidi dole).

## Kasna narudžbina posle blokade

Odluka vlasnika (27.12.2026): "Prihvati staru". Narudžbina napravljena PRE blokade prihvata se u
cloudu čak i kad stigne posle nje; napravljena posle blokade ne.

Šta gateway radi danas, po kodu:

- Nova narudžbina posle zaključavanja se ne pravi (423 na kasi), pa kasna narudžbina može da
  nastane samo iz reda koji je već bio napravljen pre blokade.
- Red za slanje (`outbox`) ne staje zbog blokade na gateway-u. Kad cloud odgovori licencnim razlogom
  (402, 423, `licence_blocked`, `subscription_expired`, `no_entitlement`), red se ne baca i ne računa
  kao greška: ostaje u redu, označen `Held: `, i šalje se ponovo na `licenceHoldMs` (polovina do
  cele vrednosti), uz očuvan redosled po narudžbini. Kad licenca ponovo važi, stiže sve što je čekalo.
- Šta se šalje u svakom događaju (`POST /sync/events`): `eventId`, `aggregateId`, `eventType`
  (npr. `order.created.offline`), `occurredAt`, `tenantId`, `gatewayId` i telo. Ključ
  idempotentnosti je `X-Idempotency-Key = eventId`, pa ponovljeno slanje ne duplira.

Šta cloud NE može da pouzdano utvrdi iz toga, i predlog za chat 9:

- `occurredAt` je trenutak upisa u red, uzet iz SQLite (`datetime('now')`): oblik
  `YYYY-MM-DD HH:MM:SS` u UTC, bez `T` i `Z`, sa sekundom, po satu računara, ne po pouzdanom satu.
  Telo `order.created.offline` nema vreme nastanka narudžbine. Da bi "napravljena pre blokade" bilo
  proverljivo, treba jedno od dva: (a) gateway u telo dodaje `createdAt` u ISO obliku sa `Z`, iz
  pouzdanog sata (isti sat kojim se vodi `lockedAt`), ili (b) cloud poredi `occurredAt` sa trenutkom
  blokade koji sam zna (suspenzija u Centralnom adminu), uz toleranciju od jedne sekunde.
- Gateway zna svoj trenutak zaključavanja (`lockedAt`, donja granica: poslednji put kad je kasa
  sigurno bila otključana), ali ga ne šalje. Treba odlučiti da li cloud ide po svom vremenu blokade
  (suspenzija, otkazivanje) ili po `lockedAt` gateway-a; za istek roka važi `grace_until`.
- Račun koji se u gateway-u fiskalizuje posle blokade već ima isto pravilo (`created_at + 1 s`
  mora biti pre `lockedAt`, inače se odbija). Isto pravilo bi trebalo da vodi i cloud.

Dok se ovo ne uskladi, gateway ništa ne menja: red čeka i šalje se čim cloud prihvati. Nijedan
test na gateway-u ne dokazuje prihvatanje starih narudžbina, jer to odlučuje cloud.
