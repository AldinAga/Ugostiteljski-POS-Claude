// ADR-0022 secrets wiring — cloud-worker's entrypoint. Separate from index.ts
// because config/index.ts parses `process.env` EAGERLY at module-load time
// (`export const env = envSchema.parse(process.env)`, top-level, not inside a
// function) — an async secrets-resolution step inside index.ts's own body
// would run too late, after that parse already happened. This file resolves
// secrets FIRST, then dynamically imports index.ts so its top-level parse
// sees the merged process.env. package.json's dev/start scripts point here,
// not at index.ts directly.
import { resolveWorkerSecrets } from './bootstrap/resolve-secrets.js';

// Async IIFE, not top-level await: this package has no "type": "module" in
// package.json, so NodeNext compiles it as CommonJS (despite the `.js`
// extensions on relative imports elsewhere in this app, which NodeNext's
// CJS mode also requires) — CommonJS has no top-level await.
void (async () => {
  await resolveWorkerSecrets();
  await import('./index.js');
})();
