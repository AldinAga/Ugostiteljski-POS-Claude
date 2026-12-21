# Owner mobile: browser check of the new screens

Playwright at 375x812, light and dark, against the deployed staging web bundle. The cloud-api is
mocked per test with `page.route` (staging serves it under `/api/backend`; a local export would use
`/api/v1`, set `E2E_API_PREFIX`). No local `expo export`: every `node_modules` entry is a pnpm
junction and Metro hangs on it.

Screens covered:

- Izveštaji, "Sve lokacije": summed total, per-location comparison, partial total when one location
  answers 403, sort and filter from PR #195, contrast (AA) and 44pt touch targets.
- Marža (COGS): product and day grouping, unknown cost is "Nepoznato" and never 0,00, empty and
  error states, contrast and touch targets.

TODO Licenca: the screen is not on master (no PR for `feat/owner-license-screen` yet). Add a spec
once it is merged and deployed.

## Run

`@playwright/test` is not a dependency on master. Use a checkout that has it installed (PR #134), or
junction its `node_modules`. Call the CLI by file path, the `.bin` shim breaks through a junction.

```bash
cd apps/owner-mobile
node node_modules/@playwright/test/cli.js test -c e2e-nove-ekrane/playwright.config.ts
```

- `E2E_BASE` bundle origin (default `http://192.168.1.199:13006`)
- `SHOTS_DIR` screenshots (default `D:/ClaudeData/owner-new-screens/shots`)
- `E2E_FORCE_COGS=1` flips `featureCogsMargin` in the served copy of the bundle. The flag is off on
  staging, so without this the Marža tests are `test.skip` (the tile is missing). This tests the
  screen code in the staging bundle, not the staging configuration.
- `E2E_MUTATE="old=>new"` replaces a string in the served bundle. Mutation proof:
  `E2E_FORCE_COGS=1 E2E_MUTATE="t.margin??'Nepoznato'=>t.margin??'0,00 RSD'"` must fail the Marža
  data tests. The sort/filter specs skip themselves if the bundle has no "Sortiranje po".

The minified names in a mutation string change with every build; a patch that does not match makes
the run fail instead of passing silently.

## Findings (not fixed here)

- Marža: the stack header back link ("Nazad") is 30x30, under the 44pt target. The Marža touch
  target test excludes it by name.
- Izveštaji on web: the "Ukupan promet" and "Broj računa" stat cards render very tall and empty
  (visible in `reports-filter-*.png`). Only seen in the web bundle.
