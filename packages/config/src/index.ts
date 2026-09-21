// ─── @pos/config ──────────────────────────────────────────────────────────────
// Shared configuration with environment validation, loaders, and secrets handling
//
// Usage:
//   import { loadConfig, getConfig } from "@pos/config/node";
//   import { loadConfig, getConfig } from "@pos/config/browser";
//   import { loadConfig, getConfig } from "@pos/config/react-native";

// Schema types and validators
export * from './env.js';

// Validation utilities
export * from './validation.js';

// ADR-0022 SecretsProvider abstraction. Re-exported from the platform-
// agnostic root barrel (in addition to ./node) because consumers whose
// tsconfig uses classic/Node10 module resolution (e.g. apps/cloud-api) can't
// resolve package.json `exports` subpaths like "@pos/config/node" — only
// this package's own build (NodeNext) and apps already on NodeNext
// (apps/cloud-worker) can. The module itself only touches Node built-ins
// (process.env, the AWS SDK) at the implementation level, same as the rest
// of this package's "./node" surface; nothing here changes for consumers
// that DO import via "@pos/config/node".
export * from './secrets/index.js';
