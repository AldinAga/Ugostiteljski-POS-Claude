/**
 * PIN_LOOKUP_KEY has no default in the app (cloud-api refuses to start without it), so a test
 * environment has to supply one. This value is a placeholder for tests only and protects nothing.
 */
process.env.PIN_LOOKUP_KEY ??= 'postgres-tier-pin-lookup-key-not-a-secret-0123456789';
