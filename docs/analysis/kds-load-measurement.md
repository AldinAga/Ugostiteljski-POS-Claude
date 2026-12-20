# Koliko stavki kuhinjski ekran drži (kds-web)

Test: `apps/kds-web/src/perf/loadCapacity.test.tsx`. Montira pravu `Station` rutu (React + Zustand), puni je tablom od 100, 300, 700 i 1500 stavki (po 3 stavke po porudžbini), pa 5 puta meri pun `board:sync` push preko WS događaja i 5 puta promenu `bumpingIds`. Uzima se medijana.

## Merenje (jsdom, spora mašina, jedan prolaz, 2026-12-20)

| Stavki na tabli | Prvi prikaz | Jedan WS push | Jedan bump | Push < 50 ms | Push < 100 ms | Stavki/min na 50% CPU |
| --------------- | ----------- | ------------- | ---------- | ------------ | ------------- | --------------------- |
| 99              | 608 ms      | 58 ms         | 34 ms      | ne           | da            | 162                   |
| 300             | 528 ms      | 70 ms         | 39 ms      | ne           | da            | 137                   |
| 699             | 1066 ms     | 212 ms        | 99 ms      | ne           | ne            | 48                    |
| 1500            | 987 ms      | 221 ms        | 257 ms     | ne           | ne            | 31                    |

Kako se čita:

- "Stavki/min" pretpostavlja da svaka stavka košta 2 push-a i 2 bump-a (stiže, start, gotovo, novi push) i da ekran sme da troši najviše pola svakog minuta na render: `0.5 * 60000 / (2*push + 2*bump)`. To je račun iz izmerenih medijana, ne merenje pod stvarnim tokom poruka.
- Ispod 50 ms ni jedna veličina ne staje na ovoj mašini. Ispod 100 ms staje tabla do oko 300 stavki.
- Brojke su jedan prolaz i šume. Red 99 stavki (58 ms) je sporiji od očekivanog, verovatno zagrevanje JIT-a, a red 1500 ima push sličan 700. Za odluku uzeti red veličine (oko 70 ms na 300, oko 200 ms na 700+), ne decimale.
- Reference iz #120 (700 stavki oko 320 ms render, push oko 44 ms, bump 30 ms) su na istoj klasi mašine; ovde je push na 700 veći jer se u svakom push-u zamenjuje ceo snapshot od 233 porudžbine.

## Šta test proverava (i ne zavisi od mašine)

Za svaku veličinu: jedan push daje tačno 1 commit i najviše `porudžbine + stavke` renderovanja; promena `bumpingIds` renderuje najviše `stavke` redova. Vremena se samo ispisuju (`[kds-capacity]`), ne proveravaju, jer bi pad na zauzetom CI runneru bio lažna uzbuna.

## Mutacioni dokaz

U `OrderCard` je privremeno dodato `useKDSStore((s) => s.bumpingIds)` (kartica se pretplati na ceo niz). Test za 300 stavki je pao: `expected 400 to be less than or equal to 300` (100 kartica više). Izmena je vraćena (`git checkout`), u PR-u nema izmena izvora.

## Šta NIJE mereno

- Pravi uređaj (tablet/mini PC u kuhinji). jsdom na ovoj mašini nije isti CPU ni isti brauzer, bez stvarnog layout-a i paint-a.
- Prava mreža: latencija, gubici paketa, reconnect. WS poruke su simulirane događajem `kds:ws-message`.
- Staging i pravi cloud-api (stvarna veličina i učestalost snapshot-a).
- Dugotrajna memorija: nema sat-dva rada, nema provere curenja.
- Zvuk (`playNewOrderSound`): push je bez novih porudžbina, pa se zvuk ne okida.
- Expo pod opterećenjem: ovde je samo Station. Expo ima postojeći test u `perf/load.test.tsx` (200 kartica).
- Stvarni tok poruka X poruka/min: računato iz medijane jednog push-a, nije puštano 60 s kontinuirano.
- Pad 1 s časovnika (`now` tick u Station) je isključen (fake timers).
