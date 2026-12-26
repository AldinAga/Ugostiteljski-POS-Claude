# Satni prolaz licenci (parent-licence-sweep): šta znači crven posao

Worker svakog sata poziva `POST /api/v1/internal/jobs/parent-licence-sweep`. Cloud-api pita
Centralni admin za licencu svakog (ne-demo) restorana. Posao je crven kad worker baci grešku.

## Kad je posao crven

| Slučaj                                                                  | Šta se desilo                                                                                          | Šta uraditi                                                                                |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| HTTP 503 od cloud-api, poruka "odbio zahtev (HTTP 401 ...)"             | Servisni token je rotiran ili opozvan. Prolaz staje na prvom odgovoru.                                 | Proveriti i zameniti servisni token.                                                       |
| HTTP 503, poruka "ograničava brzinu (HTTP 429 ...)"                     | Centralni admin ograničava brzinu. Token je u redu.                                                    | Ništa; sledeći prolaz ponavlja. Ako se ponavlja satima, smanjiti učestalost.               |
| HTTP 503, "Nijedna provera licence nije uspela (N neuspelih, HTTP 403)" | Nijedan restoran nije uspešno proveren. Najčešće opozvan ili pogrešno zadat token (403 na svaki upit). | Isto kao 401: proveriti token i opseg. U logu cloud-api je jedan `error` red po restoranu. |
| Worker: "completed with N failed" (bez 503)                             | Prolaz je završen, ali je N restorana ostalo neprovereno. Ostali su uspešno osveženi.                  | Pogledati `warn` redove u logu cloud-api (`Provera licence za restoran ...`).              |

## 403 naspram jednog trajno neispravnog restorana

- **403 je alarm.** Loguje se kao `error`. Ako je samo jedan restoran dobio 403 među uspešnim,
  prolaz se ne prekida (restorani iza njega ne smeju da ostanu bez provere dok im ističe
  `graceUntil`), ali je posao crven zbog `failed > 0`.
- **404, neispravan datum ili "ne mogu da potvrdim" (`status: error`)** vezani su za jedan restoran.
  Loguju se kao `warn`, ostali restorani se normalno osvežavaju, ali `failed` ostaje veći od 0,
  pa je satni posao crven **sve dok se taj restoran ne ispravi u Centralnom adminu** (ili se
  ukloni iz `tenant_licence_state`). To nije kvar veze: ako u logu stoje samo `warn` redovi za
  isti restoran svakog sata, ispravlja se taj restoran, ne token.
- Sačuvana licenca takvog restorana se ne menja; ističe po svom `graceUntil`.

## Feed promena (parent-feed)

Feed nema restoran kome bi pripisao grešku, pa se svaki 403 tamo tumači kao nedostupnost
(`ParentUnavailableError`, 503). Razlika u odnosu na prolaz je namerna.
