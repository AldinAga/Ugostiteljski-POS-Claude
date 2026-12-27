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
- Pitanje da li nova narudžbina sme da stigne kroz `/sync/events` pod blokom još nije odlučeno
  (LICENSING-100, tačka 3).
