/**
 * @pos/contracts
 *
 * Core contracts and shared types for the Ugostiteljski POS system.
 */

// ID Types
export {
  // Types
  type BrandedId,
  type TenantId,
  type LocationId,
  type UserId,
  type DeviceId,
  type OrderId,
  type TableId,
  type ProductId,
  type CategoryId,
  type PaymentId,
  type CustomerId,
  type ReservationId,
  type ShiftId,
  type EventId,
  type CorrelationId,
  type AggregateId,
  // Functions
  asId,
  isValidUuidV7,
  extractTimestamp,
} from './id-types';

// Money Value Object
export {
  // Types
  type MoneyAmount,
  type CurrencyCode,
  type CurrencyInfo,
  type Money,
  // Constants
  CURRENCIES,
  // Functions
  money,
  moneyFromMajor,
  toMajor,
  add,
  subtract,
  multiply,
  divide,
  equals,
  isZero,
  isPositive,
  isNegative,
  abs,
  negate,
  zero,
  max,
  min,
} from './money';

// Context
export {
  // Types
  type TenantContext,
  type LocationContext,
  // Functions
  createTenantContext,
  createLocationContext,
  hasLocation,
  requireLocation,
} from './context';

// Errors
export {
  // Types
  type ErrorCode,
  type ErrorSeverity,
  type ErrorDetail,
  type ErrorEnvelope,
  type SuccessEnvelope,
  type ApiEnvelope,
  // Constants
  ERROR_CODES,
  // Functions
  createError,
  createSuccess,
} from './errors';

// Pagination
export {
  // Types
  type Cursor,
  type PageDirection,
  type PaginationParams,
  type PaginationInfo,
  type PaginatedResponse,
  // Constants
  PAGINATION_LIMITS,
  // Functions
  createPaginationParams,
  createPaginatedResponse,
  encodeCursor,
  decodeCursor,
  validatePaginationParams,
} from './pagination';

// Crash Reports
export {
  // Types
  type CrashReportApp,
  type CrashReportViewport,
  type CrashReportSample,
  type CrashReportListItem,
  type CrashReportListResponse,
  type CrashReportDetail,
  type CrashReportKeysetCursor,
  // Constants
  CRASH_REPORT_APPS,
  // Functions
  encodeCrashReportCursor,
  decodeCrashReportCursor,
} from './crash-report';

// Table sizes on the floor plan (shared by cloud-api, admin-web and pos-web)
export {
  // Types
  type TableShapeName,
  type TableSize,
  // Constants
  TABLE_SIZE_DEFAULTS,
  TABLE_SIZE_MIN_FACTOR,
  TABLE_SIZE_MAX_FACTOR,
  // Functions
  isTableShape,
  isUsableSize,
  sizeBounds,
  clampSize,
} from './table-size';
