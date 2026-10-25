/**
 * Jest setup za e2e testove.
 *
 * ConfigModule.forRoot(validate) se izvršava u trenutku uvoza AppModule (pre
 * nego što `beforeAll` dođe u obzir), zato se obavezne env vrednosti moraju
 * postaviti OVDE — setup fajlovi se pokreću pre učitavanja test fajla.
 *
 * ŠTA OVAJ SLOJ TESTOVA JESTE, A ŠTA NIJE:
 * nijedan spec u ovom sloju ne dodiruje bazu. Trinaest njih prepisuje
 * `DRIZZLE_DB` i `DATABASE_CONNECTION` in-memory dvojnicima, a preostalih osam
 * uopšte ne uvozi `DatabaseModule` — grade minimalan modul sa sopstvenim
 * kontrolerom. Ovo je sloj koji dokazuje HTTP rutiranje, guardove i validaciju
 * DTO-a; nijedan SQL se ovde ne planira ni izvršava. Za pravi Postgres postoji
 * `test/postgres/` (vidi `jest-postgres.config.js`).
 */
process.env.APP_ENV = 'test';

/**
 * DATABASE_URL se postavlja SAMO ako ga okruženje već nije dalo.
 *
 * Ranije je bio dodeljen bezuslovno, na vrednost koja imenuje bazu `test`.
 * CI, međutim, izvozi `DATABASE_URL` koji pokazuje na `ugostiteljski_pos` —
 * pa je ovaj red tiho gazio ispravnu vrednost pravog Postgresa podignutog
 * pored ovog job-a. Danas to nikoga ne boli, jer vrednost niko ne koristi:
 * konekcija je svuda prepisana. Ali bi svaki pokušaj da se neki spec prebaci
 * na pravu bazu pukao vezom ka bazi koja ne postoji, a greška bi ličila na
 * pogrešan override umesto na zaostali placeholder.
 *
 * Vrednost ispod je i dalje samo placeholder koji zadovoljava validaciju
 * konfiguracije — ne opisuje bazu koja negde postoji.
 */
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/test';
}

process.env.PUBLIC_BASE_URL = 'http://localhost:3000';

/**
 * PIN_LOOKUP_KEY has no default in the app (cloud-api refuses to start without it), so a test
 * environment has to supply one. This value is a placeholder for tests only and protects nothing.
 */
process.env.PIN_LOOKUP_KEY ??= 'e2e-only-pin-lookup-key-not-a-secret-0123456789';
/**
 * The existing legacy-path suites (code + PIN on /employees/verify-pin) run with the old login on.
 * Production defaults to off: a paired till logs in by PIN alone (Finding 33).
 */
process.env.LEGACY_PIN_LOGIN_ENABLED ??= 'true';
process.env.LOG_LEVEL = 'error';
