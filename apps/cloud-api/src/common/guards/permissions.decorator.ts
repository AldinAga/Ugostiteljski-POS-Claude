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

/**
 * The only permissions a kitchen screen holds. A kitchen screen has no employee session; the
 * gateway vouches for the screen itself (GatewayTerminalGuard), and this is everything that
 * vouching is worth. Deliberately NOT kds.manage_station: creating or changing a station is a
 * manager's decision, taken with a manager's PIN on a till or in the back office, never by a
 * wall screen. Every permission outside this list is refused for a kitchen screen as for any
 * caller with no employee.
 */
export const KDS_TERMINAL_PERMISSIONS: readonly string[] = [
  'kds.orders.view',
  'kds.bump_ticket',
  'kds.recall_ticket',
];

export const ALLOW_KDS_TERMINAL_KEY = 'allow-kds-terminal';

/**
 * Marks a handler that has no @RequirePermission but that a kitchen screen may still call
 * (today only the WebSocket ticket). Without the mark a kitchen screen is refused on every route
 * that names no permission, so a route added later without one is not silently open to it.
 */
export const AllowKdsTerminal = () => SetMetadata(ALLOW_KDS_TERMINAL_KEY, true);
