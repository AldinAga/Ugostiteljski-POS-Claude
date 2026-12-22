# Red „čeka fiskalizaciju“ (dizajn, bez koda)

Status: odobren kao dizajn. Kod se ne piše dok računovođa ne odgovori na pitanja 12 i 13 (issue #89),
jer zakon određuje da li je red uopšte dozvoljen ili prodaja mora da se blokira.

## Problem

Kad gateway ne može da izda fiskalni račun za već naplaćenu porudžbinu (503 `LockStateUnknown`
posle svih pokušaja, ili 423 u režimu `optional`), ne ostaje nikakav trag. Danas stanje živi samo u
React stanju `PaymentPage` (`fiscalResult`, `fiscalBlocked`) i nestaje kad kasir napusti ekran.
Dokument koji nikad nije kreiran nije ni na listi `GET /fiscal/invoices`.

## Predlog

1. **Gde se čuva:** u gateway-u, ne u kasi. Tabela `fiscal_pending_orders` (`order_id`, `razlog`
   `LockStateUnknown` ili `Locked`, `prvi_put_viđeno`, `broj_pokušaja`), uz tenant i lokaciju kao
   svaka druga tabela. Red upisuje ruta `POST /fiscal/invoices` u trenutku kad odbije porudžbinu koja
   ima naplaćene uplate. Kasa u browseru bi stanje gubila pri osvežavanju i zameni uređaja.
2. **Kako se ponovo pokreće:** dugme „Izdaj račun“ po porudžbini iz reda (isti `POST /fiscal/invoices`,
   idempotentan po porudžbini) i automatski pokušaj kad se brava otključa. Uspeh briše red, 423 ga
   ostavlja.
3. **Hard lock:** red ne zaobilazi pravilo iz PR-a #278. Račun za porudžbinu otvorenu posle početka
   zaključavanja ostaje odbijen; red samo pamti da postoji.
4. **Baner:** dok red nije prazan, traka na vrhu kase „N računa nije fiskalizovano“, jasno različita
   od „Fiskalni račun će biti izdat naknadno“ (to znači da gateway sam ponavlja).
5. **Kraj smene:** zatvaranje blagajne prikazuje broj i iznos porudžbina u redu i traži supervizora
   za zatvaranje sa neizdatim. Samo upozorenje i zapis; blokada tek ako zakon to traži.
6. **Dugme i poruka:** za 503 posle poslednjeg pokušaja gateway sigurno nije kreirao dokument, pa
   poruka može da kaže „račun nije izdat“ umesto današnjeg „ne znamo da li je izdat“.
7. **Zakon:** ovde nema nijedne tvrdnje o roku ili obavezi. Pitanja za računovođu (12, 13): da li je
   režim `optional` dozvoljen za naše klijente, koliko dugo i pod kojim uslovima se naknadno izdaje
   račun za prodaju naplaćenu bez fiskalnog računa, i šta se evidentira za smenu i dan.
8. **Obim:** nova tabela + migracija gateway-a (nova verzija šeme), ruta za listu i ponovni pokušaj,
   UI u kasi. Dva srednja PR-a, gateway pa kasa, tek posle odgovora računovođe.

## Šta ovaj dokument ne odlučuje

Da li red sme da postoji, ili prodaja mora da se zaustavi dok račun nije izdat. To određuje zakon, ne
tim; ako računovođa kaže da mora da se zaustavi, ovaj red se ne gradi i ostaje današnje blokiranje u
režimu `required`.
