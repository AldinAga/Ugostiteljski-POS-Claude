/**
 * Test-only: reads a Drizzle WHERE expression well enough for the in-memory stores of
 * device.e2e-spec and sync-device-auth.e2e-spec, which both drive the real pairing claim. One
 * copy, so a predicate the claim adds is taught to every fake at once instead of silently
 * matching nothing in the one that was forgotten.
 *
 * It understands eq, ne (`<>`), gt (`>`) and value-less predicates (isNull, isNotNull), nested
 * inside and/or. It does NOT evaluate `or` as a disjunction: every leaf must hold. That is
 * enough for the rows these specs seed, and a real database checks the rest (test/postgres).
 */

export type Row = Record<string, any>;

export interface Constraint {
  col: string;
  values: any[];
  /** True for drizzle's ne(): the row must differ from the bound value. */
  ne?: boolean;
  /** True for drizzle's gt(): the row's value must be greater (later) than the bound value. */
  gt?: boolean;
}

function isColumnChunk(c: any): boolean {
  return (
    !!c &&
    typeof c === 'object' &&
    typeof c.name === 'string' &&
    !!c.table &&
    !('value' in c) &&
    !Array.isArray(c.queryChunks)
  );
}

function isParamChunk(c: any): boolean {
  return !!c && typeof c === 'object' && c.constructor?.name === 'Param';
}

/** The JS property name a Drizzle column has on its table (onConflict targets name columns). */
export function jsColumnName(col: any): string {
  const table = col?.table;
  if (table && typeof table === 'object') {
    for (const key of Object.keys(table)) {
      if (table[key] === col) return key;
    }
  }
  return col?.name;
}

function isOperator(chunk: any, test: (text: string) => boolean): boolean {
  return (
    chunk?.constructor?.name === 'StringChunk' &&
    Array.isArray(chunk.value) &&
    chunk.value.some((v: string) => test(v))
  );
}

export function collectConstraints(cond: any): Constraint[] {
  const out: Constraint[] = [];
  walk(cond);
  return out;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    let col: string | null = null;
    const values: any[] = [];
    let ne = false;
    let gt = false;
    for (const chunk of node.queryChunks) {
      if (isOperator(chunk, (v) => v.includes('<>'))) {
        ne = true;
      } else if (isOperator(chunk, (v) => v.trim() === '>')) {
        // The pairing claim's `expires_at > now`: compared, not read as equality.
        gt = true;
      } else if (isColumnChunk(chunk)) {
        col = jsColumnName(chunk);
      } else if (isParamChunk(chunk)) {
        values.push(chunk.value);
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      }
    }
    if (col !== null) out.push({ col, values, ne, gt });
  }
}

export function matchRow(row: Row, c: Constraint): boolean {
  // A constraint with no captured Param value is a value-less predicate like isNull(col); there
  // is nothing to compare, so it is treated as IS NULL. The atomic pairing claim (`WHERE id = ?
  // AND redeemedAt IS NULL`) relies on this in the race tests.
  if (c.values.length === 0) return row[c.col] === null || row[c.col] === undefined;
  if (c.gt) {
    const value = (v: any) => (v instanceof Date ? v.getTime() : v);
    return value(row[c.col]) > value(c.values[0]);
  }
  return c.ne ? c.values[0] !== row[c.col] : c.values[0] === row[c.col];
}
