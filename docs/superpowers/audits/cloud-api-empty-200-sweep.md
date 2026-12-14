# cloud-api: sweep za obrazac "prazan 200 / ignorisan rezultat / tihi delete"

Osnova: origin/master 35792c81. Obim: ceo `apps/cloud-api/src`. Preskoceno: `modules/tenant/table*` i `area*` (grana fix/tables-tenant-scope).
Metod: svaki kontroler je pracen do servisa (cetiri pregleda po grupama modula, plus rucna provera `tenant` modula i grep po kontrolerima za `await this.x.y(...)` bez dodele). Nista nije pokretano; nalazi su iz citanja koda.

Obrasci: (a) kontroler ignorise rezultat servisa koji vraca undefined umesto da baci izuzetak, pa radi nesto osetljivo; (b) prazan 200 za tudji ili nepostojeci id; (c) delete/deactivate/update koji tiho uspe za tudji id (bez RETURNING provere).

## Rezime

Nijedan nalaz visoke ili srednje ozbiljnosti u obrascima (a), (b), (c). Jedini slucaj obrasca (a) sa forgiranim tokenom je vec poznati `table.controller` `getQrToken` (van obima, popravlja ga druga grana). Pravi nalazi su kozmeticki (LOW): tenant izolacija drzi, nema curenja ni tudjeg upisa, ali odgovor je los (200/204 gde treba 404).

## Nalazi u obrascima (a)-(c)

| #   | file:line                                                                                   | Ruta                                                    | Sta se desi za tudji/nepostojeci id                                                                                                                | Ozbiljnost      |
| --- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1   | `modules/tenant/location.controller.ts:55-61` (servis `location.service.ts:104-125`)        | `PUT /locations/:id`                                    | `update` vrati `undefined` (UPDATE ... RETURNING bez reda), kontroler vrati prazan 200                                                             | LOW             |
| 2   | `modules/tenant/location.controller.ts:47-52` (servis `location.service.ts:75-82`)          | `GET /locations/:id`                                    | prazan 200 umesto 404 (Swagger obecava 404). Servisni `findById` mora ostati `undefined` jer ga koriste `owner.service.ts:177,191,228`             | LOW             |
| 3   | `modules/tenant/location.controller.ts:68-70` (servis `location.service.ts:127-133`)        | `DELETE /locations/:id`                                 | UPDATE `isActive=false` bez RETURNING provere: 204 za tudji i nepostojeci id (obrazac (c)); tenant je u WHERE pa se nista ne menja                 | LOW             |
| 4   | `modules/tenant/legal-entity.controller.ts:64-69` (servis `legal-entity.service.ts:95-132`) | `PUT /legal-entities/:id`                               | `update` vrati `undefined`, prazan 200                                                                                                             | LOW             |
| 5   | `modules/tenant/legal-entity.controller.ts:55-59` (servis `legal-entity.service.ts:67-74`)  | `GET /legal-entities/:id`                               | prazan 200 umesto 404                                                                                                                              | LOW             |
| 6   | `modules/tenant/legal-entity.service.ts:138` (kontroler `legal-entity.controller.ts:75-77`) | `DELETE /legal-entities/:id`                            | `if (!entity) return;` pa 204 za tudji/nepostojeci id (obrazac (b)/(c)); nema efekta                                                               | LOW             |
| 7   | `modules/tenant/legal-entity.service.ts:148`                                                | `DELETE /legal-entities/:id`                            | `throw new Error(...)` kad su lokacije povezane: klijent dobija 500 umesto 409                                                                     | LOW             |
| 8   | `modules/catalog/catalog.service.ts:761-771` (kontroler `catalog.controller.ts:396-402`)    | `DELETE /catalog/products/:id/modifier-groups/:groupId` | Tudji/nepostojeci `groupId` daje 204 i brise nista; proizvod je tenant-proveren (tudji proizvod = 404). Namerno idempotentno (komentar u kodu)     | LOW, ne menjati |
| 9   | `modules/auth/approval.controller.ts:113`                                                   | `POST /auth/approval-assertion`                         | `body.documentId` se potpisuje u token bez provere da dokument postoji/pripada tenantu; token vezuje `tenant_id`, pa vazi samo za sopstveni tenant | LOW             |

Provereno i ispravno (ukljuceno zbog toga sto su delovala sumnjivo): `catalog.controller.ts:175,300,350,386` (servis baca NotFound), `employee.controller.ts:130,154,161,169` i `role.controller.ts:68,79,91` (servis baca NotFound ili je roditelj proveren bacajucim `ensureEmployee`/`findById`), `tenant.controller.ts:140` (id je uvek sopstveni tenant), join-table brisanja `employee.service.ts:305` i `role.service.ts:126` (roditelj proveren), `owner.service.ts:177,191,228` (rezultat `locationService.findById` se proverava), sva plaćanja/smene/porudzbine (`ensure*` baca 404, upisi imaju tenant u WHERE i proveravaju RETURNING).

## Povezano, van obrasca (a)-(c); nije potvrdjeno, ne popravlja se ovde

| file:line                                                             | Opis                                                                                                                                                          | Ozbiljnost                    |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `modules/inventory/inventory.service.ts:447-481`                      | `updateInventoryProduct` upisuje `unitOfMeasureId` iz tela bez `ensureUom`: tudji id se vezuje za svoj red                                                    | MEDIUM, uticaj nije potvrdjen |
| `modules/inventory/inventory.service.ts:1281-1305`                    | `updatePurchaseOrder` prosledjuje `supplierId`, `warehouseId`, `status` iz tela bez provere vlasnistva i mimo state masine                                    | MEDIUM, nije proveren DTO     |
| `modules/orders/order.controller.ts:84,117`                           | guest add-item i send-to-kitchen nisu vezani za `guestTableId` iz tokena (samo tenant); moguce da to pokriva `common/guards/guest-token-containment.e2e-spec` | MEDIUM, nije potvrdjeno       |
| `modules/sync/sync.service.ts:468,528,568` (ruta `POST /sync/events`) | offline event-i ne porede `locationId` sa lokacijom uredjaja (samo `order.created.offline`, red 406); isti tenant, druga lokacija                             | MEDIUM, nije potvrdjeno       |
| `modules/payments/payment.service.ts:924-999,242-252,739`             | `orderItemId`, `allocations[].orderItemId`, `paymentId` iz tela se cuvaju bez provere tenanta                                                                 | LOW                           |
| `modules/auth/employee.service.ts:55,251`                             | `locationId`/`userId` iz DTO bez provere tenanta                                                                                                              | LOW                           |
| `modules/shifts/shift.service.ts:70-74`                               | `rosterEntryId`, `roleId`, `closedByEmployeeId` bez provere                                                                                                   | LOW                           |
| `modules/notifications/notifications.service.ts:216,352`              | konacni UPDATE filtrira samo po `id` (tenant proveren pre toga); `deviceId` bez provere                                                                       | LOW                           |

## Plan popravke (grana fix/empty-200-sweep)

Samo nalazi 1-7: kontroleri `location` i `legal-entity` bacaju `NotFoundException` za `undefined`; `LocationService.delete` i `LegalEntityService.delete` proveravaju RETURNING; `throw new Error` postaje `ConflictException`. Tenant predikat ostaje u svakom WHERE. Nalazi 8 i 9 se ne diraju (8 je namerno, 9 nema efekta). Stavke "van obrasca" su predlog za posebne zadatke.
