# Podela računa po stavkama (B2): dizajn

Status: samo dizajn, bez koda. Ne gradi se pre odgovora računovođe na pitanja 12 i 13 (Admin Panel
#89). Polazi od `2026-12-20-b3-split-by-item-fiscal-draft.md` (skelet iza flag-a već postoji) i od
`2026-09-29-card-and-split-payment-design.md` (podela po iznosu, već u produkciji).

Odluke vlasnika: podela po stavkama mora da postoji PRE produkcije; kartica je samo evidencija
(terminal banke je nezavisan); da li gost dobija svoj fiskalni račun odlučuje računovođa.

## Šta danas postoji (provereno u kodu)

- Podela po iznosu: više uplata na jednu porudžbinu, jedan fiskalni račun sa svim načinima plaćanja.
- Gateway: skelet `FISCAL_SPLIT_BY_ITEM` (isključen), kolona `fiscal_documents.split_index` i indeks
  (tenant, lokacija, porudžbina, `transaction_type`, `split_index`). `POST /fiscal/invoices` sa `split`
  vraća 409 ili 501 i ne upisuje ništa.
- Cloud: tabela `payment_allocations` već ima `order_item_id` i iznos po stavci. Da li je
  `capturePayment` danas popunjava iz zahteva kase, treba proveriti pre koda.
- Gateway nema nikakvu evidenciju „koja stavka je plaćena kojom uplatom“ (`local_payments` ima samo
  iznos i način).

## Tok: kasa, gateway, fiskal

1. Kasa u modu „po stavkama“ bira stavke gosta i pravi uplatu sa spiskom `{ stavka, količina, iznos }`.
2. Gateway upisuje uplatu i alokaciju po stavkama u istoj SQLite transakciji (novi red po stavci), uz
   proveru da je zbir alokacija jednak iznosu uplate i da nijedna stavka nije plaćena preko svoje cene.
   Provera je u gateway-u, ne u kasi.
3. Kad su sve stavke plaćene, porudžbina se zatvara (kao danas) i kreće fiskalizacija, po jednoj od
   dve varijante.

### Varijanta A: jedan zbirni račun (današnje ponašanje)

Gateway izda jedan račun za celu porudžbinu, sa svim načinima plaćanja, kao u dizajnu od 2026-09-29.
Podela po stavkama živi samo u evidenciji plaćanja i izveštajima. Nema promene šeme fiskala.
Gost ne dobija sopstveni račun.

### Varijanta B: jedan račun po gostu

Gost je grupa uplata (`split_index`). Za svaku grupu gateway izda običan `Normal` račun sa stavkama
te grupe. Zbir stavki svih računa mora da bude jednak porudžbini, to proverava server.

- Atomski: ili se izda svih N računa, ili se porudžbina ne označi kao fiskalizovana; neizdati računi
  ostaju u redu iz `docs/fiscal-pending-queue.md`, po (porudžbina, `split_index`).
- Deo jedne stavke (trećina pice) traži razlomačku količinu ili poseban red „deo stavke“ sa iznosom;
  da li fiskalni uređaj prima razlomačku količinu nije proveravano i proverava se pre koda.
- Bakšiš nije u računu dok računovođa ne potvrdi da nije promet.

## Idempotencija

Ključ je (porudžbina, `transaction_type`, `split_index`): isti zahtev ponovljen posle prekida vraća
postojeći dokument, nikad drugi. Varijanta A koristi `split_index = 0`, pa je jednaka današnjem
pravilu „jedan račun po porudžbini“. Uplata već ima idempotenciju po klijentskom `id`.

## Storno dela

Storno je po računu, ne po porudžbini; referent je broj tog računa. U varijanti A storno cele
porudžbine je jedan storno, delimičan storno stavke nije podržan (danas važi isto). U varijanti B
storno gosta je jedan storno njegovog računa, a storno cele porudžbine je N storna. Storno ostaje
zaključan u hard-locku (PR #278 ga ne dozvoljava).

## Interakcija sa „čeka fiskalizaciju“ i hard-lockom

- Red „čeka fiskalizaciju“ se u varijanti B vodi po (porudžbina, `split_index`), ne po porudžbini, da
  bi gost čiji je račun prošao ostao fiskalizovan dok drugi čeka.
- Hard lock (#278): račun grupe je dozvoljen samo ako je cela porudžbina otvorena pre početka
  zaključavanja i ako je grupa plaćena; zbir stavki grupe mora da bude jednak iznosu njenih uplata.
  Pravi lock daje 423 (konačno), nepoznato stanje 503 (kasa ponavlja, #332).
- Delimično izdati računi su moguć ishod (jedna grupa prošla, druga ne): ostaju vidljivi u banneru
  „N računa nije fiskalizovano“ dok se ne izdaju ili dok ih supervizor ne zatvori.

## Šta se menja

- Gateway: tabela alokacija uplata po stavkama (nova verzija šeme), provera zbira, izdavanje po
  grupi iza flag-a, red „čeka fiskalizaciju“ po `split_index`, `GET /orders/:id/payments` sa alokacijama.
- Cloud-api (chat 9): `capturePayment` prima i čuva alokacije po stavkama u `payment_allocations`
  (ako već ne čuva), sync događaj `order.payment_recorded.offline` nosi alokacije, izveštaji po
  gostu/stavci su opcioni.
- Kasa (pos-web): ekran za izbor stavki po gostu, prikaz „Plaćeno / Preostalo“ po stavci, dugme „Izdaj
  račun“ po gostu iz reda, upozorenje pri zatvaranju smene za neizdate račune.

## Redosled posle odgovora računovođe

1. Odgovor 12/13: jedan račun ili račun po gostu, razlomačka količina, bakšiš.
2. Provera fiskalnog uređaja: razlomačka količina i više računa za isti sto u istom trenutku.
3. PR 1 gateway (alokacije + provera zbira, bez izdavanja po gostu), PR 2 cloud-api, PR 3 kasa,
   PR 4 izdavanje po gostu samo ako je odgovor „račun po gostu“. Varijanta A traži samo PR 1 do 3.

## Otvoreno

- Pitanja 12 i 13 računovođi (jedan račun ili po gostu; da li je `optional` režim dozvoljen).
- Razlomačka količina na fiskalnom uređaju.
- Da li `capturePayment` danas popunjava `payment_allocations` iz kase.
