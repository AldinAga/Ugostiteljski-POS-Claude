import {
  IsDateString,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Validate,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * What PostgreSQL's `uuid` type accepts in the hyphenated form: any version nibble, so the
 * test fixtures' hand-made ids pass exactly as they would at the database. class-validator's
 * `@IsUUID()` would be stricter than the column and refuse ids the database takes.
 */
export const SYNC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Payload fields that end up in `uuid` columns, per event type. A malformed one used to reach
 * PostgreSQL (`invalid input syntax for type uuid`) and come back as a 500, which the Site
 * Gateway's outbox must treat as transient — so the event was retried forever and never shown
 * to anyone as failed. Refusing it here is a 400, which the outbox dead-letters with this
 * message as the reason, on the gateway's admin page.
 *
 * `fallback` mirrors SyncService: where the service uses `payload.x ?? dto.aggregateId`, the
 * effective id is what gets validated. `optional` ids may be absent or null (the gateway sends
 * null), but not an empty string — PostgreSQL rejects that too.
 *
 * Deliberately NOT listed: a void's own target (`clientPaymentId` of
 * order.payment_voided.offline, `clientItemId` of order.item_voided.offline). SyncService
 * already refuses those as `rejected` with an audit_logs row (200), and that audited record
 * of a dropped void is worth more than a 400 here.
 */
type IdRule = { field: string; optional?: boolean; fallback?: 'aggregateId'; list?: boolean };

const PAYLOAD_ID_RULES: Record<string, IdRule[]> = {
  'order.created.offline': [
    { field: 'clientOrderId', fallback: 'aggregateId' },
    { field: 'locationId' },
    { field: 'tableId', optional: true },
    { field: 'areaId', optional: true },
    { field: 'employeeId', optional: true },
  ],
  'order.item_added.offline': [
    { field: 'clientOrderId' },
    { field: 'clientItemId', fallback: 'aggregateId' },
    { field: 'productId', optional: true },
    { field: 'employeeId', optional: true },
  ],
  'order.sent_to_kitchen.offline': [
    { field: 'clientOrderId', fallback: 'aggregateId' },
    { field: 'itemIds', optional: true, list: true },
    { field: 'employeeId', optional: true },
  ],
  'order.payment_recorded.offline': [
    { field: 'clientOrderId', fallback: 'aggregateId' },
    { field: 'clientPaymentId' },
    { field: 'locationId' },
    { field: 'employeeId', optional: true },
    { field: 'cashSessionId', optional: true },
  ],
  'order.payment_voided.offline': [
    { field: 'clientOrderId', fallback: 'aggregateId' },
    { field: 'employeeId', optional: true },
  ],
  'order.item_voided.offline': [
    { field: 'clientOrderId', fallback: 'aggregateId' },
    { field: 'employeeId', optional: true },
  ],
  // The gateway's fiscal_documents row is snake_case. Its own id is a 32-hex PFR RequestId, not
  // a uuid, so it is not listed; both events carry the same two ids.
  'fiscal.document.created': [
    { field: 'location_id' },
    { field: 'order_id', optional: true },
    { field: 'employee_id', optional: true },
  ],
  'fiscal.document.failed': [
    { field: 'location_id' },
    { field: 'order_id', optional: true },
    { field: 'employee_id', optional: true },
  ],
};

const isUuid = (value: unknown): boolean => typeof value === 'string' && SYNC_UUID_RE.test(value);

/**
 * @returns the path of the first malformed id (e.g. `payload.itemIds[1]`), or null. Event types
 * with no rule (recorded for audit only) are not inspected.
 */
