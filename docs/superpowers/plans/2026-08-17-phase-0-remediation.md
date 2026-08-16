# Phase 0 Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `pnpm -w typecheck` pass cleanly across all 20 workspace members, fix the one confirmed cross-app architecture violation, standardize typecheck script naming, and write the 10 missing Phase 0 ADRs.

**Architecture:** No new business logic. Every fix here is either (a) a missing/incorrect type, (b) dead/orphaned code being deleted, (c) a schema-vs-code naming mismatch, or (d) a genuinely missing wiring bug (e.g. a controller forgetting to pass `tenantId`). All fixes were interactively verified against the real `tsc --noEmit` output before being written into this plan — every diff below is confirmed to compile.

**Tech Stack:** TypeScript 5.5, pnpm workspaces, Turborepo, NestJS (cloud-api), Next.js (admin-web/central-admin-web), Expo/React Native (owner-mobile), Vitest.

**Spec:** `docs/superpowers/specs/2026-08-16-phase-0-remediation-design.md`

## Global Constraints

- No new business features, endpoints, or UI screens beyond what's needed to fix listed type errors (per Master Spec §33 and Phase 0 §100).
- Every task ends with `pnpm --filter <package> typecheck` (or direct `npx tsc --noEmit` in the package dir) passing with zero errors before committing.
- Commit after each task individually — do not batch multiple tasks into one commit.
- Never use `git push`, `git reset --hard`, or any destructive git command.
- Removing dead/orphaned code is allowed only when this plan explicitly confirms (via prior investigation) that the code is unreferenced anywhere else in the repo.

---

### Task 1: Fix `packages/api-client` typecheck errors

**Files:**
- Modify: `packages/api-client/tsconfig.json`
- Modify: `packages/api-client/src/types.ts`
- Modify: `packages/api-client/src/auth.ts`
- Modify: `packages/api-client/src/client.ts`
- Modify: `packages/api-client/src/config.ts`

**Interfaces:** No changes to public exports' names/shapes — only fixing types so existing signatures compile.

- [ ] **Step 1: Add DOM lib to tsconfig**

In `packages/api-client/tsconfig.json`, add a `lib` override so `RequestCredentials`, `Headers`, `Response`, etc. resolve (this package is consumed by both browser apps and `cloud-worker`, and Node's `@types/node` fetch types don't export `RequestCredentials`):

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": "./src",
    "outDir": "./dist",
    "lib": ["ES2022", "DOM"]
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist", "**/*.test.ts", "**/*.spec.ts"]
}
```

- [ ] **Step 2: Remove the dead `@pos/contracts` re-export in types.ts**

In `packages/api-client/src/types.ts`, the file imports `AuthTokens as ContractsAuthTokens` from `@pos/contracts` and re-exports it as `ContractsAuthTokens` — but `@pos/contracts` has no `AuthTokens` export, and nothing in the codebase imports `ContractsAuthTokens`. The file already defines its own canonical `AuthTokens` interface below. Delete the dead import block:

Remove these lines from the top of the file:
```ts
import type {
  AuthTokens as ContractsAuthTokens,
} from '@pos/contracts';

export type { ContractsAuthTokens };
```

Keep the rest of the file (the `Paginated`, `ApiResponse`, `AuthTokens`, `AuthTokensNullable`, `CurrentUser`, etc. interfaces) unchanged.

- [ ] **Step 3: Fix `TokenStorage`/`AuthManager` sync-vs-async mismatch in auth.ts**

In `packages/api-client/src/auth.ts`, `AuthManager.getTokens()`, `setTokens()`, and `clearTokens()` declare synchronous return types (`AuthTokensNullable`, `void`, `void`) but delegate to `this.storage.get()/set()/clear()`, whose `TokenStorage` interface allows `Promise<...>` returns. Both concrete implementations (`MemoryTokenStorage`, `LocalStorageTokenStorage`) are actually synchronous, so narrow the interface to match reality instead of loosening the callers:

Change:
```ts
export interface TokenStorage {
  get(): AuthTokensNullable | Promise<AuthTokensNullable>;
  set(tokens: AuthTokensNullable): void | Promise<void>;
  clear(): void | Promise<void>;
}
```
to:
```ts
export interface TokenStorage {
  get(): AuthTokensNullable;
  set(tokens: AuthTokensNullable): void;
  clear(): void;
}
```

- [ ] **Step 4: Add missing `AuthTokens` import in config.ts**

In `packages/api-client/src/config.ts`, `AuthTokens` and `RequestCredentials` are used but only `AuthTokensNullable` is imported. Change the import line:
```ts
import type { AuthTokensNullable } from './types';
```
to:
```ts
import type { AuthTokens, AuthTokensNullable } from './types';
```
(`RequestCredentials` will now resolve via the DOM lib added in Step 1.)

- [ ] **Step 5: Fix duplicate export in client.ts**

In `packages/api-client/src/client.ts`, `RequestInterceptor` and `ResponseInterceptor` are declared with `export type` at the top of the file (lines ~41, ~46) AND re-exported again at the bottom:
```ts
export type { RequestInterceptor, ResponseInterceptor, ApiClientConfig };
```
Change the bottom re-export line to only re-export `ApiClientConfig` (which is imported, not locally declared, so it has no conflict):
```ts
export type { ApiClientConfig };
```

- [ ] **Step 6: Verify**

Run: `cd packages/api-client && npx tsc --noEmit`
Expected: no output, exit code 0.

- [ ] **Step 7: Commit**

```bash
git add packages/api-client
git commit -m "fix(api-client): resolve typecheck errors (DOM lib, dead import, TokenStorage sync types, duplicate export)"
```

---

### Task 2: Fix `packages/testing` typecheck errors

**Files:**
- Modify: `packages/testing/src/matchers/index.ts`
- Modify: `packages/testing/src/vitest/coverage.ts`
- Modify: `packages/testing/src/generators/primitives.ts`

- [ ] **Step 1: Remove the dangling `../api/matchers` import**

`packages/testing/src/matchers/index.ts` imports `apiMatchers` from `../api/matchers`, a file that does not exist anywhere in the package (confirmed via `find src -type f`). It is also not declared in `packages/testing/src/matchers.d.ts`'s ambient `Assertion`/`AsymmetricMatchersContaining` interfaces, meaning it was never wired into the actual Vitest matcher typings. Remove the import and its usage:

Change:
```ts
import { expect } from 'vitest';
import { moneyMatchers } from './money';
import { dateMatchers } from './dates';
import { uuidMatchers } from './uuid';
import { apiMatchers } from '../api/matchers';

