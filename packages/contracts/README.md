# @pos/contracts

Core contracts and shared types for the Ugostiteljski POS system.

## Overview

This package contains the fundamental building blocks used across all services in the Ugostiteljski POS system:

- **ID Types** - UUIDv7-based branded types for type-safe identifiers
- **Money Value Object** - Integer-based monetary amounts to avoid floating-point issues
- **Tenant/Location Context** - Multi-tenancy context propagation
- **Error Envelope** - Standardized error responses
- **Pagination** - Cursor-based pagination for list endpoints

## Installation

```bash
pnpm add @pos/contracts
```

## Usage

### ID Types

All IDs use UUIDv7 for time-ordered uniqueness with branded types for compile-time safety:

```typescript
import { TenantId, OrderId, asId, isValidUuidV7 } from '@pos/contracts';

// Type-safe IDs - prevents mixing different ID types
const tenantId: TenantId = asId('018f3b7a-1234-7000-8000-123456789abc');

// Validate UUIDv7 format
if (isValidUuidV7(someString)) {
  // Extract timestamp from ID
  const timestamp = extractTimestamp(someString);
}
```

### Money

Monetary values are stored as integers (minor units) to avoid floating-point precision issues:

```typescript
import { money, moneyFromMajor, add, multiply, CurrencyCode } from '@pos/contracts';

// Create from minor units (e.g., cents, para)
const price = money(1999, 'RSD'); // 19.99 RSD (1999 para)

// Create from major units
const total = moneyFromMajor(25.5, 'EUR'); // 2550 minor units

// Arithmetic operations (all return new Money objects)
const sum = add(price, otherPrice);
const discounted = multiply(price, 0.9); // 10% discount
```

### Tenant Context

```typescript
import { createTenantContext, createLocationContext, requireLocation } from '@pos/contracts';

const tenantCtx = createTenantContext({
  tenant_id: tenantId,
  user_id: userId,
  device_id: deviceId,
  correlation_id: 'corr_123',
});

// Add location context
const locationCtx = createLocationContext(tenantCtx, locationId);

// Ensure location is present
function someOperation(ctx: TenantContext) {
  const locCtx = requireLocation(ctx); // throws if no location
  // ... use locCtx.location_id
}
```

### Error Envelope

```typescript
import { createError, createSuccess, ErrorCode } from '@pos/contracts';

// Create error response
const error = createError('NOT_FOUND', 'Order not found', {
  severity: 'low',
  retryable: false,
});

// Create success response
const success = createSuccess({ order: orderData });

// API response type
type ApiResponse = ApiEnvelope<Order>;
```

### Pagination

```typescript
import {
  createPaginationParams,
  createPaginatedResponse,
  encodeCursor,
  decodeCursor,
} from '@pos/contracts';

// Parse pagination from query params
const pagination = createPaginationParams({
  limit: 20,
  cursor: request.query.cursor,
});

// Create response
const response = createPaginatedResponse(orders, {
  hasMore: orders.length === pagination.limit,
  nextCursor: encodeCursor({
    field: 'created_at',
    value: lastOrder.created_at,
    direction: 'forward',
  }),
});
```

## Architecture Notes

### Why UUIDv7?

UUIDv7 provides:

- Time-ordered IDs (better for database indexing)
- Distributed generation (no coordination needed)
- Standard format (compatible with existing tools)

### Why Integer Money?

Floating-point numbers cannot precisely represent many decimal values:

- `0.1 + 0.2 !== 0.3` in JavaScript
- Financial calculations require exact precision
- Storing in minor units (cents, para) avoids these issues

### Why Cursor-Based Pagination?

Offset-based pagination has issues with:

- Real-time data (new rows shifting offsets)
- Large offsets (performance degrades)
- Consistency (same item appearing on multiple pages)

Cursors solve these by encoding the position relative to actual data.

## License

UNLICENSED - Private package for Ugostiteljski POS system.
