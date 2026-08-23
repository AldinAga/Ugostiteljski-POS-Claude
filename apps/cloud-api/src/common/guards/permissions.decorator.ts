import { SetMetadata } from '@nestjs/common';

export const PERMISSION_KEY = 'required-permission';

/**
 * Decorator marking a handler (or controller) as requiring a specific
 * permission key to be checked by PermissionGuard.
 *
 * @example
 * ```ts
 * @RequirePermission('pos.orders.create')
 * @Post('orders')
 * createOrder() { ... }
 * ```
 */
export const RequirePermission = (permissionKey: string) =>
  SetMetadata(PERMISSION_KEY, permissionKey);
