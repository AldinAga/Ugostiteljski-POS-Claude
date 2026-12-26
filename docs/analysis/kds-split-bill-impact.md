# Uticaj podele računa (split bill) na KDS

Pitanje: ako je stavka plaćena (ili je račun podeljen) dok je jelo još u pripremi, sme li da nestane sa kuhinjskog ekrana i Expo-a? Odgovor mora biti NE.

Status: analiza i testovi. Backend nije menjan (vodi ga chat 9).

## Kratak odgovor

- Delimično plaćanje, split po stavkama i podela na više delova NE sklanjaju stavku. Zaštićeno testom.
- Potpuno plaćen račun JESTE put kojim stavka nestaje. Čim poslednji deo uplate pokrije račun, `orders.status` postaje `closed`, a KDS prima samo `sent` i `in_progress`. Jelo u `queued`/`preparing` nestaje sa stanice i iz Expo-a, a bump i recall te stavke vraćaju 400. Nije popravljeno, predlog je niže.

## Tok podataka

1. Plaćanje (`payments/payment.service.ts`) uvećava `orders.paid_minor`. Ne dira `order_items`, ne dira `production_tickets` ni `production_ticket_items`, i ne menja `orders.status` dok račun nije pokriven.
2. Kad je `paid_minor >= total_minor` (ili popust pokrije ostatak, ili menadžer prinudno zatvori), `closeOrderIfFullyPaid` (`orders/close-order.ts`) radi `UPDATE orders SET status='closed'`.
3. `KdsService.getBoard` (`kds/kds.service.ts`):
   - tiketi stanice sa statusom iz `BOARD_TICKET_STATUSES` (`queued`, `preparing`, `partially_ready`, `ready`), u SQL-u;
   - narudžba mora imati status iz `BOARD_ORDER_STATUSES` (`sent`, `in_progress`), u memoriji;
   - stavke iz `BOARD_ITEM_STATUSES` (`queued`, `preparing`), plus `ready` stavke do 5 min u `readyItems`.
     Nijedan filter ne čita `paid_minor`, nema `paid` na stavci, a `refundDisposition` se u KDS-u uopšte ne koristi.
4. `KdsService.getExpo` radi isto: `orders.status IN ('sent','in_progress')`.
5. `bumpItem` i `recallItem` odbijaju narudžbu u statusu `closed`/`voided`/`cancelled` (BadRequest "nije moguće bump-ovati stavke").
6. kds-web (`stores/kdsStore.ts`): `setBoard` zamenjuje ceo spisak onim što server pošalje, bez ijednog filtera po statusu ili plaćanju. `Station` i `Expo` prikazuju sve iz store-a. Klijent je dakle neutralan i ne može sam da sakrije plaćenu stavku. Sve se odlučuje na serveru.

## Putevi kojima stavka može nestati

| Put                                        | Uslov                                                     | Ponašanje                                           | Ocena                                                                                                                          |
| ------------------------------------------ | --------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Račun u potpunosti plaćen                  | `status = closed` dok je ticket item `queued`/`preparing` | Nestaje sa Station i Expo; bump/recall daju 400     | RIZIK, glavni nalaz. Tipično za brzo plaćanje (šank, plati-pa-čekaj), ili poslednji deo split-a plaćen pre nego što jelo izađe |
| Popust "comp ostatak"                      | `closeOrderIfFullyPaid` sa `requirePayment=false`         | Isto kao gore                                       | RIZIK, isti uzrok                                                                                                              |
| Prinudno zatvaranje (`orders.force_close`) | `force`                                                   | Isto kao gore                                       | Verovatno namerno, ali kuhinja ne dobija signal                                                                                |
| Narudžba u statusu `ready`/`served`        | Ručno ili automatski prelazak statusa narudžbe            | Nestaje, iako stavka na stanici još nije bump-ovana | Izvan teme split-a, ali isti filter                                                                                            |
| Delimično plaćanje / split po stavkama     | `paid_minor < total_minor`                                | Ostaje                                              | OK, test                                                                                                                       |
| Void plaćanja, refund                      | Račun ostaje otvoren                                      | Ostaje                                              | OK                                                                                                                             |
| Storno stavke (`voidItem`)                 | `ticket item = cancelled`                                 | Nestaje                                             | Namerno                                                                                                                        |

Nije proverivo lokalnim testom: SQL filter po statusu tiketa (fake DB ne evaluira predikate). Ticket status se menja samo kroz bump/recall/void, ne kroz plaćanje, pa plaćanje ne može da ga pomeri.

## Testovi

- `apps/kds-web/src/stores/kdsStore.paidItem.test.tsx`: `board:sync` sa plaćenom stavkom u pripremi, za status narudžbe `in_progress` i `closed`. Proverava da stavka ostaje u store-u, da je Station prikazuje i da se bump-uje u `ready`. Drugi slučaj (`closed`) je ugovor za backend popravku: kad server počne da šalje zatvorene narudžbe sa aktivnim stavkama, klijent ih već ispravno prikazuje.
- `apps/cloud-api/src/modules/kds/kds.service.spec.ts`, blok `getBoard — plaćena stavka u pripremi`:
  - delimično plaćen račun ostaje na board-u (zaštita, zelen test);
  - potpuno plaćen `closed` račun ostaje na board-u je `it.failing`: prolazi dok je rizik prisutan, pocrveni čim se backend popravi, tada ga treba pretvoriti u običan `it`.

Mutacije (urađene, pa vraćene): u `getBoard` dodato `if (o.paidMinor > 0) return false` i serverski test delimično plaćenog računa pada. U `setBoard` dodat filter `!o.paidMinor` i sva 4 kds-web testa padaju. Test sa `it.failing` je namerno vezan za današnje (rizično) ponašanje.

## Predlog backend izmene za chat 9

1. U `getBoard` i `getExpo` ne filtrirati po statusu narudžbe, nego po stanju stavke: narudžba je na board-u ako ima ticket item `queued`/`preparing` (ili recall prozor), bez obzira da li je `orders.status` `closed`. Za `voided`/`cancelled` zadržati isključenje (stavke su stornirane).
2. U `bumpItem` i `recallItem` dozvoliti `closed` kad je ticket item aktivan. Zadržati 400 za `voided`/`cancelled`.
3. Alternativa manjeg obima: pri zatvaranju računa ne dirati ništa, ali u `closeOrderIfFullyPaid` ne dozvoliti prelaz u `closed` dok postoje ticket itemi `queued`/`preparing` (plaćeno ostaje u `paid_minor`, status ostaje `in_progress` do poslednjeg bump-a). Ovo je invazivnije jer menja trenutak oslobađanja stola i potrošnju zaliha.
4. Posle izmene pretvoriti `it.failing` u običan `it` i dodati isti slučaj za `getExpo`.
