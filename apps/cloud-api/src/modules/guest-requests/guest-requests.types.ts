export type GuestRequestType = 'call_waiter' | 'request_bill';
export type GuestRequestStatus = 'open' | 'acknowledged';

export const GUEST_REQUEST_TYPES: readonly GuestRequestType[] = ['call_waiter', 'request_bill'];

/** Wire shape for both REST responses and WS pushes -- never carries tenantId. */
export interface GuestRequestView {
  id: string;
  locationId: string;
  tableId: string;
  tableLabel: string;
  type: GuestRequestType;
  status: GuestRequestStatus;
  createdAt: Date;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
}

export interface GuestRequestEvent {
  tenantId: string;
  request: GuestRequestView;
}
