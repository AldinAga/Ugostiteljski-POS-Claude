// Node.js specific exports
export * from './loader.js';
export * from './secrets.js';

// ADR-0022 SecretsProvider abstraction (get/getMany-only interface, env and
// SSM implementations, redaction wrapper). Kept as its own export surface
// rather than merged into secrets.ts's existing SecretSource pattern: the two
// serve different call sites (SecretSource/loadConfigWithSecrets predates
// this ADR and is left as-is) and ADR-0022 specifies this exact file layout.
export * from '../secrets/index.js';
