# Proba ponovnog slanja fiskalnog računa (resend) na test gateway-u

Stanje: plan, ništa nije pokrenuto. Čeka vlasnika (odobrenje i PIN-ovi).
Važi samo za test lokaciju na stagingu. Nikad `:13100` ni Dunja Caffe.

## Zašto treba lažni PFR

Staging gateway ima samo provajdera `mock`, koji nikad ne vraća grešku, pa račun ne može da dođe do
`failed_terminal`. Direktno menjanje statusa u bazi ne dolazi u obzir: ne proverava pravi put.

## Priprema (traži odobrenje vlasnika)

1. Novi kontejner `pos-fakepfr-claude` na NAS-u (ime sa `-claude`, postojeće kontejnere ne dirati,
   ne sme da izađe). Na svaki zahtev odgovara 400; prekidač prebacuje odgovor na uspeh.
2. Fiskalni profil test lokacije prebaciti sa `mock` na `http`: `baseUrl` ka lažnom PFR-u, registrovan
   `api_key_ref`. Posle probe vratiti na `mock`.
3. Prijava u admin i PIN-ovi dva zaposlena: kasir sa ključem `pos.payments.refund` i supervizor koji
   odobrava. PIN-ove unosi vlasnik.

## Koraci i očekivanja

| # | Korak | Očekivano |
|---|-------|-----------|
| 1 | Izdati prodajni račun (`POST /fiscal/invoices`), lažni PFR odbija | status `failed_terminal` odmah (odbijanje se ne ponavlja), u listi nedavnih računa vidi se „Pošalji ponovo“ |
| 2 | Resend bez odobrenja | 403 `APPROVAL_REQUIRED` |
| 3 | Resend uz PIN supervizora | 202, status `failed_retryable`, jedan red u `fiscal_resends` (ko je poslao, ko je odobrio, zbog čega je pao) |
| 4 | Lažni PFR na uspeh, sačekati sledeći ciklus | `succeeded`, isti `RequestId`, i dalje jedan dokument |
| 5 | Dvostruki dodir na drugom računu | drugi odgovor 409 `ALREADY_QUEUED`, ništa dodatno poslato |
| 6 | Poseban račun čija je uplata poništena ili promenjena (gotovina poništena, plaćeno karticom) | 409 `PAYMENT_VOIDED`, status ostaje `failed_terminal` |
| 7 | Račun preuzetog QR računa sa online uplatom | 202 (online se fiskalizuje kao Card) |
| 8 | Isti zahtev pod licencnim zaključavanjem | 423, resend je blokiran dok je licenca zaključana |

## Šta se proverava u bazi posle

- `fiscal_documents`: broj dokumenata isti kao pre resend-a.
- `fiscal_resends`: tačno jedan red po uspešnom resend-u, nijedan za odbijene.
- Lažni PFR je za isti račun video isti `RequestId` pri svakom pokušaju.

## Čišćenje

Profil nazad na `mock`, `pos-fakepfr-claude` zaustaviti i ukloniti (samo svoj kontejner), test račune
ne brisati bez odobrenja vlasnika.
