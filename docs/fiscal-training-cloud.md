# Fiskalna obuka u cloud-u: pravila

Stanje: grana `feat/fiscal-training-closed`, migracija 0070 (numeracija se menja kad se ranije grane spoje).

## Događaji koje cloud prima

- `fiscal.training_closed` `{closedAt, firstDocumentId}`: prvi pravi fiskalni račun lokacije. Upis jednom, nikad se ne menja ni ne briše; lokacija je ona koju gateway ima uparenu, ne polje iz poruke.
- `receiptKind` (`fiscal` | `training` | `non_fiscal`) u payload-u: na `order.created.offline`, na zatvarajućoj `order.payment_recorded.offline` i na `order.item_voided.offline` koji zatvara račun. Bez polja račun se ne menja. Nepoznata vrednost se ignoriše uz upozorenje.
- `GET fiscal/storno-approval-threshold/provider-mode` vraća `trainingClosedAt`. 503 znači "nepoznato", ne "nije zatvoreno".

## Pravila

- `fiscal` uvek računa račun u promet i PDV, i kad je otvoren kao obuka.
- `training` i `non_fiscal` se odbijaju za račun za koji cloud već ima uspešan stvaran fiskalni dokument (Normal ili Advance, ne Training, ne MOCK-). `training` se odbija i kad je stavljen posle zatvaranja obuke lokacije.
- Odbijanje ne baca uplatu: uplata se upisuje, račun ostaje fiskalan, audit red `sync.receipt_kind_refused`.
- Dozvola `fiscal.training.manage` pripada samo ulozi vlasnika (ni admin ni prilagođena uloga).

## Pravilo o vremenu sa kase (odobreno 28.12.)

Račun obuke otkucan **pre** prvog pravog računa može stići u cloud posle njega (offline red). Takav ostaje obuka. Poredi se `occurredAt` događaja sa `fiscal_training_closed_at`: pre zatvaranja prolazi, na ili posle zatvaranja se odbija, a bez upotrebljivog vremena se odbija.
Ograničenje: `occurredAt` je sat kase. Uparen, ovlašćen gateway može da ga postavi unazad i tako zadrži račun kao obuku posle zatvaranja. Rizik je prihvaćen jer isti gateway već određuje i `receiptKind`; ako se pokaže zloupotreba, dodati server-vreme prijema kao gornju granicu.

## Izveštaji

Obuka je van prometa, PDV-a i troška/marže. Dnevna prodaja vraća `nonFiscalRevenueMinor` i `nonFiscalOrderCount`; `taxMinor` sadrži samo fiskalne račune. Fiskalni promet = `grossRevenueMinor - nonFiscalRevenueMinor`.
