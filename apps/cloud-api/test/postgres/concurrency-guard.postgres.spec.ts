import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb, isPgliteTier } from './db';

/**
 * The guard is the only thing standing between "someone writes a
 * single-winner concurrency spec" and "that spec passes for reasons unrelated
 * to the code it tests". So it needs its own test, and the test has to work on
 * both tiers — refusing locally, permitting in CI.
 */
describe('requireRealConcurrency', () => {
  beforeAll(async () => {
    // The guard reads which driver is in use, and that is only known once a
    // database has actually been constructed.
    await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  /**
   * The expectation is derived from DATABASE_URL, NOT from isPgliteTier().
   *
   * That is the whole design of this test, and it was arrived at by getting it
   * wrong first. Branching on `if (isPgliteTier())` reads naturally and cannot
   * fail: break the discriminator so it always returns false, and the test
   * simply takes the other branch and asserts the guard does not throw — which
   * is then true. A mutation that disables the guard everywhere left this suite
   * green.
   *
   * DATABASE_URL is independent of the code under test: unset means the harness
   * had no server to connect to and therefore MUST have built PGlite.
   */
  const expectingPglite = !process.env.DATABASE_URL;

  it('identifies the tier it is actually running on', () => {
    // Asserted before the guard's behaviour, because everything below depends
    // on this discriminator being right rather than merely consistent.
    expect(isPgliteTier()).toBe(expectingPglite);
  });

  it('refuses on the single-connection local tier, and permits on a real server', () => {
    if (expectingPglite) {
      expect(() => requireRealConcurrency()).toThrow(/single-connection/i);
      // The message has to say what to do next, not only that something is
      // wrong — it is read by whoever just wrote the spec it rejected.
      expect(() => requireRealConcurrency()).toThrow(/DATABASE_URL/);
      return;
    }

    // CI path: a real PostgreSQL server, where such specs are exactly what the
    // tier is for.
    expect(() => requireRealConcurrency()).not.toThrow();
  });
});
