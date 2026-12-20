# Marža (COGS) browser check

Playwright spec for `CogsMarginScreen` at 375x812, light and dark. The API is mocked with
`page.route` using the shapes from `src/api/cogsMarginApi.ts`.

STATUS: written but not yet run. The local web export did not finish on the machine that wrote it
(Metro hung while crawling the pnpm store), so the expected strings and the mutation check are
unconfirmed. Run it once before trusting it.

## Run

`@playwright/test` is not a dependency on master. Use a checkout that has it installed (PR #134).

```bash
cd apps/owner-mobile
EXPO_PUBLIC_FEATURE_COGS_MARGIN=true EXPO_PUBLIC_API_URL=/api/v1 \
  pnpm exec expo export --platform web --output-dir D:/ClaudeData/owner-marza-dist
pnpm exec playwright test -c e2e-marza/playwright.config.ts
```

`E2E_DIST` overrides the bundle folder, `SHOTS_DIR` the screenshot folder (default
`D:/ClaudeData/owner-marza-screens`), `E2E_PORT` the port (default 3103).

## Mutation check

Delete the literal `Nepoznato` in `CogsMarginScreen.tsx` (or in the exported bundle) and re-run: the
"nepoznat trošak nije nula" test must fail.
