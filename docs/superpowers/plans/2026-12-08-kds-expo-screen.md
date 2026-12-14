# KDS Expo screen (kds-web) Implementation Plan

**Goal:** Kitchen staff and the expediter see, per order, which stations are done, on a new Expo screen in `apps/kds-web`. The backend (`GET /kds/expo`, permission `kds.orders.view`) already exists and is not changed.

**Spec:** `UGOSTITELJSKI_POS_PHASE_3_KDS_PRODUCTION.md` §52-56 (in the parent folder of the repo, `D:\Claude\Ugostiteljski POS`). Read-only screen: no bump or recall from Expo in this plan.

**Working directory:** this worktree, `apps/kds-web`. Run tests from `apps/kds-web` with `npx vitest run <file>`. Run `pnpm install --frozen-lockfile` once at the worktree root first, then build `packages/module-registry` and `packages/contracts` (`npm run build --prefix packages/<name>`).

## Global Constraints

- UI strings are Serbian (Latin script, same register as `Station.tsx`). Code comments are English and explain why, not what.
- Follow the existing patterns: CSS modules next to the component (`X.module.css`), Zustand-free local state is fine, API calls through `api` in `src/api/endpoints.ts`, `logger` from `@/utils/logger`.
- Touch targets and fonts stay large and high contrast like the board. Reuse existing CSS variables from `src/index.css`; no new colour constants.
- Do not edit anything under `apps/cloud-api`. Do not add dependencies.
- Behind the gateway (`servedByGateway()`), there is no Dashboard link back; the Expo screen follows the same rule as `Station.tsx` (`!gateway` shows a back link).
- Every new file gets a Vitest test. Existing tests must keep passing (`npx vitest run` in `apps/kds-web`; note `gatewayBuild.test.ts` takes ~40 s).

### Task 1: Expo types, API call and polling hook

**Files:**

- Modify: `apps/kds-web/src/types/kds.ts` (append types)
- Modify: `apps/kds-web/src/api/endpoints.ts` (add `expoApi`)
- Create: `apps/kds-web/src/hooks/useExpoSync.ts`
- Create: `apps/kds-web/src/hooks/useExpoSync.test.ts`

Types, appended to `types/kds.ts`, exactly as returned by `KdsService.getExpo`:

```ts
export type ExpoStationStatus =
  'queued' | 'preparing' | 'partially_ready' | 'ready' | 'completed' | 'cancelled';

export interface ExpoStation {
  stationId: string;
  stationCode: string | null;
  stationName: string | null;
  status: ExpoStationStatus;
  ticketCount: number;
  oldestQueuedAt: string; // ISO
  readyAt: string | null; // ISO
}

export interface ExpoOrder {
  orderId: string;
  orderNumber: string | number;
  status: string;
  tableId: string | null;
  tableName: string | null;
  areaName: string | null;
  stations: ExpoStation[];
  overallState: string; // QUEUED | IN_PROGRESS | PARTIALLY_READY | READY | COMPLETED | CANCELLED
  allReady: boolean;
  oldestQueuedAt: string;
  allReadyAt: string | null;
}

export interface ExpoResponse {
  orders: ExpoOrder[];
}
```

API: `expoApi.get(locationId: string): Promise<ExpoResponse>` calls `GET /kds/expo` with `params: { locationId }` through `api.get<ExpoResponse>`, same shape as `boardApi.get`.

Hook `useExpoSync(locationId: string | null)` returns `{ orders: ExpoOrder[]; error: string | null; loading: boolean; lastUpdatedAt: number | null }`. It fetches at once when `locationId` is set, then every `EXPO_POLL_INTERVAL_MS = 3000` using the existing `useInterval`. A failed poll keeps the last good `orders`, sets `error` to `'Nema veze sa serverom.'`, and clears it on the next success. No WebSocket in this task (comment: shortcut, polling at 3 s is enough for a read-only view; upgrade to the `board:changed` push if load matters). A response arriving after unmount or after `locationId` changed must be ignored.

Tests (mock `expoApi.get`, use fake timers): first fetch fills `orders`; second poll after 3000 ms refreshes; a rejected poll keeps old orders and sets the error, then a success clears it; null `locationId` makes no request.

### Task 2: Expo screen, route and navigation

**Files:**

- Create: `apps/kds-web/src/components/ExpoCard.tsx`, `ExpoCard.module.css`, `ExpoCard.test.tsx`
- Create: `apps/kds-web/src/routes/Expo.tsx`, `Expo.module.css`, `Expo.test.tsx`
- Modify: `apps/kds-web/src/App.tsx` (add `<Route path="expo" element={<Expo />} />` inside the `Layout` route, next to `station/:stationId`)
- Modify: `apps/kds-web/src/routes/Station.tsx` and `apps/kds-web/src/routes/Dashboard.tsx` (a link to `/expo`, label `Expo`)

`ExpoCard` props: `{ order: ExpoOrder; now: number }`. It shows the table name (or `Narudžba #<orderNumber>` when `tableName` is null), the area name when present, the elapsed time since `oldestQueuedAt` as `mm:ss` (reuse `src/utils/format.ts` if it already has a formatter; otherwise add one there with its own test), and one chip per station: `stationName ?? stationCode ?? '—'` plus a Serbian status label (`queued` → `Čeka`, `preparing` → `U pripremi`, `partially_ready` → `Delimično spremno`, `ready` and `completed` → `Spremno`, `cancelled` → `Otkazano`). A ready chip uses the existing success colour, a waiting one the neutral colour. When `order.allReady` the card gets a clearly highlighted header text `SVE SPREMNO` and a data attribute `data-all-ready="true"`.

`Expo` page: reads `locationId` from `useSettingsStore`, uses `useExpoSync`, ticks `now` every second with `useInterval`, shows a top bar like `Station.tsx` (title `Expo`, connection state `Povezano` / `Bez veze`, fullscreen button via `useFullscreen`) and a grid of `ExpoCard`. Orders with `allReady` sort first, then oldest `oldestQueuedAt` first. States: no `locationId` → the same message as `Station.tsx`; loading → `Učitavanje…`; empty list → `Nema narudžbi u pripremi`; error → show the error text above the grid and keep the last orders.

Tests: `ExpoCard` renders chips and labels for each status, shows `SVE SPREMNO` only when `allReady`, falls back to the order number without a table; `Expo` renders cards from a mocked hook, sorts ready orders first, shows the empty state and the error banner while keeping orders.

Done means: `npx vitest run` and `npx tsc --noEmit` pass in `apps/kds-web`, and `npx eslint src` has no new errors.
