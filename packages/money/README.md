# @pos/money

Money handling for the Ugostiteljski POS system.

## Overview

This package provides precise, integer-based money handling to avoid floating-point precision issues in financial calculations:

- **Money Value Object** - Immutable monetary values in minor units
- **Currency Support** - Multiple currencies (RSD, EUR, USD, GBP, CHF, HRK, BAM)
- **Rounding Rules** - Explicit rounding modes for financial calculations
- **Arithmetic** - All operations on integers, no float/double
- **Formatting** - Locale-aware formatting for receipts and displays

## Installation

```bash
pnpm add @pos/money
```

## Usage

### Creating Money

```typescript
import { fromMinor, fromMajor, zero } from '@pos/money';

// From minor units (para, cents)
const price = fromMinor(1999, 'RSD'); // 19.99 RSD

// From major units
const total = fromMajor(25.5, 'EUR'); // 2550 minor units

// Zero money
const nothing = zero('USD');
```

### Arithmetic

All operations return new Money objects (immutable):

```typescript
import { add, subtract, multiply, divide, distribute } from '@pos/money';

const subtotal = add(price1, price2);
const discount = multiply(subtotal, 0.9); // 10% off
const tax = multiply(subtotal, 0.2);      // 20% VAT
const grandTotal = add(subtotal, tax);

// Split a bill into equal parts (handles remainders exactly)
const parts = distribute(total, 4); // sum always equals original
```

### Rounding

Explicit rounding modes for financial precision:

```typescript
import { round, roundToMinor } from '@pos/money';

// Available modes: 'up' | 'down' | 'nearest' | 'toward_zero' | 'away_from_zero'
const rounded = round(10.555, 'EUR', 'nearest');      // 10.56 EUR
const roundedUp = round(10.551, 'EUR', 'up');         // 10.56 EUR
const roundedDown = round(10.559, 'EUR', 'down');     // 10.55 EUR

// Round a raw decimal to minor units
const minor = roundToMinor(10.555, 'USD'); // 1056
```

### Comparison

```typescript
import { isGreaterThan, isLessThanOrEqual, equals, compare, max, min } from '@pos/money';

isGreaterThan(total, minOrderAmount);
isLessThanOrEqual(paid, total);
equals(a, b);
compare(a, b); // negative / 0 / positive
max(a, b);
min(a, b);
```

### Formatting

```typescript
import { format, formatReceipt, formatAccounting } from '@pos/money';

format(fromMajor(19.99, 'EUR'));            // "19,99 €"
format(fromMinor(-500, 'USD'));             // "-$5.00"
format(fromMajor(1500, 'RSD'), { code: true }); // "1.500,00 din. RSD"

formatReceipt(total);        // Receipt-style compact format
formatAccounting(total);     // Negative in parentheses: (19,99 €)
```

### Distributing Payments

```typescript
import { distribute, allocate } from '@pos/money';

// Split evenly (remainder distributed to first N parts)
const evenParts = distribute(total, 3);

// Allocate by ratios (e.g., 50/50 or 2:1)
const shares = allocate(total, [2, 1]);
```

## Design Notes

### Why Integer Money?

Floating-point cannot represent decimals exactly:
- `0.1 + 0.2 === 0.3` is `false` in JavaScript
- Financial systems must be exact
- We store amounts as integers in the smallest unit (minor units)

### Rounding

Rounding is **explicit** and currency-aware:
- Default arithmetic uses nearest rounding via `Math.round`
- Financial operations should specify the rounding mode explicitly
- All rounding happens at the minor-unit boundary

### Currency Handling

- Multiple currencies supported with full formatting metadata
- Cross-currency arithmetic throws `MoneyError`
- Each currency has its own minor unit digits and separators

## License

UNLICENSED - Private package for Ugostiteljski POS system.