export function findMalformedPayloadId(
  eventType: unknown,
  aggregateId: unknown,
  payload: unknown
): string | null {
  const rules = typeof eventType === 'string' ? PAYLOAD_ID_RULES[eventType] : undefined;
  if (!rules || !payload || typeof payload !== 'object') return null;
  const body = payload as Record<string, unknown>;

  for (const rule of rules) {
    let value = body[rule.field];
    if ((value === undefined || value === null) && rule.fallback === 'aggregateId') {
      value = aggregateId;
    }
    if (value === undefined || value === null) {
      if (rule.optional) continue;
      return `payload.${rule.field}`;
    }
    if (rule.list) {
      if (!Array.isArray(value)) return `payload.${rule.field}`;
      const bad = value.findIndex((v) => !isUuid(v));
      if (bad !== -1) return `payload.${rule.field}[${bad}]`;
      continue;
    }
    if (!isUuid(value)) return `payload.${rule.field}`;
  }

  // Modifiers are a list of objects; each one's modifierId lands in a uuid column.
  if (eventType === 'order.item_added.offline' && body.modifiers != null) {
    if (!Array.isArray(body.modifiers)) return 'payload.modifiers';
    for (let i = 0; i < body.modifiers.length; i++) {
      const m = body.modifiers[i] as Record<string, unknown> | null;
      if (!m || !isUuid(m.modifierId)) return `payload.modifiers[${i}].modifierId`;
    }
  }

  // Split by items: a list of {orderItemId, amountMinor} objects. Absent or null is the old
  // whole-amount payment. A bad element is a 400 (the outbox dead-letters it) instead of a
  // Postgres uuid/integer error deep in the capture, which would be a 500 and retried forever.
  if (eventType === 'order.payment_recorded.offline' && body.allocations != null) {
    const list = body.allocations;
    if (!Array.isArray(list) || list.length > MAX_SYNC_ALLOCATIONS) return 'payload.allocations';
    for (let i = 0; i < list.length; i++) {
      const a = list[i] as Record<string, unknown> | null;
      if (!a || typeof a !== 'object' || !isUuid(a.orderItemId)) {
        return `payload.allocations[${i}].orderItemId`;
      }
      if (!Number.isSafeInteger(a.amountMinor) || (a.amountMinor as number) < 1) {
        return `payload.allocations[${i}].amountMinor`;
      }
    }
  }
  return null;
}

/** Same cap as the HTTP DTO (CapturePaymentDto.allocations). */
const MAX_SYNC_ALLOCATIONS = 200;

@ValidatorConstraint({ name: 'syncPayloadIds', async: false })
export class SyncPayloadIdsConstraint implements ValidatorConstraintInterface {
  validate(payload: unknown, args: ValidationArguments): boolean {
    const dto = args.object as SyncEventDto;
    return findMalformedPayloadId(dto.eventType, dto.aggregateId, payload) === null;
  }

  defaultMessage(args: ValidationArguments): string {
    const dto = args.object as SyncEventDto;
    const path = findMalformedPayloadId(dto.eventType, dto.aggregateId, args.value);
    if (path?.startsWith('payload.allocations')) {
      return `${path} is malformed: allocations is a list of {orderItemId: UUID, amountMinor: integer >= 1}, at most ${MAX_SYNC_ALLOCATIONS} (SYNC_EVENT_INVALID_ALLOCATION)`;
    }
    return `${path} must be a UUID (SYNC_EVENT_INVALID_ID)`;
  }
}

/**
 * One envelope from a Site Gateway's outbox worker (Phase 0 §19 event envelope,
 * §24 Gateway -> Cloud sync). `eventId` is the Gateway-issued outbox row id and is
 * the idempotency key for this endpoint — see SyncService.ingestEvent.
 */
export class SyncEventDto {
  /**
   * The gateway mints every outbox id with randomUUID(); anything else is not one of its
   * events, and refusing it here (400) is what lets the gateway dead-letter it.
   */
  @ApiProperty({
    description: 'Stable event id (UUID), generated once by the Gateway outbox writer',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(SYNC_UUID_RE, { message: 'eventId must be a UUID (SYNC_EVENT_INVALID_ID)' })
  eventId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  gatewayId?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  aggregateType!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  aggregateId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  eventType!: string;

  /**
   * Validated as a real ISO-8601 date at the DTO boundary, not just as a string.
   * SyncService.ingestEvent applies the event's BUSINESS EFFECT before writing the
   * inbox row, and `new Date(occurredAt)` is only evaluated on that INSERT — so a
   * malformed value used to produce an Invalid Date that failed *after* the effect
   * had already landed: the effect stuck, the inbox row never did, the request 500'd,
   * and the Gateway's outbox worker retried forever. Rejecting it here turns that into
   * a clean 400 before `applyEvent` is ever reached.
   */
  @ApiPropertyOptional({
    description: 'ISO-8601 timestamp of when the event occurred on the Gateway',
  })
  @IsOptional()
  @IsDateString()
  occurredAt?: string;

  /** Id fields inside are checked per event type — see PAYLOAD_ID_RULES. */
  @ApiProperty()
  @IsObject()
  @Validate(SyncPayloadIdsConstraint)
  payload!: Record<string, unknown>;
}

/**
 * POST /sync/orders/:id/adopt. The gateway names the table it expects the order at and the
 * snapshot version it validated; the claim only lands when both still hold (review N1).
 */
export class AdoptOrderDto {
  @ApiProperty({ description: 'Sto za koji kasa preuzima račun' })
  @Matches(SYNC_UUID_RE, { message: 'tableId must be a UUID' })
  tableId!: string;

  @ApiProperty({ description: 'Verzija snimka narudžbe koju je gateway proverio' })
  @IsString()
  @IsNotEmpty()
  version!: string;
}
