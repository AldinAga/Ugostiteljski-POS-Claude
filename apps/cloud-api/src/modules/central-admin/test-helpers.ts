/**
 * Shared drizzle-style chainable mock for central-admin unit tests. Every method
 * returns the same chainable object (so `.from().where().orderBy().limit().offset()`
 * works in any order/combination), and the object is itself thenable so `await`
 * resolves to the configured `result` at any point in the chain — matching how the
 * real drizzle query builder can be awaited directly or extended further.
 */
export function chain(result: any): any {
  const obj: any = {
    from: () => obj,
    where: () => obj,
    orderBy: () => obj,
    limit: () => obj,
    offset: () => obj,
    values: () => obj,
    set: () => obj,
    returning: () => Promise.resolve(result),
    then: (resolve: (v: any) => any, reject?: (e: any) => any) =>
      Promise.resolve(result).then(resolve, reject),
  };
  return obj;
}
