// node-windows ships no type declarations. install-service.js consumes it
// via plain `require` for the same reason; this ambient module keeps the
// `import('node-windows')` in update-installer.ts from failing `tsc
// --noEmit` without hand-maintaining a full type surface for a package we
// only use two methods of.
declare module 'node-windows';
