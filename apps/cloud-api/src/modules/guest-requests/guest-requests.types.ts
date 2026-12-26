export type GuestRequestType = 'call_waiter' | 'request_bill';
// 'closed' only occurs with CALL_WAITER_V2_ENABLED (migration 0065).
export type GuestRequestStatus = 'open' | 'acknowledged' | 'closed';
export type GuestRequestClosedReason = 'done' | 'bill_paid' | 'expired';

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
  closedAt: Date | null;
  closedReason: GuestRequestClosedReason | null;
}

export interface GuestRequestEvent {
  tenantId: string;
  request: GuestRequestView;
}
