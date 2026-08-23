/**
 * Generic CRUD-builder for the remaining domain API modules.
 *
 * NOTE: These are skeletons (Phase 0). The default `list`/`get`/`create`/
 * `update`/`remove` paths follow REST conventions (`/`, `/:id`). Each domain
 * factory can be extended with specialized endpoints as the backend grows.
 */
import type { ApiClient } from '../client';
import { withPath } from './factory';

/* ----------------------------- DTO placeholders --------------------------- */
/* Replace these with imported DTOs from @pos/contracts once available.       */

export interface TenantDto {
  id: string;
  name: string;
  status: string;
}
export interface LocationDto {
  id: string;
  tenantId: string;
  name: string;
  address?: string;
}
export interface UserDto {
  id: string;
  email: string;
  firstName?: string;
  lastName?: string;
}
export interface CatalogItemDto {
  id: string;
  name: string;
  price: number;
}
export interface OrderDto {
  id: string;
  status: string;
  total: number;
}
export interface PaymentDto {
  id: string;
  orderId: string;
  amount: number;
  status: string;
}
export interface InventoryItemDto {
  id: string;
  sku: string;
  quantity: number;
}
export interface ProcurementOrderDto {
  id: string;
  status: string;
  supplier?: string;
}
export interface FiscalizationResultDto {
  id: string;
  receiptNo: string;
  status: string;
}
export interface ReportResultDto {
  id: string;
  type: string;
  generatedAt: string;
}
export interface DeviceDto {
  id: string;
  name: string;
  status: string;
}
export interface NotificationDto {
  id: string;
  type: string;
  message: string;
  read: boolean;
}
export interface SubscriptionDto {
  id: string;
  plan: string;
  status: string;
}

/* --------------------------- generic list query -------------------------- */

export interface ListQuery {
  page?: number;
  pageSize?: number;
  search?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
}

/* ---------------------------- factory ------------------------------- */

/**
 * Create a typed CRUD module for a single REST resource.
 */
export function createResourceApi<T, CreateInput, UpdateInput>(client: ApiClient, prefix: string) {
  return {
    list: (query?: ListQuery) =>
      client.get<{ items: T[]; total: number }>(prefix, { query: query as never }),
    get: (id: string) => client.get<T>(withPath(prefix, id)),
    create: (input: CreateInput) => client.post<T>(prefix, input),
    update: (id: string, input: UpdateInput) => client.put<T>(withPath(prefix, id), input),
    patch: (id: string, input: Partial<UpdateInput>) =>
      client.patch<T>(withPath(prefix, id), input),
    remove: (id: string) => client.delete<void>(withPath(prefix, id)),
  };
}

export type ResourceApi<T, CreateInput, UpdateInput> = ReturnType<
  typeof createResourceApi<T, CreateInput, UpdateInput>
>;

/* ------------------------------ modules ---------------------------------- */

export function createTenantsApi(client: ApiClient) {
  const crud = createResourceApi<TenantDto, Partial<TenantDto>, Partial<TenantDto>>(
    client,
    '/tenants'
  );
  return {
    ...crud,
    // Future: tenant-specific operations like billing, settings, branding, etc.
  };
}
export type TenantsApi = ReturnType<typeof createTenantsApi>;

export function createLocationsApi(client: ApiClient) {
  const crud = createResourceApi<LocationDto, Partial<LocationDto>, Partial<LocationDto>>(
    client,
    '/locations'
  );
  return {
    ...crud,
    // Future: settings, hours, tables, floor layouts, etc.
  };
}
export type LocationsApi = ReturnType<typeof createLocationsApi>;

export function createUsersApi(client: ApiClient) {
  const crud = createResourceApi<UserDto, Partial<UserDto>, Partial<UserDto>>(client, '/users');
  return {
    ...crud,
    invite: (email: string, role?: string) =>
      client.post<UserDto>('/users/invite', { email, role }),
    revoke: (id: string) => client.post<void>(withPath('/users', id) + '/revoke', {}),
    restore: (id: string) => client.post<void>(withPath('/users', id) + '/restore', {}),
  };
}
export type UsersApi = ReturnType<typeof createUsersApi>;

export function createCatalogApi(client: ApiClient) {
  const crud = createResourceApi<CatalogItemDto, Partial<CatalogItemDto>, Partial<CatalogItemDto>>(
    client,
    '/catalog'
  );
  return {
    ...crud,
    // Future: categories, modifiers, menus, price lists, images, etc.
  };
}
export type CatalogApi = ReturnType<typeof createCatalogApi>;

export function createOrdersApi(client: ApiClient) {
  const crud = createResourceApi<OrderDto, Partial<OrderDto>, Partial<OrderDto>>(client, '/orders');
  return {
    ...crud,
    // Future: addItems, cancel, refund, assignTable, print, send-to-kitchen, etc.
    cancel: (id: string, reason?: string) =>
      client.post<void>(withPath('/orders', id) + '/cancel', { reason }),
    pay: (id: string) => client.post<PaymentDto>(withPath('/orders', id) + '/pay', {}),
  };
}
export type OrdersApi = ReturnType<typeof createOrdersApi>;

