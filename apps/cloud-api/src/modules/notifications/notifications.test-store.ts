/**
 * Minimal in-memory Drizzle-query-builder stand-in shared by the
 * notifications unit + e2e specs. Mirrors the SQL-predicate-parsing
 * approach already used in kds.e2e-spec.ts (this repo's established
 * pattern for exercising real service code against a fake DB without a
 * live Postgres), extended with onConflictDoUpdate/onConflictDoNothing and
 * a simple inner-join, both of which NotificationRuleEngineService /
 * NotificationsService rely on.
 */
type Row = Record<string, any>;

function isStringChunk(c: any): boolean {
  return !!c && typeof c === 'object' && Array.isArray(c.value);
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

function jsColumnName(col: any): string {
  const table = col?.table;
  if (table && typeof table === 'object') {
    for (const key of Object.keys(table)) {
      if (table[key] === col) return key;
    }
  }
  return col?.name;
}

interface Constraint {
  col: string;
  /** Owning drizzle table, so a predicate on a joined table's column is not
   *  accidentally evaluated against the base table's same-named column
   *  (notification_deliveries.status vs notification_events.status). */
  table?: any;
  op: 'eq' | 'isNull' | 'in';
  values: any[];
}

function collectConstraints(cond: any): Constraint[] {
  const out: Constraint[] = [];
  walk(cond);
  return out;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    let col: string | null = null;
    let table: any;
    let op: Constraint['op'] = 'eq';
    const values: any[] = [];
    for (const chunk of node.queryChunks) {
      if (Array.isArray(chunk)) {
        op = 'in';
        for (const v of chunk) values.push(isParamChunk(v) ? v.value : v);
      } else if (isColumnChunk(chunk)) {
        col = jsColumnName(chunk);
        table = chunk.table;
      } else if (isParamChunk(chunk)) {
        values.push(chunk.value);
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      } else if (isStringChunk(chunk)) {
        const text = chunk.value.join('');
        if (/is null/i.test(text)) op = 'isNull';
        else if (/\bin\b/i.test(text)) op = 'in';
      }
    }
    if (col !== null) out.push({ col, table, op, values });
  }
}

function matchRow(row: Row, c: Constraint): boolean {
  const actual = row[c.col];
  if (c.op === 'isNull') return actual == null;
  if (c.op === 'in') return c.values.some((v) => v === actual);
  return c.values.length > 0 && c.values[0] === actual;
}

/**
 * Join conditions (`eq(tableA.col, tableB.col)`) compare two columns, not a
 * column against a literal Param — collectConstraints()/matchRow() above
 * only handle the column-vs-literal shape used by `.where()`. This walks
 * the same queryChunks tree looking for exactly two Column chunks and
 * reports which table each belongs to, so the join can be evaluated as
 * `baseRow[aCol] === joinedRow[bCol]`.
 */
function extractJoinColumnPair(
  cond: any,
  tableA: any,
  tableB: any
): { aCol: string; bCol: string } | null {
  const columns: Array<{ table: any; name: string }> = [];
  walk(cond);
  if (columns.length !== 2) return null;
  const [c1, c2] = columns;
  if (c1.table === tableA && c2.table === tableB) return { aCol: c1.name, bCol: c2.name };
  if (c1.table === tableB && c2.table === tableA) return { aCol: c2.name, bCol: c1.name };
  return null;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    for (const chunk of node.queryChunks) {
      if (isColumnChunk(chunk)) {
        columns.push({ table: chunk.table, name: jsColumnName(chunk) });
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      }
    }
  }
}

