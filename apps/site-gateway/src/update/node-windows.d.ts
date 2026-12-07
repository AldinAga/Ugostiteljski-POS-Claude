// node-windows ships no type declarations. scripts/install-service.js
// (removed; it consumed it via plain `require`) did the same; this ambient module keeps the
// `import('node-windows')` in update-installer.ts from failing `tsc
// --noEmit` without hand-maintaining a full type surface for a package we
// only use two methods of.
declare module 'node-windows';
