const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

// pnpm workspace layout: real package files live in <repoRoot>/node_modules/.pnpm/...
// and are exposed to this app as junctions/symlinks. Metro resolves symlinks to
// their real path and then refuses anything outside its watched roots, so the
// workspace root must be watched and both node_modules dirs must be declared —
// otherwise even `@babel/runtime` fails with "could not be found within the
// project or in these directories".
const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];

config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

// Add support for .cjs files
config.resolver.sourceExts.push('cjs');

// Bundled Geist fonts (assets/fonts/*.woff2) are loaded as assets on web.
if (!config.resolver.assetExts.includes('woff2')) config.resolver.assetExts.push('woff2');

module.exports = config;
