# KDS E2E (mock sloj)

Playwright tok kuhinje na 1920x1080 i 1280x800: prijava (čeka odobrenje), stanice, Start, Gotovo, Expo "Spremno".
Svi pozivi su odgovoreni preko page.route, vrednosti su izmišljene.

Pokretanje (Playwright je u pos-web):

    cd apps/pos-web
    node node_modules/@playwright/test/cli.js test -c ../kds-web/e2e/playwright.config.ts

Prvo učitavanje Vite-a na svežem checkout-u traje oko 45 s. Snimci se upisuju u ovaj folder.
