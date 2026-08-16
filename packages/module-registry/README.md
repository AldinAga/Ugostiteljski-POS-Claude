# @pos/module-registry

Module registry, dependency resolution, config validation, and enablement for the Ugostiteljski POS system. **Phase 0**.

This package is the single source of truth for which modules exist, how they depend on each other, and how they are turned on or off per tenant and per location — shared across the `web`, `mobile`, and `edge` surfaces.

## Overview

- **Canonical module list** — every module with a stable, immutable `key` and a mutable display `name`.
- **Dependency graph** — modules may depend on other modules; a module is only enabled when all dependencies are enabled.
- **Config validation** — runtime checks that a config references known keys, valid surfaces, and an acyclic graph.
- **Enablement resolution** — pure, deterministic `isModuleEnabled` checks driven by central / tenant / location toggles.

### Module key vs name

A module's **key is immutable** and used everywhere (tenant config, entitlements, events). The **name is a UI label and may be renamed at any time** without affecting behavior.

## Installation

```bash
pnpm add @pos/module-registry
```

## Module definition

```typescript
interface ModuleConfig {
  key: ModuleKey;                    // immutable — never changes
  name: string;                      // mutable UI label
  dependencies: readonly ModuleKey[]; // must be enabled first
  surfaces: readonly ModuleSurface[]; // 'web' | 'mobile' | 'edge'
  central_control_allowed: boolean;   // operator may control centrally
  tenant_toggle_allowed: boolean;     // tenant may toggle
  location_override_allowed: boolean; // per-location override
}
```

## Usage

### Lookup

```typescript
import {
  getModule,
  getAllModules,
  getModuleDependencies,
} from '@pos/module-registry';

const inventory = getModule('inventory');
// { key: 'inventory', name: 'Inventory', dependencies: ['catalog'], ... }

const all = getAllModules();          // fresh copy — safe to mutate
const deps = getModuleDependencies('procurement'); // ['inventory', 'catalog']
```

### Enablement

```typescript
import { isModuleEnabled, getModuleStatus } from '@pos/module-registry';

const ctx = {
  tenant: { disabled: new Set(['catalog']) },
  location: { enabled: new Set(['orders']) },
  centrallyDisabled: new Set(['fiscalization']),
};

isModuleEnabled('inventory', ctx); // false — catalog (a dependency) is off
getModuleStatus('orders', ctx);    // { status, reason, dependencies, enabled }
```

Resolution order: **central block → tenant toggle → location override → defaults to enabled**, then every dependency must resolve to enabled. Tenant and location toggles only apply to modules that allow them (`tenant_toggle_allowed` / `location_override_allowed`).

### Validation

```typescript
import { validateModuleConfig, assertNoCycles } from '@pos/module-registry';

validateModuleConfig({ key: 'inventory' });            // ok
assertNoCycles();                                       // fails load if graph is cyclic

try {
  validateModuleConfig({ key: 'bogus' });               // throws ModuleValidationError
} catch (err) { /* handle */ }
```

## Architecture notes

- **Pure and deterministic.** Enablement is a function of inputs only — no global state — so it behaves identically on web, mobile, and edge.
- **Read-only registry.** Modules are added by shipping a new definition; they are not mutated at runtime.
- **Fail loudly.** Cycles and unknown references throw at load/validation time rather than misbehaving at runtime.

## License

UNLICENSED — Private package for the Ugostiteljski POS system.
