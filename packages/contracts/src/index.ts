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

// Pairing codes
export {
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  PAIRING_CODE_TTL_MS,
  generatePairingCode,
  normalizeCode,
  isWellFormedCode,
  formatCode,
} from './pairing-code';

// Outbound-webhook IP range guard shared by cloud-api (write time) and cloud-worker (delivery time).
export { isBlockedIPv4, isBlockedIPv6, parseIPv6 } from './ip-guard';

// What a demo tenant may send out, shared by cloud-api (dispatch) and cloud-worker (per job).
export {
  parseDemoMailAllowlist,
  demoMailRecipient,
  demoBlockedReason,
  type DemoMailAllowlist,
  type DemoBlockState,
} from './demo-mail';
