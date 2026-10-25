import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/**
 * A `devices` table in memory that EVALUATES the WHERE it is given, for the specs that run
 * without a database (unit and e2e tiers). Hand-rolled fake databases elsewhere in this repo
 * silently ignore predicates they were never taught, which makes a test that "proves a filter
 * works" pass with the filter deleted. This one renders the drizzle condition to SQL and
 * evaluates every clause, and it THROWS on a clause shape it does not understand, so deleting a
 * predicate from the code under test removes a clause here too and the test fails, while a new
 * kind of clause cannot be skipped without anyone noticing.
 *
 * Understood: `"devices"."col" = $n`, `"devices"."col" in ($a, $b)`, joined by `and`.
 */
export interface FakeDeviceRow {
  id: string;
  tenantId: string;
  locationId: string | null;
  deviceType: string;
  status: string;
  credentialHash: string | null;
  parentDeviceId: string | null;
  kitchenStationId: string | null;
  [key: string]: unknown;
}

const dialect = new PgDialect();

function camel(column: string): string {
  return column.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
}

function clausesOf(text: string): string[] {
  let body = text.trim();
  if (body.startsWith('(') && body.endsWith(')')) {
    // The wrapper drizzle adds around and(...). A bare clause, including `in ($1, $2)`, starts
    // with the quoted table name, never with a parenthesis.
    body = body.slice(1, -1);
  }
  return body.split(/\s+and\s+/);
}

export function matchesWhere(condition: SQL, row: Record<string, unknown>): boolean {
  const { sql: text, params } = dialect.sqlToQuery(condition);
  return clausesOf(text).every((clause) => {
    const eq = /^"devices"\."(\w+)" = \$(\d+)$/.exec(clause.trim());
    if (eq) return row[camel(eq[1])] === params[Number(eq[2]) - 1];
    const inList = /^"devices"\."(\w+)" in \(([$\d, ]+)\)$/.exec(clause.trim());
    if (inList) {
      const wanted = inList[2].split(',').map((p) => params[Number(p.trim().slice(1)) - 1]);
      return wanted.includes(row[camel(inList[1])]);
    }
    throw new Error(`fake-devices-db cannot evaluate clause: ${clause}`);
  });
}

export class FakeDevicesDb {
  readonly rows: FakeDeviceRow[] = [];
  /** How many SELECTs reached the database; a refused-before-lookup request leaves it at 0. */
  selects = 0;

  select(_fields?: unknown) {
    return {
      from: (_table: unknown) => ({
        where: (condition: SQL) => ({
          limit: async (n: number) => {
            this.selects += 1;
            return this.rows.filter((r) => matchesWhere(condition, r)).slice(0, n);
          },
        }),
      }),
    };
  }
}
