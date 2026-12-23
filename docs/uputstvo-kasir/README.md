# Uputstvo za kasira

`uputstvo-kasir.html` je jedan fajl koji radi bez interneta: slike su ugrađene kao WebP (base64), nema spoljnih zahteva. Sadrži svetlu i tamnu temu, dugme „Nazad na vrh“ i uvećanje slike dodirom.

Ekrani su snimljeni na probnim podacima iz Playwright mock-ova (isti pristup kao `apps/pos-web/e2e`), ne na pravom restoranu. Nijedan PIN ni token nije na slikama ni u HTML-u.

## Šta je u folderu

- `uputstvo-kasir.template.html` je izvor teksta i rasporeda. Slike se vezuju sa `data-img="ime-light|dark"`.
- `snimanje.spec.ts` i `playwright.config.ts` snimaju ekrane kase (PNG, van gita).
- `vite.config.mts` pokreće `apps/pos-web` sa kešom van repoa.
- `snimaj.ps1` pokreće snimanje (jedan Vite server odjednom, pod bravom).
- `sastavi.ps1` pravi `uputstvo-kasir.html` iz šablona i snimaka.

## Ponovno snimanje posle promene UI-ja

1. U korenu worktree-a mora da postoji `node_modules` (junction na instalaciju `apps/pos-web`). Ne pokretati `pnpm install` zbog ovoga.
2. `powershell -File docs\uputstvo-kasir\snimaj.ps1` snima PNG u `D:\ClaudeData\scratch-sec\kasir-shots\slike`. Teme se biraju sa `-Themes light,dark`.
3. `powershell -File docs\uputstvo-kasir\sastavi.ps1` pravi HTML (cilj do oko 3 MB).
4. Pre predaje proveriti stranicu sa `qa.cjs` iz veštine `product-screenshot-collateral` na 1440x900 i 390x844, u obe teme.

PNG snimci se ne komituju. Brava `D:\ClaudeData\scratch-sec\test.lock` sprečava da dva agenta pokrenu dev server i Playwright istovremeno.

## Napomene

- Kasa nema posebnu traku za period odloženog isteka (grace). Traka za licencu se pojavljuje tek kad je licenca istekla ili blokirana.
- Kartica i fiskalni račun se prikazuju kao „kad je podešeno“: stvarni izgled zavisi od podešavanja restorana.
- Autor: Ald1n (https://ald1n.com).