export function createPaymentsApi(client: ApiClient) {
  const crud = createResourceApi<PaymentDto, Partial<PaymentDto>, Partial<PaymentDto>>(
    client,
    '/payments'
  );
  return {
    ...crud,
    refund: (id: string, amount?: number) =>
      client.post<PaymentDto>(withPath('/payments', id) + '/refund', { amount }),
  };
}
export type PaymentsApi = ReturnType<typeof createPaymentsApi>;

export function createInventoryApi(client: ApiClient) {
  const crud = createResourceApi<
    InventoryItemDto,
    Partial<InventoryItemDto>,
    Partial<InventoryItemDto>
  >(client, '/inventory');
  return {
    ...crud,
    adjust: (id: string, delta: number, reason?: string) =>
      client.post<InventoryItemDto>(withPath('/inventory', id) + '/adjust', { delta, reason }),
    stocktake: (items: { id: string; quantity: number }[]) =>
      client.post<void>('/inventory/stocktake', { items }),
  };
}
export type InventoryApi = ReturnType<typeof createInventoryApi>;

export function createProcurementApi(client: ApiClient) {
  const crud = createResourceApi<
    ProcurementOrderDto,
    Partial<ProcurementOrderDto>,
    Partial<ProcurementOrderDto>
  >(client, '/procurement');
  return {
    ...crud,
    submit: (id: string) =>
      client.post<ProcurementOrderDto>(withPath('/procurement', id) + '/submit', {}),
    receive: (id: string, items: { id: string; quantity: number }[]) =>
      client.post<ProcurementOrderDto>(withPath('/procurement', id) + '/receive', { items }),
    cancel: (id: string, reason?: string) =>
      client.post<void>(withPath('/procurement', id) + '/cancel', { reason }),
  };
}
export type ProcurementApi = ReturnType<typeof createProcurementApi>;

export function createFiscalizationApi(client: ApiClient) {
  const crud = createResourceApi<
    FiscalizationResultDto,
    Partial<FiscalizationResultDto>,
    Partial<FiscalizationResultDto>
  >(client, '/fiscalization');
  return {
    ...crud,
    verifyInvoice: (id: string) =>
      client.post<FiscalizationResultDto>(withPath('/fiscalization', id) + '/verify', {}),
    getZki: (id: string) => client.get<{ zki: string }>(withPath('/fiscalization', id) + '/zki'),
  };
}
export type FiscalizationApi = ReturnType<typeof createFiscalizationApi>;

export function createReportsApi(client: ApiClient) {
  const crud = createResourceApi<
    ReportResultDto,
    Partial<ReportResultDto>,
    Partial<ReportResultDto>
  >(client, '/reports');
  return {
    ...crud,
    sales: (from?: string, to?: string) =>
      client.get<ReportResultDto>('/reports/sales', {
        query: { from, to } as never,
      }),
    inventory: () => client.get<ReportResultDto>('/reports/inventory'),
    export: (type: string, format: 'csv' | 'xlsx' | 'pdf' = 'csv') =>
      client.post<ReportResultDto>('/reports/export', { type, format }),
  };
}
export type ReportsApi = ReturnType<typeof createReportsApi>;

export function createDevicesApi(client: ApiClient) {
  const crud = createResourceApi<DeviceDto, Partial<DeviceDto>, Partial<DeviceDto>>(
    client,
    '/devices'
  );
  return {
    ...crud,
    pair: (code: string) => client.post<DeviceDto>('/devices/pair', { code }),
    unpair: (id: string) => client.post<void>(withPath('/devices', id) + '/unpair', {}),
    heartbeat: (id: string) => client.post<void>(withPath('/devices', id) + '/heartbeat', {}),
    syncSettings: (id: string) => client.post<void>(withPath('/devices', id) + '/sync', {}),
  };
}
export type DevicesApi = ReturnType<typeof createDevicesApi>;

export function createNotificationsApi(client: ApiClient) {
  const crud = createResourceApi<
    NotificationDto,
    Partial<NotificationDto>,
    Partial<NotificationDto>
  >(client, '/notifications');
  return {
    ...crud,
    markRead: (id: string) => client.post<void>(withPath('/notifications', id) + '/read', {}),
    markAllRead: () => client.post<void>('/notifications/read-all', {}),
    registerDevice: (token: string, platform: 'ios' | 'android' | 'web') =>
      client.post<void>('/notifications/devices', { token, platform }),
    unregisterDevice: (token: string) =>
      client.delete<void>('/notifications/devices/' + encodeURIComponent(token)),
  };
}
export type NotificationsApi = ReturnType<typeof createNotificationsApi>;

export function createSubscriptionApi(client: ApiClient) {
  const crud = createResourceApi<
    SubscriptionDto,
    Partial<SubscriptionDto>,
    Partial<SubscriptionDto>
  >(client, '/subscription');
  return {
    ...crud,
    checkout: (plan: string) => client.post<{ url: string }>('/subscription/checkout', { plan }),
    cancel: () => client.post<SubscriptionDto>('/subscription/cancel', {}),
    resume: () => client.post<SubscriptionDto>('/subscription/resume', {}),
    updatePlan: (plan: string) =>
      client.post<SubscriptionDto>('/subscription/update-plan', { plan }),
    listPlans: () =>
      client.get<{ id: string; name: string; price: number }[]>('/subscription/plans'),
  };
}
export type SubscriptionApi = ReturnType<typeof createSubscriptionApi>;