export function createNotificationsTestStore() {
  const data = new Map<any, Row[]>();

  const matching = (table: any, cond: any): Row[] => {
    const rows = data.get(table) ?? [];
    if (cond === undefined) return rows.slice();
    const cs = collectConstraints(cond);
    return rows.filter((r) => cs.every((c) => matchRow(r, c)));
  };

  const thenable = (rows: Row[]): any => {
    const p = Promise.resolve(rows);
    return {
      then: p.then.bind(p),
      catch: p.catch.bind(p),
      finally: p.finally.bind(p),
      returning: () => Promise.resolve(rows),
    };
  };

  /**
   * Evaluates a simple `sql`${col} +/- ${literal}`` expression against the
   * row's CURRENT value — exactly what a real `UPDATE ... SET x = x + $1`
   * does in Postgres (it reads at write time, not from an earlier snapshot).
   * Ported from the same helper in payment.e2e-spec.ts; needed here because
   * NotificationRuleEngineService now writes occurrence_count as an atomic
   * SQL increment instead of computing it in JS.
   */
  const evalSqlExpr = (row: Row, expr: any): number => {
    let acc: number | null = null;
    let pendingOp: '+' | '-' = '+';
    const apply = (val: number) => {
      acc = acc === null ? val : pendingOp === '-' ? acc - val : acc + val;
    };

    for (const chunk of expr.queryChunks) {
      if (isColumnChunk(chunk)) {
        apply(Number(row[jsColumnName(chunk)] ?? 0));
      } else if (isParamChunk(chunk)) {
        apply(Number(chunk.value));
      } else if (typeof chunk === 'number') {
        apply(chunk);
      } else if (isStringChunk(chunk)) {
        // A static template literal such as sql`${col} + 1` bakes the operand
        // into the string chunk (" + 1") instead of producing a Param, so the
        // operator AND any inline numeric literal have to be read from here.
        const text = chunk.value.join('');
        const tokens = text.match(/[+-]|\d+(?:\.\d+)?/g) ?? [];
        for (const token of tokens) {
          if (token === '+' || token === '-') pendingOp = token;
          else apply(Number(token));
        }
      }
    }
    return acc ?? 0;
  };

  const isSqlExpr = (v: any): boolean =>
    !!v && typeof v === 'object' && typeof v.getSQL === 'function' && Array.isArray(v.queryChunks);

  const applySet = (row: Row, fields: Record<string, any>): void => {
    for (const [k, v] of Object.entries(fields)) {
      row[k] = isSqlExpr(v) ? evalSqlExpr(row, v) : v;
    }
  };

  const isAggregateCount = (v: any): boolean => {
    if (!isSqlExpr(v)) return false;
    const text = v.queryChunks.map((c: any) => (isStringChunk(c) ? c.value.join('') : '')).join('');
    return /\bcount\s*\(/i.test(text);
  };

  const store: any = {
    _seed: (table: any, rows: Row[]) => data.set(table, rows.slice()),
    _table: (table: any) => data.get(table) ?? [],

    insert: (table: any) => {
      let pendingRows: Row[] = [];
      const api: any = {
        values: (payload: any) => {
          pendingRows = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ ...r }));
          return api;
        },
        onConflictDoNothing: (opts: { target: any[] }) => {
          api.__conflict = { mode: 'nothing', target: opts.target };
          return api;
        },
        onConflictDoUpdate: (opts: { target: any[]; set: Record<string, any> }) => {
          api.__conflict = { mode: 'update', target: opts.target, set: opts.set };
          return api;
        },
        returning: async () => {
          const list = data.get(table) ?? [];
          const targetCols = api.__conflict?.target?.map((c: any) => jsColumnName(c)) ?? [];
          const results: Row[] = [];
          for (const row of pendingRows) {
            const existing = targetCols.length
              ? list.find((r) => targetCols.every((c: string) => r[c] === row[c]))
              : undefined;
            if (existing) {
              if (api.__conflict.mode === 'nothing') {
                continue; // no row returned for this insert attempt
              }
              applySet(existing, api.__conflict.set);
              results.push(existing);
            } else {
              list.push(row);
              results.push(row);
            }
          }
          data.set(table, list);
          return results;
        },
        then: undefined,
      };
      return api;
    },

    update: (table: any) => ({
      set: (fields: Record<string, any>) => ({
        where: (cond: any) => {
          const list = data.get(table) ?? [];
          const matched = list.filter((r) => collectConstraints(cond).every((c) => matchRow(r, c)));
          for (const r of matched) applySet(r, fields);
          return thenable(matched);
        },
      }),
    }),

    delete: (table: any) => ({
      where: (cond: any) => {
        const list = data.get(table) ?? [];
        const constraints = collectConstraints(cond);
        const matched = list.filter((r) => constraints.every((c) => matchRow(r, c)));
        const remaining = list.filter((r) => !matched.includes(r));
        data.set(table, remaining);
        return thenable(matched);
      },
    }),

    select: (cols?: Record<string, any>) => ({
      from: (table: any) => {
        let joined: any = null;
        let joinCond: any = null;
        const project = (r: Row, jr?: Row): Row => {
          if (!cols) return jr ? { ...jr, ...r } : r;
          const out: Row = {};
          for (const [alias, ref] of Object.entries(cols)) {
            if (isAggregateCount(ref))
              out[alias] = null; // filled in by finish()
            else if (ref === table) out[alias] = r;
            else if (jr && ref === joined) out[alias] = jr;
            else {
              const name = jsColumnName(ref);
              const fromJoined =
                jr &&
                Object.prototype.hasOwnProperty.call(jr, name) &&
                (!Object.prototype.hasOwnProperty.call(r, name) || ref?.table !== table);
              out[alias] = ref?.table === table ? r[name] : fromJoined ? jr![name] : r[name];
            }
          }
          return out;
        };
        const chain: any = {
          innerJoin: (joinTable: any, cond: any) => {
            joined = joinTable;
            joinCond = cond;
            return chain;
          },
          where: (cond: any) => {
            if (!joined) return finish(matching(table, cond).map((r) => project(r)));
            const base = data.get(table) ?? [];
            const jrows = data.get(joined) ?? [];
            const joinPair = extractJoinColumnPair(joinCond, table, joined);
            const filtered: Row[] = [];
            for (const r of base) {
              for (const jr of jrows) {
                const joinOk = joinPair ? r[joinPair.aCol] === jr[joinPair.bCol] : true;
                if (!joinOk) continue;
                const merged = { ...jr, ...r };
                // Resolve each predicate against the row of ITS OWN table —
                // the two tables share column names (e.g. `status`), so a
                // naive merge would silently evaluate the wrong one.
                const rowFor = (c: Constraint): Row =>
                  c.table === table ? r : c.table === joined ? jr : merged;
                if (!cond || collectConstraints(cond).every((c) => matchRow(rowFor(c), c))) {
                  filtered.push(project(r, jr));
                }
              }
            }
            return finish(filtered);
          },
          then: undefined,
        };
        // `limit`/`offset` are applied for real (not swallowed as no-ops) so
        // specs can prove that a paginated query actually bounds its result
        // set rather than fetching everything and slicing in memory.
        const finish = (rows: Row[]) => {
          const countAliases = cols
            ? Object.entries(cols)
                .filter(([, ref]) => isAggregateCount(ref))
                .map(([a]) => a)
            : [];
          if (countAliases.length > 0) {
            const row: Row = {};
            for (const alias of countAliases) row[alias] = rows.length;
            const cp = Promise.resolve([row]);
            const cq: any = {
              then: cp.then.bind(cp),
              catch: cp.catch.bind(cp),
              finally: cp.finally.bind(cp),
            };
            cq.orderBy = () => cq;
            cq.limit = () => cq;
            cq.offset = () => cq;
            return cq;
          }

          let windowed = rows;
          let offsetValue = 0;
          let limitValue: number | null = null;
          const recompute = () => {
            windowed = rows.slice(
              offsetValue,
              limitValue === null ? undefined : offsetValue + limitValue
            );
          };
          const q: any = {
            then: (...args: any[]) => Promise.resolve(windowed).then(...args),
            catch: (...args: any[]) => Promise.resolve(windowed).catch(...args),
            finally: (...args: any[]) => Promise.resolve(windowed).finally(...args),
          };
          q.orderBy = () => q;
          q.limit = (n: number) => {
            limitValue = n;
            recompute();
            return q;
          };
          q.offset = (n: number) => {
            offsetValue = n;
            recompute();
            return q;
          };
          return q;
        };
        chain.then = undefined;
        return chain;
      },
    }),

    query: {},
  };

  return store;
}
