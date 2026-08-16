/**
 * Jest setup za e2e testove.
 *
 * ConfigModule.forRoot(validate) se izvršava u trenutku uvoza AppModule
 * (pre nego što `beforeAll` dođe u obzir), zato se obavezne env vrednosti
 * moraju postaviti OVDE — setup fajlovi se pokreću pre učitavanja test fajla.
 * Baza je in-memory (override), pa DATABASE_URL je samo formalni placeholder.
 */
process.env.APP_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/test';
process.env.PUBLIC_BASE_URL = 'http://localhost:3000';
process.env.LOG_LEVEL = 'error';
process.env.ENTITLEMENT_PRIVATE_KEY = 'test-private-key';
process.env.ENTITLEMENT_KEY_ID = 'test-key';
process.env.ENTITLEMENT_KEY_PUBLIC = 'test-public-key';
