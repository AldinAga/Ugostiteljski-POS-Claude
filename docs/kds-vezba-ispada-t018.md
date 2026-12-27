# KDS vežba ispada, T-018 (staging, 26.12.2026)

Samo test gateway `:13101`, Test KDS tenant. `:13100` i Dunja Caffe nisu diran. Bez izmene koda. Prekid veze i restart: chat 13 (NAS). Master u vreme vežbe: d92f2c19 (sa #523 i #531).

## Koraci i vremena (lokalno vreme NAS-a)

| Korak | Vreme             | Šta je urađeno                                        | Šta se videlo na KDS ekranu (Kuhinja, `/kuhinja/station/2943fda2-…`)                                                         |
| ----- | ----------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1     | 12:29:03          | Chat 13 šalje N1 (#1) i N2 (#2), po 2x Pica Kapričoza | „Povezano“, „Uživo“, #1 i #2 sa dugmetom Start, #62 (stara, „KASNI“, „Dugo čeka“)                                            |
| 2     | 12:29:28          | Veza gateway → cloud prekinuta                        | Posle prvog bumpa: „Lokalna tabla“, „Nije uživo od 12:29“, #1 je L-1, #2 je L-2, oba „čeka oblak“                            |
| 3     | 12:29:5x–12:30:11 | Svih 4 stavke Start pa Gotovo, bez veze               | Sve stavke ✓ sa „⏱ čeka oblak“                                                                                               |
| 4     | 12:30:42          | Restart gateway-a `:13101`, veza i dalje prekinuta    | Tabla preživela restart, L-1/L-2, „GOTOVO — DOSTUPNO ZA RECALL“, starost nastavlja (02:14 u 12:31:24), „Nije uživo od 12:29“ |
| 5     | 12:31:24          | Pregled table posle restarta                          | Isto kao gore, #62 neizmenjen                                                                                                |
| 6     | 12:31:49          | Veza vraćena                                          | Vidi dole                                                                                                                    |

## Posle povratka veze

- 12:32:07 (18 s): još „Lokalna tabla“, L-1/L-2. Dve od četiri stavke već bez „čeka oblak“, ostale dve čekaju.
- 12:32:16 (27 s): isto, stavke se isporučuju jedna po jedna. Zaglavlje „Nije uživo od 12:32“.
- 12:32:57 (68 s): tabla je cloud tabla, #1 i #2 (brojevi iz oblaka isti kao pre prekida), „Kuhinja“, #62 ponovo „KASNI“. Po jedna stavka u svakoj narudžbi još ima „čeka oblak“.
- 12:33:25 i 12:33:33 (~104 s): #1 je čist, u #2 jedna stavka i dalje „čeka oblak“ (04:14 starosti).

Ukupno od povratka veze do prve potpuno čiste narudžbe oko 100 s; druga još nije bila čista u 12:33:33.

## Nalazi

1. **Sporo pražnjenje reda.** Posle povratka veze stavke se šalju oko 15–30 s jedna po jedna, pa „čeka oblak“ ostaje preko minut i po. Nije potvrđeno da li je to namerni razmak ili posledica retry-a posle prekida.
2. **Mešani sat na istoj narudžbi.** U 12:32:57 jedna stavka pokazuje starost od ready (00:50), druga još staru lokalnu (03:44). Kuvar vidi dva različita vremena za istu pizzu.
3. **Brojevi.** Posle povratka #1 i #2 su isti brojevi kao pre prekida; L-1/L-2 su bili samo prikaz u prekidu.
4. **Dupla najava.** Na ekranu nema nove „Nova porudžbina“ poruke posle povratka (ponašanje iz #523), ali zvuk i kratki tekst najave nisam mogao da izmerim iz Browser pane-a.

## Nije proveravano

- Drugi ekran (expo na drugom uređaju): nije otvoren, jer kasa traži PIN koji nemam. Vreme do `order:ready` i SLA stanja na drugom ekranu nije izmereno.
- Zvuk najave i SLA prelaz sa „kasni“ za nove porudžbine (kasne tek kad prođe SLA prag; vežba je trajala ~4 min).
- Ni jedna greška nije popravljana.
