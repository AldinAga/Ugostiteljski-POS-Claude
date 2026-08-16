// ─── @pos/config ──────────────────────────────────────────────────────────────
// Shared configuration with environment validation, loaders, and secrets handling
//
// Usage:
//   import { loadConfig, getConfig } from "@pos/config/node";
//   import { loadConfig, getConfig } from "@pos/config/browser";
//   import { loadConfig, getConfig } from "@pos/config/react-native";

// Schema types and validators
export * from "./env.js";

// Validation utilities
export * from "./validation.js";