/**
 * All custom matchers aggregated for registration.
 */
export const allMatchers = {
  ...moneyMatchers,
  ...dateMatchers,
  ...uuidMatchers,
  ...apiMatchers,
};
```
to:
```ts
import { expect } from 'vitest';
import { moneyMatchers } from './money';
import { dateMatchers } from './dates';
import { uuidMatchers } from './uuid';

/**
 * All custom matchers aggregated for registration.
 */
export const allMatchers = {
  ...moneyMatchers,
  ...dateMatchers,
  ...uuidMatchers,
};
```

Also update the doc comment on `registerMatchers()` a few lines below — it currently says "money, date, uuid, API envelope" in its responsibilities list; remove "API envelope" since that matcher group never existed.

- [ ] **Step 2: Fix the `Config` type import in coverage.ts**

`packages/testing/src/vitest/coverage.ts` imports `type { Config } from 'vitest'`, which vitest 1.6 does not export. The correct exported type for the `coverage` option shape is `CoverageOptions`. Change:
```ts
import type { Config } from 'vitest';
```
to:
```ts
import type { CoverageOptions } from 'vitest';
```
and change:
```ts
export const coverageConfig: Config['coverage'] = {
```
to:
```ts
export const coverageConfig: CoverageOptions = {
```

- [ ] **Step 3: Fix `genString` passing a string where an array is expected**

In `packages/testing/src/generators/primitives.ts`, `genString` calls `pickOne(chars)` where `chars` is a `string` but `pickOne<T>(arr: readonly T[]): T` expects an array. Change:
```ts
export function genString(len = 10): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length: len }, () => pickOne(chars)).join('');
}
```
to:
```ts
export function genString(len = 10): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('');
  return Array.from({ length: len }, () => pickOne(chars)).join('');
}
```

- [ ] **Step 4: Verify**

Run: `cd packages/testing && npx tsc --noEmit`
Expected: no output, exit code 0.

- [ ] **Step 5: Commit**

```bash
git add packages/testing
git commit -m "fix(testing): remove dead api-matchers import, fix vitest Config type, fix genString array bug"
```

---

### Task 3: Fix `packages/ui-web` typecheck errors

**Files:**
- Modify: `packages/ui-web/src/components/base/Badge.tsx`
- Modify: `packages/ui-web/src/components/base/LoadingSpinner.tsx`
- Modify: `packages/ui-web/src/components/base/Pagination.tsx`
- Modify: `packages/ui-web/src/components/base/Select.tsx`
- Modify: `packages/ui-web/src/components/base/Toast.tsx`
- Modify: `packages/ui-web/src/components/pos/CartItem.tsx`
- Modify: `packages/ui-web/src/components/pos/Numpad.tsx`
- Modify: `packages/ui-web/src/components/pos/OrderTicket.tsx`
- Modify: `packages/ui-web/src/components/pos/ProductButton.tsx`

The project uses `"jsx": "react-jsx"` (confirmed in `packages/ui-web/tsconfig.json`), so a default `React` import is only needed where `React.something` is actually referenced (e.g. `React.ReactNode`), not just for JSX syntax.

- [ ] **Step 1: Badge.tsx — remove unused `Size` import**

Change:
```ts
import type { ColorVariant, Size } from '../../types';
```
to:
```ts
import type { ColorVariant } from '../../types';
```
(`React` import stays — `BadgeProps.children: React.ReactNode` uses it.)

- [ ] **Step 2: LoadingSpinner.tsx — remove unused `React` import**

Remove the line `import React from 'react';` entirely (confirmed no `React.` usage anywhere in this file; `Size` import on the next line is used and stays).

- [ ] **Step 3: Pagination.tsx — remove unused `index` parameter**

Find `{pages.map((page, index) => {` and change to `{pages.map((page) => {` (confirmed `index` is never referenced in the map body — only `page` and `key={page}` are used).

- [ ] **Step 4: Select.tsx — remove unused default `React` import**

Change:
```ts
import React, { useRef, useState, useEffect } from 'react';
```
to:
```ts
import { useRef, useState, useEffect } from 'react';
```
(confirmed no `React.` usage in this file).

- [ ] **Step 5: Toast.tsx — rename `'error'` variant key to `'danger'`**

`ColorVariant` (in `packages/ui-web/src/types/index.ts`) uses `'danger'`, not `'error'`. `Toast.tsx`'s `ToastVariant = ColorVariant`, but the file uses `'error'` as an object key/value in three places. Fix all three to use `'danger'`:

In `variantStyles`, change the `error:` key to `danger:`:
```ts
const variantStyles: Record<ToastVariant, string> = {
  success: 'border-l-[var(--color-success)]',
  danger: 'border-l-[var(--color-danger)]',
  warning: 'border-l-[var(--color-warning)]',
  ...
```

In `variantIcon`, change the `error:` key to `danger:` (keep the SVG value unchanged):
```ts
const variantIcon: Record<ToastVariant, React.ReactNode> = {
  success: (...),
  danger: (
    <svg className="h-5 w-5 text-[var(--color-danger)]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
    </svg>
  ),
  ...
```

In the `ToastContextValue` implementation, the public method stays named `error` (it's the public API), but its internal `variant:` value changes:
```ts
const value: ToastContextValue = {
  toast: (message, options) => pushToast(message, { ...options, variant: options?.variant || 'info' }),
  success: (message, options) => pushToast(message, { ...options, variant: 'success' }),
  error: (message, options) => pushToast(message, { ...options, variant: 'danger' }),
  warning: (message, options) => pushToast(message, { ...options, variant: 'warning' }),
  info: (message, options) => pushToast(message, { ...options, variant: 'info' }),
};
```

- [ ] **Step 6: CartItem.tsx — fix `item.unit` and remove unused imports**

`OrderItem` (in `packages/ui-web/src/types/index.ts`) has no `unit` field — the field lives on the nested `Product` (`OrderItem.product.unit`). Also `React`, `Product`, and `Badge` are imported but unused.

Change:
```ts
import React from 'react';
import { classNames } from '../../utils/classNames';
import { formatCurrency } from '../../utils/formatters';
import type { OrderItem, Product } from '../../types';
import { Badge } from '../base/Badge';
```
to:
```ts
import { classNames } from '../../utils/classNames';
import { formatCurrency } from '../../utils/formatters';
import type { OrderItem } from '../../types';
```

Change:
```ts
            {item.unit !== undefined ? `/${item.unit}` : ''}
```
to:
```ts
            {item.product.unit !== undefined ? `/${item.product.unit}` : ''}
```

- [ ] **Step 7: Numpad.tsx — remove unused `isLast` variable**

Find `const isLast = idx === rows.flat().length - 1;` inside the `.map()` callback and delete that line entirely (confirmed `isLast` is never referenced anywhere else in the function).

- [ ] **Step 8: OrderTicket.tsx — remove unused `React` import**

Remove the line `import React from 'react';` (confirmed no `React.` usage; `Badge` import on a later line is used and stays).

- [ ] **Step 9: ProductButton.tsx — remove unused `React` import**

Remove the line `import React from 'react';` (confirmed no `React.` usage in this file).

- [ ] **Step 10: Verify**

Run: `cd packages/ui-web && npx tsc --noEmit`
Expected: no output, exit code 0.

- [ ] **Step 11: Commit**

```bash
git add packages/ui-web
git commit -m "fix(ui-web): remove unused imports, fix ColorVariant danger/error mismatch, fix OrderItem.unit access"
```

---

### Task 4: Fix `apps/cloud-worker` typecheck error

**Files:**
- Modify: `apps/cloud-worker/src/health/index.ts`

- [ ] **Step 1: Fix `worker.queueName` → `worker.name`**

BullMQ's `Worker` class (v5.81.3, confirmed via `node_modules/bullmq/dist/esm/classes/worker.d.ts`) extends `QueueBase`, which exposes the queue name as `readonly name: string` — there is no `queueName` property. In `getWorkerHealth`, change:
```ts
    queue_name: worker.queueName,
```
to:
```ts
    queue_name: worker.name,
```

- [ ] **Step 2: Verify**

Run: `cd apps/cloud-worker && npx tsc --noEmit`
Expected: no output, exit code 0.

- [ ] **Step 3: Commit**

```bash
git add apps/cloud-worker
git commit -m "fix(cloud-worker): use BullMQ Worker.name instead of nonexistent queueName"
```

---

### Task 5: Fix `apps/owner-mobile` typecheck errors

**Files:**
- Modify: `apps/owner-mobile/tsconfig.json`
- Modify: `apps/owner-mobile/src/components/DeepLinkHandler.tsx`
- Modify: `apps/owner-mobile/src/hooks/usePushNotifications.ts`

- [ ] **Step 1: Add DOM lib to tsconfig**

`window`/`localStorage` are referenced (always behind `typeof window !== 'undefined'` runtime guards, for Expo's web target) but the tsconfig's `lib` is `["ESNext"]` only. Change in `apps/owner-mobile/tsconfig.json`:
```json
    "lib": ["ESNext"],
```
to:
```json
    "lib": ["ESNext", "DOM"],
```

- [ ] **Step 2: Fix `DeepLinkHandler.tsx`'s navigation ref generic**

`useNavigationContainerRef<NavigationProp<any>>()` produces a ref whose `.navigate()` overloads don't accept the `navigate('Main', { screen: 'X' })` nested-navigator call pattern used in this file. Relax the generic to `any`:

Change:
```ts
import { useNavigationContainerRef, NavigationProp } from '@react-navigation/native';
```
to:
```ts
import { useNavigationContainerRef } from '@react-navigation/native';
```

Change:
```ts
  const navigationRef = useNavigationContainerRef<NavigationProp<any>>();
```
to:
```ts
  const navigationRef = useNavigationContainerRef<any>();
```

- [ ] **Step 3: Fix `usePushNotifications.ts`'s `.granted` access**

`expo-notifications@57.0.10`'s `NotificationPermissionsStatus` type extends `PermissionResponse` imported from the `expo` package — but the installed `expo` version is `~51.0.0`, which does not export `PermissionResponse` at all (confirmed: `expo`'s `Expo.d.ts` entry point has no such export). This is a version mismatch between `expo` and the `expo-*` peer packages (flagged as a separate, larger issue — see note at the end of this task; not fixed here). The file already works around this at one call site with `(x as any).granted`; apply the same pattern at the two call sites that currently destructure `{ granted }` directly and fail to compile.

Change (first occurrence, inside `registerForPushNotifications`):
```ts
      if (!((existingStatus as any).granted)) {
        const { granted } = await Notifications.requestPermissionsAsync();
        setPermissionStatus(granted ? 'granted' : 'denied');
```
to:
```ts
      if (!((existingStatus as any).granted)) {
        const requested = await Notifications.requestPermissionsAsync();
        const granted = (requested as any).granted;
        setPermissionStatus(granted ? 'granted' : 'denied');
```

Change (second occurrence, inside `requestPermission`):
```ts
    try {
      const { granted } = await Notifications.requestPermissionsAsync();
      const status = granted ? 'granted' : 'denied';
```
to:
```ts
    try {
      const requested = await Notifications.requestPermissionsAsync();
      const granted = (requested as any).granted;
      const status = granted ? 'granted' : 'denied';
```

- [ ] **Step 4: Verify**

Run: `cd apps/owner-mobile && npx tsc --noEmit`
Expected: no output, exit code 0.

- [ ] **Step 5: Commit**

```bash
git add apps/owner-mobile
git commit -m "fix(owner-mobile): add DOM lib, fix navigation ref generic, cast around expo/expo-notifications version mismatch"
```

**Flagged for later (do not fix now):** `apps/owner-mobile/package.json` pins `expo: ~51.0.0` but `expo-constants`, `expo-linking`, `expo-notifications`, `expo-secure-store` are all pinned to `^57.x`, which corresponds to a much newer Expo SDK generation. This is a real dependency version mismatch that should be resolved by aligning all `expo-*` packages to the SDK 51-compatible line (or upgrading `expo` itself), verified with an actual Expo build — bigger than a typecheck fix and needs its own investigation/testing pass.

---

### Task 6: Fix `apps/admin-web` typecheck errors and cross-app boundary violation

**Files:**
- Delete: `apps/admin-web/src/types.ts`
- Delete: `apps/admin-web/src/hooks/useApi.ts`
- Delete: `apps/admin-web/src/hooks/index.ts`
- Delete: `apps/admin-web/src/stores/modules.ts`
- Modify: `apps/admin-web/hooks/useApi.ts`
- Modify: `apps/admin-web/hooks/index.ts`
- Modify: `apps/admin-web/app/(dashboard)/units-of-measure/page.tsx`

**Context:** `apps/admin-web/tsconfig.json` maps `"@/*": ["./*"]` (admin-web root), so `@/types` resolves to the **directory** `apps/admin-web/types/index.ts` (via standard directory-index resolution), and `@/hooks` resolves to `apps/admin-web/hooks/index.ts`. The entire `apps/admin-web/src/` directory (`src/types.ts`, `src/hooks/useApi.ts`, `src/hooks/index.ts`, `src/stores/modules.ts`) is a duplicate/orphaned scaffold that nothing imports — confirmed via `grep -rln "src/types\|src/hooks\|src/stores" app components lib api hooks` returning zero matches, and `src/types.ts` is the only place in the entire codebase that references `@/cloud-api/src/modules/inventory/dto` (a path that doesn't even exist — `cloud-api`'s real file is `inventory.dto.ts`, not a `dto/` directory). The real, correctly-used types already live in `apps/admin-web/types/index.ts` and `apps/admin-web/hooks/useApi.ts` at the app root.

- [ ] **Step 1: Delete the dead `src/` directory**

```bash
rm -rf apps/admin-web/src
```

This removes the cross-app boundary violation (the `@/cloud-api/src/...` import) entirely, along with the other 3 dead duplicate files, without touching any file that's actually used.

- [ ] **Step 2: Add the missing `useDeleteUnitOfMeasure` hook**

`apps/admin-web/app/(dashboard)/units-of-measure/page.tsx` imports and calls `useDeleteUnitOfMeasure` from `@/hooks`, but it was never implemented (confirmed: no `useDeleteUnitOfMeasure` anywhere in `hooks/useApi.ts`). Add it to `apps/admin-web/hooks/useApi.ts` immediately after the existing `useUpdateUnitOfMeasure` function (find that function — it ends with the closing `}` right before the `// Warehouses` section comment):

```ts
export function useDeleteUnitOfMeasure() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tenantId }: { id: string; tenantId?: string }) => {
      const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
      return apiClient.delete<void>(`/inventory/units-of-measure/${id}${qs}`);
    },
    onSuccess: () => invalidateInventory(queryClient),
  });
}
```

Then in `apps/admin-web/hooks/index.ts`, add `useDeleteUnitOfMeasure` to the re-export list, right after `useUpdateUnitOfMeasure,`:
```ts
  useCreateUnitOfMeasure,
  useUpdateUnitOfMeasure,
  useDeleteUnitOfMeasure,
```

- [ ] **Step 3: Fix the `UpdateUnitOfMeasureDto`/`CreateUnitOfMeasureDto` field mismatches in the page**

`apps/admin-web/app/(dashboard)/units-of-measure/page.tsx`'s `onSubmit` handler builds an update payload with `code`, `type`, and `baseUnitId` fields, but `UpdateUnitOfMeasureDto` (in `apps/admin-web/types/index.ts`) only allows `name?`, `abbreviation?`, `conversionFactorToBase?`, `isBaseUnit?`, `isActive?` — those three fields are not updatable by design (code is immutable identity; the DTO doesn't support changing type/baseUnitId post-creation). Separately, `type` is a raw form string but `CreateUnitOfMeasureDto.type` expects a literal union.

Add an import at the top of the file:
```ts
import type { CreateUnitOfMeasureDto, UnitOfMeasure } from '@/types';
```
(replacing the existing `import type { UnitOfMeasure } from '@/types';` line).

Then change the submit handler body:
```ts
      if (editing) {
        await updateUnit.mutateAsync({
          id: editing.id,
          tenantId,
          data: { code, name, abbreviation, type, baseUnitId, conversionFactorToBase: conversionFactor },
        });
      } else {
        await createUnit.mutateAsync({
          tenantId,
          code,
          name,
          abbreviation,
          type,
          baseUnitId,
          conversionFactorToBase: conversionFactor,
        });
      }
```
to:
```ts
      if (editing) {
        await updateUnit.mutateAsync({
          id: editing.id,
          tenantId,
          data: { name, abbreviation, conversionFactorToBase: conversionFactor },
        });
      } else {
        await createUnit.mutateAsync({
          tenantId,
          code,
          name,
          abbreviation,
          type: (type || undefined) as CreateUnitOfMeasureDto['type'],
          baseUnitId,
          conversionFactorToBase: conversionFactor,
        });
      }
```

- [ ] **Step 4: Verify**

Run: `cd apps/admin-web && npx tsc --noEmit`
Expected: no output, exit code 0.

- [ ] **Step 5: Commit**

```bash
git add apps/admin-web
git commit -m "fix(admin-web): delete dead orphaned src/ directory (cross-app boundary violation), add missing delete hook, fix DTO field mismatches"
```

---

### Task 7: Fix `apps/cloud-api` typecheck errors

**Files:**
- Delete: `apps/cloud-api/src/modules/purchase-order/` (entire directory — 2 files)
- Rename: `apps/cloud-api/src/modules/inventory/purchase-order.service.ts` → `apps/cloud-api/src/modules/inventory/_disabled.purchase-order.service.ts.txt`
- Modify: `apps/cloud-api/src/modules/inventory/stock-count.service.ts`
- Modify: `apps/cloud-api/src/modules/inventory/inventory.controller.ts`
- Modify: `apps/cloud-api/src/modules/inventory/inventory.service.ts`

**Context — read before starting:** This package's real schema (`apps/cloud-api/src/database/schema/index.ts`) defines tables `purchaseOrderLines`, `inventoryLevels`, `stockReceiptLines`, `purchaseOrders`, `stockReceipts`, `stockCounts`, `productIngredients` with specific real column names. Several files in `src/modules/inventory/` and `src/modules/purchase-order/` were written against a different, imagined schema shape and never reconciled. Two categories of file exist here:

1. **Live, wired-in code** (`inventory.controller.ts`, `inventory.service.ts`, `stock-count.service.ts` — all registered via `InventoryModule` in `app.module.ts`): these get real, targeted fixes below.
2. **Orphaned, unwired code**: `src/modules/purchase-order/purchase-order.service.ts` (37 lines, every method body is an empty stub with invalid `{ ... }` placeholder syntax — confirmed referenced by nothing except its own spec test) and `src/modules/inventory/purchase-order.service.ts` (527 lines, a *substantive* but schema-mismatched implementation — confirmed referenced by nothing, not provided in any `.module.ts`, not `InventoryModule`'s providers). Neither is reachable from the running app. The first is deleted outright (100% dead stub). The second contains real effort worth preserving for a future Phase 4 implementer, so it is renamed with a `_disabled.` prefix and `.txt` extension (excluded from TS compilation by extension alone, no tsconfig changes needed) rather than deleted or half-fixed — a full fix requires rewriting ~15 field references against the real schema and is out of scope for a typecheck-only remediation.

- [ ] **Step 1: Delete the fully-dead stub module**

```bash
rm -rf apps/cloud-api/src/modules/purchase-order
```

(This directory contains only `purchase-order.service.ts` — all-stub, invalid syntax — and `purchase-order.service.spec.ts`, which tests those stubs. Confirmed via `grep -rln "modules/purchase-order/purchase-order.service"` that nothing outside this directory references it.)

- [ ] **Step 2: Quarantine the orphaned-but-substantive purchase-order service**

```bash
mv "apps/cloud-api/src/modules/inventory/purchase-order.service.ts" "apps/cloud-api/src/modules/inventory/_disabled.purchase-order.service.ts.txt"
```

Add a one-line note at the very top of that renamed file (open it and insert before the first line):
```ts
// DISABLED: not wired into any NestJS module, and written against an earlier
// version of the schema (uses purchaseOrderItems/inventoryStockLevels/
// stockReceiptItems instead of the real purchaseOrderLines/inventoryLevels/
// stockReceiptLines tables, plus several other column-name mismatches).
// Rename back to .ts and reconcile against database/schema/index.ts when
// Purchase Order functionality is implemented (Phase 4).
```

If a corresponding spec file `apps/cloud-api/src/modules/inventory/purchase-order.service.spec.ts` exists, rename it the same way:
```bash
mv "apps/cloud-api/src/modules/inventory/purchase-order.service.spec.ts" "apps/cloud-api/src/modules/inventory/_disabled.purchase-order.service.spec.ts.txt" 2>/dev/null || true
```

- [ ] **Step 3: Fix `stock-count.service.ts`'s invalid placeholder syntax**

Change:
```ts
  async createStockCount(data: { tenantId: string; ... }) {
```
to:
```ts
  async createStockCount(data: { tenantId: string; warehouseId?: string; locationId?: string; note?: string }) {
```

Change:
```ts
  async setStockCountLine(id: string, lineId: string, lineData: { ... }) {
```
to:
```ts
  async setStockCountLine(id: string, lineId: string, lineData: { inventoryProductId?: string; countedQuantity?: number; unitCostMinor?: number }) {
```

- [ ] **Step 4: Remove nonexistent auth guards from `inventory.controller.ts`**

**Explicitly authorized by the project owner.** `inventory.controller.ts` is the only controller in the codebase that references `JwtAuthGuard`, `RolesGuard`, `TenantGuard` (from `../auth/jwt-auth.guard`, `../auth/roles.guard`, `../auth/tenant.guard` — none of these files exist anywhere in the repo) and a `Roles` decorator (from `../auth/roles.decorator` — also nonexistent). Every other controller (`catalog.controller.ts`, `orders.controller.ts`, `payments.controller.ts`) has no per-route guards at all and relies solely on the global `TenancyGuard` already registered via `APP_GUARD` in `app.module.ts`. This brings `inventory.controller.ts` in line with that established, working pattern. (Fine-grained per-route RBAC is a legitimate future need — track it as a separate Phase 1/2 auth-infrastructure item, not fixed here.)

In the top import block, change:
```ts
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { InventoryService } from './inventory.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { TenantGuard } from '../auth/tenant.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
```
to:
```ts
import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { InventoryService } from './inventory.service';
```

(`Put` is added because the file uses `@Put('products/:id/ingredients')` later without ever importing the `Put` decorator — a separate pre-existing bug fixed here at the same time.)

Then, throughout the rest of the file:
- Remove the class-level `@UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)` (appears once, right above `export class InventoryController {`).
- Remove every route-level `@UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)` line (appears ~45 times, one above nearly every route method).
- Remove every `@Roles('...')` / `@Roles('...', '...')` line (appears ~29 times).

Do this as a mechanical find-and-delete of exactly those decorator lines — do not change anything else about the routes, parameters, or bodies in this step.

- [ ] **Step 5: Fix the three routes missing `tenantId`**

**`listUnitsOfMeasure`** — the service method requires `tenantId` as its first parameter (`async listUnitsOfMeasure(tenantId: string, activeOnly?: boolean)`), but the controller never extracts or passes it. Change:
```ts
  @Get('units-of-measure')
  @ApiQuery({ name: 'activeOnly', required: false, type: Boolean })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOperation({ summary: 'List units of measure' })
  @ApiResponse({ status: 200, description: 'List of units of measure' })
  listUnitsOfMeasure(
    @Query('activeOnly') activeOnly?: boolean,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.inventoryService.listUnitsOfMeasure(activeOnly ? activeOnly : undefined);
  }
```
to:
```ts
  @Get('units-of-measure')
  @ApiQuery({ name: 'tenantId', required: true })
  @ApiQuery({ name: 'activeOnly', required: false, type: Boolean })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOperation({ summary: 'List units of measure' })
  @ApiResponse({ status: 200, description: 'List of units of measure' })
  listUnitsOfMeasure(
    @Query('tenantId') tenantId: string,
    @Query('activeOnly') activeOnly?: boolean,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.inventoryService.listUnitsOfMeasure(tenantId, activeOnly ? activeOnly : undefined);
  }
```

**`listInventoryProducts`** — same issue; the service signature is `async listInventoryProducts(tenantId: string, params?: { category?: string; activeOnly?: boolean; page?: number; limit?: number })`. Change:
```ts
  @Get('products')
  @ApiQuery({ name: 'category', required: false, type: String })
  @ApiQuery({ name: 'activeOnly', required: false, type: Boolean })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOperation({ summary: 'List inventory products' })
  @ApiResponse({ status: 200, description: 'List of inventory products' })
  listInventoryProducts(
    @Query('category') category?: string,
    @Query('activeOnly') activeOnly?: boolean,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.inventoryService.listInventoryProducts(activeOnly ? activeOnly : undefined);
  }
```
to:
```ts
  @Get('products')
  @ApiQuery({ name: 'tenantId', required: true })
  @ApiQuery({ name: 'category', required: false, type: String })
  @ApiQuery({ name: 'activeOnly', required: false, type: Boolean })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOperation({ summary: 'List inventory products' })
  @ApiResponse({ status: 200, description: 'List of inventory products' })
  listInventoryProducts(
    @Query('tenantId') tenantId: string,
    @Query('category') category?: string,
    @Query('activeOnly') activeOnly?: boolean,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.inventoryService.listInventoryProducts(tenantId, { category, activeOnly, page, limit });
  }
```

**`getReorderReport`** — service signature is `async getReorderReport(tenantId: string, warehouseId?: string)`. Change:
```ts
  @Get('reorder-report')
  @ApiQuery({ name: 'warehouseId', required: false, type: String })
  @ApiOperation({ summary: 'Get reorder report' })
  @ApiResponse({ status: 200, description: 'Reorder report retrieved successfully' })
  getReorderReport(@Query('warehouseId') warehouseId?: string) {
    return this.inventoryService.getReorderReport(warehouseId);
  }
```
to:
```ts
  @Get('reorder-report')
  @ApiQuery({ name: 'tenantId', required: true })
  @ApiQuery({ name: 'warehouseId', required: false, type: String })
  @ApiOperation({ summary: 'Get reorder report' })
  @ApiResponse({ status: 200, description: 'Reorder report retrieved successfully' })
  getReorderReport(@Query('tenantId') tenantId: string, @Query('warehouseId') warehouseId?: string) {
    return this.inventoryService.getReorderReport(tenantId, warehouseId);
  }
```

**`setStockCountLine`** — service signature is `async setStockCountLine(stockCountId: string, lineId: string, tenantId: string, data: {...})` (4 args), but the controller only passes `(stockCountId, data)` (2 args) and the route has no `:lineId` path segment. Since the line ID is server-generated (not client-supplied), generate it in the controller with `crypto.randomUUID()` (Node global, no import needed — same pattern already used in `purchase-order.service.ts`) and extract `tenantId` from the query string, matching the pattern used by the neighboring `completeStockCount`/`postStockCount` methods in this same file. Change:
```ts
  @Patch('stock-counts/:id/set-line')
  @ApiOperation({ summary: 'Set a stock count line' })
  @ApiResponse({ status: 200, description: 'Stock count line set successfully' })
  setStockCountLine(
    @Param('id') stockCountId: string,
    @Body() data: {
      inventoryProductId: string;
      countedQuantity: number;
      unitCostMinor?: number;
    },
  ) {
    return this.inventoryService.setStockCountLine(stockCountId, data);
  }
```
to:
```ts
  @Patch('stock-counts/:id/set-line')
  @ApiQuery({ name: 'tenantId', required: true })
  @ApiOperation({ summary: 'Set a stock count line' })
  @ApiResponse({ status: 200, description: 'Stock count line set successfully' })
  setStockCountLine(
    @Param('id') stockCountId: string,
    @Query('tenantId') tenantId: string,
    @Body() data: {
      inventoryProductId: string;
      countedQuantity: number;
      unitCostMinor?: number;
    },
  ) {
    return this.inventoryService.setStockCountLine(stockCountId, crypto.randomUUID(), tenantId, data);
  }
```

- [ ] **Step 6: Fix `inventory.service.ts` schema/type mismatches**

All of these are in `apps/cloud-api/src/modules/inventory/inventory.service.ts`. Apply each by finding the exact existing line and replacing it:

1. Enum-typed `eq()` comparison against a plain `string` param (movements): change
   `params?.type ? eq(schema.inventoryMovements.type, params.type) : undefined`
   to
   `params?.type ? eq(schema.inventoryMovements.type, params.type as any) : undefined`

2. Wrong column name (movements ordering): change
   `.orderBy(desc(schema.inventoryMovements.movementDate));`
   to
   `.orderBy(desc(schema.inventoryMovements.occurredAt));`

3. Wrong column name in an insert values object (product ingredients) — the real `productIngredients` table has no `ingredientId` column, only `inventoryProductId`. Change:
   ```ts
           ingredientId: ingredient.ingredientId,
           quantity: ingredient.quantity,
   ```
   to:
   ```ts
           inventoryProductId: ingredient.ingredientId,
           quantity: ingredient.quantity,
   ```
   (keep the local variable name `ingredient.ingredientId` as-is — that's the input DTO field name, unrelated to the schema column name being fixed here)

4. Wrong column reference in `.onConflictTarget(...)`: change
   `.onConflictTarget([schema.productIngredients.productId, schema.productIngredients.ingredientId]);`
   to
   `.onConflictTarget([schema.productIngredients.productId, schema.productIngredients.inventoryProductId]);`

5. Enum-typed `eq()` comparison against a plain `string` param (purchase orders): change
   `params?.status ? eq(schema.purchaseOrders.status, params.status) : undefined,`
   to
   `params?.status ? eq(schema.purchaseOrders.status, params.status as any) : undefined,`

6. Implicit-any callback parameter: change
   `.set((line) => ({`
   to
   `.set((line: any) => ({`

7. Enum-typed `eq()` comparison against a plain `string` param (stock receipts): change
   `params?.status ? eq(schema.stockReceipts.status, params.status) : undefined`
   to
   `params?.status ? eq(schema.stockReceipts.status, params.status as any) : undefined`

8. Wrong column name (stock receipts ordering): change
   `.orderBy(desc(schema.stockReceipts.receiptDate));`
   to
   `.orderBy(desc(schema.stockReceipts.receivedAt));`

9. Enum-typed `eq()` comparison against a plain `string` param (stock counts): change
   `params?.status ? eq(schema.stockCounts.status, params.status) : undefined`
   to
   `params?.status ? eq(schema.stockCounts.status, params.status as any) : undefined`

10. Wrong column name (stock counts ordering) — TypeScript itself suggests the fix: change
    `.orderBy(desc(schema.stockCounts.countDate));`
    to
    `.orderBy(desc(schema.stockCounts.countedAt));`

11. Invalid enum value used as a status precondition — `stockCountStatusEnum` only allows `'draft' | 'in_progress' | 'completed' | 'posted' | 'cancelled'`; `'open'` was never a valid value. Since this check gates `completeStockCount`, the correct precondition status is `'in_progress'` (the state before completion). Change:
    `eq(schema.stockCounts.status, 'open')`
    to
    `eq(schema.stockCounts.status, 'in_progress')`

12. Implicit-any callback parameter (reorder report filter): change
    `return results.filter((item) => item.needsReorder);`
    to
    `return results.filter((item: any) => item.needsReorder);`

- [ ] **Step 7: Verify**

Run: `cd apps/cloud-api && rm -f dist/tsconfig.build.tsbuildinfo dist/tsconfig.tsbuildinfo && npx tsc --noEmit`
(Clearing the incremental build cache first is required — a stale `.tsbuildinfo` can mask real errors in files it considers "already checked.")
Expected: no output, exit code 0.

- [ ] **Step 8: Commit**

```bash
git add apps/cloud-api
git commit -m "fix(cloud-api): delete dead purchase-order stub, quarantine unwired schema-mismatched service, fix inventory controller/service typecheck errors"
```

---

### Task 8: Standardize `typecheck` script naming across the workspace

**Files:**
- Modify: `apps/admin-web/package.json`
- Modify: `apps/central-admin-web/package.json`
- Modify: `apps/cloud-api/package.json`
- Modify: `apps/site-gateway/package.json`

**Context:** Turborepo's `typecheck` pipeline task (defined in `turbo.json`) only runs a package's `typecheck` npm script if one exists by that exact name. `admin-web` and `central-admin-web` currently name theirs `type-check` (with a hyphen), so Turborepo silently skips them — meaning `pnpm -w typecheck` was never actually covering these two apps. `cloud-api` and `site-gateway` have no typecheck script at all (build-only). After Tasks 6 and 7, both `admin-web` and `cloud-api` are known to compile cleanly directly via `tsc --noEmit`; `central-admin-web` and `site-gateway` already compile cleanly today (verified via direct `tsc --noEmit` runs in each directory during investigation).

- [ ] **Step 1: Rename `type-check` to `typecheck` in admin-web and central-admin-web**

In `apps/admin-web/package.json` and `apps/central-admin-web/package.json`, find:
```json
    "type-check": "tsc --noEmit",
```
and rename the key to:
```json
    "typecheck": "tsc --noEmit",
```
(Do this in both files — they have identical script blocks.)

- [ ] **Step 2: Add a `typecheck` script to `cloud-api`**

In `apps/cloud-api/package.json`, add a `typecheck` entry to the `scripts` object (alongside the existing `build`/`lint`/`test` scripts):
```json
    "typecheck": "tsc --noEmit",
```

- [ ] **Step 3: Add a `typecheck` script to `site-gateway`**

In `apps/site-gateway/package.json`, add a `typecheck` entry to the `scripts` object:
```json
    "typecheck": "tsc --noEmit",
```

- [ ] **Step 4: Verify all four packages are now covered**

Run: `pnpm turbo run typecheck --continue 2>&1 | grep -E "admin-web|central-admin-web|cloud-api|site-gateway"`
Expected: all four show `cache miss, executing` (or `cache hit, replaying logs` on a rerun) with no `error TS` lines for any of them.

- [ ] **Step 5: Commit**

```bash
git add apps/admin-web/package.json apps/central-admin-web/package.json apps/cloud-api/package.json apps/site-gateway/package.json
git commit -m "fix(workspace): standardize typecheck script naming so all 20 packages are covered by pnpm -w typecheck"
```

---

### Task 9: Write the 10 missing ADRs (ADR-0011 through ADR-0020)

**Files:**
- Create: `docs/adr/ADR-0011-tenant-isolation.md`
- Create: `docs/adr/ADR-0012-realtime-transport.md`
- Create: `docs/adr/ADR-0013-background-jobs.md`
- Create: `docs/adr/ADR-0014-deployment.md`
- Create: `docs/adr/ADR-0015-observability.md`
- Create: `docs/adr/ADR-0016-migration-policy.md`
- Create: `docs/adr/ADR-0017-versioning.md`
- Create: `docs/adr/ADR-0018-module-entitlement-boundary.md`
- Create: `docs/adr/ADR-0019-device-identity.md`
- Create: `docs/adr/ADR-0020-offline-architecture.md`

**Context:** Phase 0 §83 requires these 20 ADRs before Phase 1 can begin (§97 Definition of Ready). ADR-0001 through ADR-0010 already exist in `docs/adr/`. Read `docs/adr/ADR-0001-modular-monolith.md` first to match its exact section structure (Status / Context / Decision / Alternatives / Consequences / Migration/Reversal Plan / Date / Owners — per the Phase 0 doc §83 template) and tone. Each ADR's content must be grounded in decisions already made elsewhere in the codebase/docs (README.md tech stack, existing ADRs, `docs/architecture/*.md`, and the Master Spec / Phase 0-8 documents) — do not invent new architectural decisions; document what the codebase has already committed to, and mark anything genuinely undecided as `Status: PROPOSED` rather than `ACCEPTED`.

- [ ] **Step 1: Read the existing ADR template and 2-3 existing architecture docs for grounding**

Read `docs/adr/ADR-0001-modular-monolith.md`, `docs/adr/ADR-0009-outbox-inbox.md`, `docs/architecture/sync-protocol.md`, and `docs/architecture/entitlement-architecture.md` to establish exact section headers and the level of detail expected, and to source real content for ADR-0012 (realtime), ADR-0018 (module/entitlement boundary), and ADR-0020 (offline architecture) — those three overlap directly with what's already documented there.

- [ ] **Step 2: Write ADR-0011 (Tenant Isolation Strategy)**

Ground it in Phase 0 §35 (tenant isolation request flow: `Identity → Tenant Context → Location Scope → SubscriptionGuard → ModuleAccessResolver → RBAC → Business rule`) and §36 (PostgreSQL RLS spike — mark as `Status: PROPOSED` since Phase 0 explicitly frames RLS as a spike decision, not yet made). Cover: how `tenant_id` is enforced at the DB/query layer today (check `apps/cloud-api/src/common/guards/tenancy.guard.ts` for the actual current implementation), whether RLS is used, and the cross-tenant isolation test requirement from Master Spec §43.

- [ ] **Step 3: Write ADR-0012 (Realtime Transport)**

Ground it in `docs/architecture/sync-protocol.md` (if it covers realtime) and Phase 0 §28 (local realtime: `WebSocket ↔ Site Gateway`) and §29 (cloud realtime: WebSocket/SSE, client-safe contract, no raw domain events to clients). Document the decision to use WebSocket for POS/KDS↔Gateway and the reconnect/snapshot-recovery pattern.

- [ ] **Step 4: Write ADR-0013 (Background Jobs)**

Ground it in Phase 0 §23 (PostgreSQL outbox + worker + Redis/BullMQ for retryable work — confirmed already implemented: `apps/cloud-worker` exists and uses BullMQ per Task 4's investigation) and §49 (job metadata: `job_id, attempt, max_attempts, backoff, last_error, correlation_id`).

- [ ] **Step 5: Write ADR-0014 (Deployment)**

Ground it in Phase 0 §74 (provider-neutral cloud requirements: container runtime, managed PostgreSQL, Redis, object storage, TLS) and §75 (no Kubernetes for V1, never local Kubernetes for Gateway). Mark cloud provider selection as `Status: PROPOSED` (Phase 0 §74 explicitly says "Cloud provider zaključati ADR-om" as a future action, not yet decided).

- [ ] **Step 6: Write ADR-0015 (Observability)**

Ground it in Phase 0 §54 (OpenTelemetry, Prometheus-compatible metrics, Grafana, structured log backend) and §52 (structured JSON logging field list) and §53 (correlation ID propagation).

- [ ] **Step 7: Write ADR-0016 (Migration Policy)**

Ground it in Phase 0 §18 (EXPAND → MIGRATE → CONTRACT pattern, backup/restore/rollback requirements for critical migrations) and check `apps/cloud-api/package.json`'s `db:generate`/`db:migrate` scripts (drizzle-kit) to confirm the actual migration tool in use.

- [ ] **Step 8: Write ADR-0017 (Versioning)**

Ground it in Phase 0 §62 (SemVer, independent component versions: cloud-api, site-gateway, pos-web, kds-web, owner-mobile) and §63 (protocol_min/protocol_max for Gateway API/realtime protocol, separate from component SemVer).

- [ ] **Step 9: Write ADR-0018 (Module/Entitlement Boundary)**

Ground it in `docs/architecture/entitlement-architecture.md` (read first — this likely already covers most of the content) and Phase 1 §9 (module access decision algorithm) and §56 (`resolveModuleAccess` pseudo-logic). This ADR should document the `ModuleAccessResolver`/`SubscriptionGuard` separation already established in `docs/architecture/entitlement-architecture.md` and cross-reference it rather than duplicating it wholesale.

- [ ] **Step 10: Write ADR-0019 (Device Identity)**

Ground it in Phase 0 §32-34 (device identity fields, pairing flow: one-time code → validate → device identity issued → pairing code expires) and Phase 1 §34 (Device Registry fields: `device_id, tenant_id, location_id, device_type, station_id, name, platform, app_version, last_seen_at, status, capabilities, registered_at, revoked_at`).

- [ ] **Step 11: Write ADR-0020 (Offline Architecture)**

Ground it in `docs/architecture/local-cloud-ownership.md` (read first) and Phase 0 §9-10 (local-first vs cloud-first operation matrix) and §85 (the Synthetic Technical Vertical Slice: local write → durable SQLite commit → outbox → WAN offline → WAN reconnect → cloud → cloud inbox → PostgreSQL → ACK → realtime update).

- [ ] **Step 12: Verify all 20 ADRs exist and follow the same structure**

Run: `ls docs/adr/ADR-*.md | wc -l`
Expected: `20`.

Run: `for f in docs/adr/ADR-001{1..9}*.md docs/adr/ADR-0020*.md; do echo "=== $f ==="; grep -c "^## " "$f"; done`
Expected: each file shows a section count consistent with ADR-0001's structure (Status, Context, Decision, Alternatives, Consequences, Migration/Reversal Plan, Date, Owners — adjust exact count to match whatever ADR-0001 actually uses).

- [ ] **Step 13: Commit**

```bash
git add docs/adr
git commit -m "docs: write ADR-0011 through ADR-0020 (tenant isolation, realtime, background jobs, deployment, observability, migrations, versioning, module/entitlement boundary, device identity, offline architecture)"
```

---

### Task 10: Final full-workspace verification

**Files:** none (verification only)

- [ ] **Step 1: Full workspace typecheck**

Run: `pnpm -w typecheck`
Expected: all 20 packages report success, exit code 0. If any package still fails, stop and diagnose before proceeding — do not skip failures.

- [ ] **Step 2: Full workspace build**

Run: `pnpm -w build`
Expected: exit code 0. If failures appear that are clearly pre-existing and out of this plan's scope (e.g. missing environment variables at build time for Next.js apps, unrelated to typecheck fixes), note them in the commit message rather than attempting new fixes.

- [ ] **Step 3: Full workspace lint**

Run: `pnpm -w lint`
Expected: exit code 0, or a documented list of pre-existing lint issues unrelated to this remediation's scope.

- [ ] **Step 4: Record final status in the spec doc**

Append a `## Remediation Result` section to `docs/superpowers/specs/2026-08-16-phase-0-remediation-design.md` summarizing: final `pnpm -w typecheck` exit status, any items from Task 5/7's "flagged for later" notes, and confirmation of the 20 ADR count.

- [ ] **Step 5: Final commit**

```bash
git add docs/superpowers/specs/2026-08-16-phase-0-remediation-design.md
git commit -m "docs: record Phase 0 remediation completion status"
```
