import { SetMetadata } from '@nestjs/common';
import type { ModuleKey } from '@pos/module-registry';

export const MODULE_KEY = 'required-module';

/**
 * Decorator marking a handler (or controller) as requiring a specific
 * module (from `@pos/module-registry`'s `ModuleKey` catalogue) to be
 * enabled for the tenant, checked by {@link ModuleGuard}.
 *
 * @example
 * ```ts
 * @RequireModule('catalog')
 * @Controller('catalog')
 * export class CatalogController { ... }
 * ```
 */
export const RequireModule = (moduleKey: ModuleKey) => SetMetadata(MODULE_KEY, moduleKey);
